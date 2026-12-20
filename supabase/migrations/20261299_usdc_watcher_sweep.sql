-- 20261299 — USDC EVM watcher/withdraw loop + unsigned sweep /
-- offline-sign queue (2026-12-20, stream B).
--
-- Builds on 20261284 (custodial USDT), 20261294 (custody/watcher,
-- sweep tables), 20261295 (stable ledger, USDC accounts/pools),
-- 20261296 (withdraw security), 20261297 (hot/cold/gas split).
--
-- WHAT WAS MISSING / WRONG:
--   1. usdt_record_deposit REJECTED every non-USDT asset and
--      usdt_credit_deposit credited the USDT account regardless of
--      asset — USDC sent to a deposit address could never be
--      credited, and a naive watcher change would have credited it
--      as USDT. Record now accepts USDC on EVM chains only (USDC on
--      Tron is refused by name: Circle discontinued minting
--      2024-02-21; the legacy contract is never credited), decimals
--      per (asset, chain) registry (BSC Binance-Peg USDT *and* USDC
--      are 18dp, all else 6dp), and credit branches to the USDC
--      stable account + double-entry journal.
--   2. Withdrawals were USDT-only. usdt_withdrawals gains asset;
--      reserve/cancel/admin transitions branch per asset with the
--      same velocity, freeze/KYC, pool-coverage, allowlist/step-up
--      (destination 'usdc:<chain>:<address>', rail 'usdc') and
--      exactly-once rules as USDT.
--   3. Sweep rows existed but had no approval, no unsigned-tx
--      payload, no offline-sign step and a legacy transition RPC
--      that could mark broadcast/confirm with no verification.
--      The queue is now: planned -> approved (gas reserved) ->
--      awaiting_signature (unsigned tx attached, fingerprint-bound)
--      -> broadcast (hash recorded) -> confirmed (edge verified the
--      exact transfer on-chain, then settle). Signing is OFFLINE /
--      CEO only; no key material ever reaches this database.
--      Legacy stablecoin_plan_sweep / stablecoin_sweep_transition
--      broadcast+confirm paths are closed (fail/cancel cleanup of
--      legacy rows still works).
--   4. Watcher cursor was per chain; USDC needs its own cursor so
--      enabling it later backfills instead of skipping blocks the
--      USDT cursor already passed. PK becomes (chain, asset).
--
-- CUSTODIAL STAYS OFF: stable_config.usdc_deposits_enabled /
-- usdc_withdrawals_enabled default false; enabling needs super_admin
-- + ack_xpub_and_float (stable_update_config) and the edge layer
-- still refuses without a usable EVM XPUB / funded pool. No flag is
-- flipped, no float invented, no secrets in this migration.
--
-- PL/pgSQL traps honoured: extensions.digest (pgcrypto schema),
-- array_append for text[] appends, %% for literal percents in RAISE,
-- parenthesised CASE inside IF, distinct p_/v_ names (no
-- RETURNS TABLE column collisions), explicit scoped grants only —
-- never GRANT ... TO public (2026-10-30 Supabase rule).

-- ── 1. USDC config flags + limits (default OFF) ──────────────────
ALTER TABLE public.stable_config
  ADD COLUMN IF NOT EXISTS usdc_deposits_enabled boolean
    NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS usdc_withdrawals_enabled boolean
    NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS usdc_min_deposit_micro bigint
    NOT NULL DEFAULT 1000000 CHECK (usdc_min_deposit_micro > 0),
  ADD COLUMN IF NOT EXISTS usdc_min_withdraw_micro bigint
    NOT NULL DEFAULT 10000000 CHECK (usdc_min_withdraw_micro > 0),
  ADD COLUMN IF NOT EXISTS usdc_max_withdraw_micro bigint
    CHECK (usdc_max_withdraw_micro IS NULL OR usdc_max_withdraw_micro > 0),
  ADD COLUMN IF NOT EXISTS usdc_daily_withdraw_limit_micro bigint
    NOT NULL DEFAULT 10000000000
    CHECK (usdc_daily_withdraw_limit_micro > 0),
  ADD COLUMN IF NOT EXISTS usdc_daily_withdraw_count_limit integer
    NOT NULL DEFAULT 10 CHECK (usdc_daily_withdraw_count_limit > 0);
COMMENT ON COLUMN public.stable_config.usdc_deposits_enabled IS
  'Custodial USDC deposits (EVM only). Default false; enable only with XPUB + float + ack.';
COMMENT ON COLUMN public.stable_config.usdc_withdrawals_enabled IS
  'Custodial USDC withdrawals (EVM only). Default false; enable only with hot wallet + fee + observed pool + ack.';

-- Config update: USDC keys join the ack-gated enable path.
CREATE OR REPLACE FUNCTION public.stable_update_config(
  p_actor_id uuid, p_patch jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_row public.stable_config%ROWTYPE;
  v_enabling boolean;
BEGIN
  IF p_actor_id IS NOT NULL
     AND NOT public.has_role(p_actor_id, 'super_admin'::app_role) THEN
    RAISE EXCEPTION 'only the super admin can change stablecoin config';
  END IF;
  SELECT * INTO v_row FROM public.stable_config c WHERE c.id = 1 FOR UPDATE;
  v_enabling :=
    (COALESCE((p_patch->>'convert_enabled')::boolean, false) AND NOT v_row.convert_enabled)
    OR (COALESCE((p_patch->>'p2p_stable_enabled')::boolean, false) AND NOT v_row.p2p_stable_enabled)
    OR (COALESCE((p_patch->>'pos_stable_enabled')::boolean, false) AND NOT v_row.pos_stable_enabled)
    OR (COALESCE((p_patch->>'usdc_deposits_enabled')::boolean, false) AND NOT v_row.usdc_deposits_enabled)
    OR (COALESCE((p_patch->>'usdc_withdrawals_enabled')::boolean, false) AND NOT v_row.usdc_withdrawals_enabled);
  IF v_enabling AND COALESCE((p_patch->>'ack_xpub_and_float')::boolean, false) IS NOT TRUE THEN
    RAISE EXCEPTION 'enabling requires ack_xpub_and_float: XPUB secrets configured and pools/float funded (custodial stays disabled without them)';
  END IF;
  UPDATE public.stable_config SET
    convert_enabled = COALESCE((p_patch->>'convert_enabled')::boolean, convert_enabled),
    p2p_stable_enabled = COALESCE((p_patch->>'p2p_stable_enabled')::boolean, p2p_stable_enabled),
    pos_stable_enabled = COALESCE((p_patch->>'pos_stable_enabled')::boolean, pos_stable_enabled),
    usdc_deposits_enabled = COALESCE((p_patch->>'usdc_deposits_enabled')::boolean, usdc_deposits_enabled),
    usdc_withdrawals_enabled = COALESCE((p_patch->>'usdc_withdrawals_enabled')::boolean, usdc_withdrawals_enabled),
    usdc_min_deposit_micro = COALESCE((p_patch->>'usdc_min_deposit_micro')::bigint, usdc_min_deposit_micro),
    usdc_min_withdraw_micro = COALESCE((p_patch->>'usdc_min_withdraw_micro')::bigint, usdc_min_withdraw_micro),
    usdc_max_withdraw_micro = CASE WHEN p_patch ? 'usdc_max_withdraw_micro'
      THEN (p_patch->>'usdc_max_withdraw_micro')::bigint
      ELSE usdc_max_withdraw_micro END,
    usdc_daily_withdraw_limit_micro = COALESCE(
      (p_patch->>'usdc_daily_withdraw_limit_micro')::bigint,
      usdc_daily_withdraw_limit_micro),
    usdc_daily_withdraw_count_limit = COALESCE(
      (p_patch->>'usdc_daily_withdraw_count_limit')::integer,
      usdc_daily_withdraw_count_limit),
    convert_fee_bps = COALESCE((p_patch->>'convert_fee_bps')::integer, convert_fee_bps),
    quote_ttl_seconds = COALESCE((p_patch->>'quote_ttl_seconds')::integer, quote_ttl_seconds),
    max_slippage_bps = COALESCE((p_patch->>'max_slippage_bps')::integer, max_slippage_bps),
    pool_observation_max_age_seconds = COALESCE(
      (p_patch->>'pool_observation_max_age_seconds')::integer,
      pool_observation_max_age_seconds),
    enabled_ack_by = CASE WHEN v_enabling THEN p_actor_id ELSE enabled_ack_by END,
    enabled_ack_at = CASE WHEN v_enabling THEN now() ELSE enabled_ack_at END,
    updated_at = now()
  WHERE id = 1 RETURNING * INTO v_row;
  IF v_row.usdc_max_withdraw_micro IS NOT NULL
     AND v_row.usdc_max_withdraw_micro < v_row.usdc_min_withdraw_micro THEN
    RAISE EXCEPTION 'maximum USDC withdrawal cannot be below the minimum USDC withdrawal';
  END IF;
  IF v_row.usdc_daily_withdraw_limit_micro < v_row.usdc_min_withdraw_micro THEN
    RAISE EXCEPTION 'daily USDC withdrawal limit cannot be below the minimum USDC withdrawal';
  END IF;
  RETURN to_jsonb(v_row);
END $$;

-- ── 2. USDC pool split (hot/unswept/cold/gas, NULL = unobserved) ─
ALTER TABLE public.stable_asset_pools
  ADD COLUMN IF NOT EXISTS cold_wallet_address text,
  ADD COLUMN IF NOT EXISTS hot_balance_minor bigint
    CHECK (hot_balance_minor IS NULL OR hot_balance_minor >= 0),
  ADD COLUMN IF NOT EXISTS unswept_balance_minor bigint
    CHECK (unswept_balance_minor IS NULL OR unswept_balance_minor >= 0),
  ADD COLUMN IF NOT EXISTS cold_balance_minor bigint
    CHECK (cold_balance_minor IS NULL OR cold_balance_minor >= 0),
  ADD COLUMN IF NOT EXISTS gas_balance_native numeric
    CHECK (gas_balance_native IS NULL OR gas_balance_native >= 0),
  ADD COLUMN IF NOT EXISTS gas_observed_at timestamptz,
  ADD COLUMN IF NOT EXISTS withdraw_fee_minor bigint
    NOT NULL DEFAULT 0 CHECK (withdraw_fee_minor >= 0),
  ADD COLUMN IF NOT EXISTS sweep_threshold_micro bigint
    NOT NULL DEFAULT 50000000 CHECK (sweep_threshold_micro > 0),
  ADD COLUMN IF NOT EXISTS hot_target_micro bigint
    NOT NULL DEFAULT 0 CHECK (hot_target_micro >= 0);

-- Withdrawals gain asset FIRST: _stable_pool_available below is a
-- LANGUAGE sql function whose body is validated at CREATE time.
ALTER TABLE public.usdt_withdrawals
  ADD COLUMN IF NOT EXISTS asset text NOT NULL DEFAULT 'USDT'
    CHECK (asset IN ('USDT','USDC'));

-- Fresh USDC pool coverage on one chain (30-min staleness, same as
-- USDT): observed minus withdrawals already approved/broadcast.
CREATE OR REPLACE FUNCTION public._stable_pool_available(
  p_asset text, p_chain text)
RETURNS bigint LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT GREATEST(
    COALESCE((SELECT p.observed_minor FROM public.stable_asset_pools p
              WHERE p.asset = p_asset AND p.chain = p_chain
                AND p.configured
                AND p.observed_at IS NOT NULL
                AND p.observed_at > now() - interval '30 minutes'), 0)
    - COALESCE((SELECT SUM(w.amount_micro + w.fee_micro)
                FROM public.usdt_withdrawals w
                WHERE w.asset = p_asset AND w.chain = p_chain
                  AND w.status IN ('approved', 'broadcast')), 0),
    0)
$$;
REVOKE EXECUTE ON FUNCTION public._stable_pool_available(text, text)
  FROM anon, authenticated, PUBLIC;

-- ── 3. Withdrawals gain asset; tx hash single-use per asset ──────
ALTER TABLE public.usdt_withdrawals
  ADD COLUMN IF NOT EXISTS asset text NOT NULL DEFAULT 'USDT'
    CHECK (asset IN ('USDT','USDC'));
-- USDC has no Tron deployment; enforce at the row level too.
ALTER TABLE public.usdt_withdrawals
  DROP CONSTRAINT IF EXISTS usdt_withdrawals_usdc_evm_only;
ALTER TABLE public.usdt_withdrawals
  ADD CONSTRAINT usdt_withdrawals_usdc_evm_only
  CHECK (asset <> 'USDC' OR chain <> 'tron');
DROP INDEX IF EXISTS public.idx_usdt_withdrawals_chain_tx_hash;
CREATE UNIQUE INDEX IF NOT EXISTS idx_usdt_withdrawals_chain_asset_tx_hash
  ON public.usdt_withdrawals (chain, asset, lower(tx_hash))
  WHERE tx_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_usdt_withdrawals_asset_status_chain
  ON public.usdt_withdrawals (asset, status, chain);

-- Send-safety: asset+chain-scoped destination, rail = asset.
-- 'usdc:base:0x…' never matches a 'usdt:base:0x…' allowlist entry.
CREATE OR REPLACE FUNCTION public.enforce_send_safety_usdt()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  PERFORM public._bmg_enforce_send_safety(
    NEW.user_id, lower(NEW.asset),
    lower(NEW.asset) || ':' || NEW.chain || ':' ||
      CASE WHEN NEW.chain = 'tron' THEN btrim(NEW.to_address)
           ELSE lower(btrim(NEW.to_address)) END,
    NEW.amount_micro);
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.enforce_send_safety_usdt()
  FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS trg_enforce_send_safety_usdt ON public.usdt_withdrawals;
CREATE TRIGGER trg_enforce_send_safety_usdt
  BEFORE INSERT ON public.usdt_withdrawals
  FOR EACH ROW EXECUTE FUNCTION public.enforce_send_safety_usdt();

-- Step-up threshold: USDC micro uses the USDT micro threshold, not
-- the sats fallback (which would step-up at 0.1 USDC).
CREATE OR REPLACE FUNCTION public._bmg_step_up_threshold(p_rail text)
RETURNS bigint
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_threshold bigint;
BEGIN
  SELECT CASE p_rail
           WHEN 'usdt' THEN sp.step_up_threshold_usdt_micro
           WHEN 'usdc' THEN sp.step_up_threshold_usdt_micro
           WHEN 'paypal' THEN sp.step_up_threshold_fiat_cents
           WHEN 'bank' THEN sp.step_up_threshold_zmw_ngwee
           ELSE sp.step_up_threshold_sats
         END
    INTO v_threshold
    FROM public.security_policy sp WHERE sp.id = 1;
  RETURN coalesce(v_threshold, CASE p_rail
    WHEN 'usdt' THEN 100000000
    WHEN 'usdc' THEN 100000000
    WHEN 'paypal' THEN 10000
    WHEN 'bank' THEN 270000
    ELSE 100000
  END);
END;
$$;
REVOKE ALL ON FUNCTION public._bmg_step_up_threshold(text)
  FROM PUBLIC, anon, authenticated;

-- ── 4. Watcher cursor per (chain, asset) ─────────────────────────
ALTER TABLE public.usdt_watcher_state
  ADD COLUMN IF NOT EXISTS asset text NOT NULL DEFAULT 'USDT'
    CHECK (asset IN ('USDT','USDC'));
DO $$
DECLARE v_con text;
BEGIN
  SELECT conname INTO v_con FROM pg_constraint
  WHERE conrelid = 'public.usdt_watcher_state'::regclass
    AND contype = 'p';
  IF v_con IS NOT NULL THEN
    EXECUTE format(
      'ALTER TABLE public.usdt_watcher_state DROP CONSTRAINT %I', v_con);
  END IF;
END $$;
ALTER TABLE public.usdt_watcher_state
  ADD CONSTRAINT usdt_watcher_state_pkey PRIMARY KEY (chain, asset);
ALTER TABLE public.usdt_watcher_state ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.usdt_watcher_state
  FROM anon, authenticated, PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.usdt_watcher_state
  TO service_role;

-- Admin backfill control: set a scan cursor (e.g. before enabling
-- USDC, point it at the block deposits may have started arriving).
CREATE OR REPLACE FUNCTION public.stable_set_watcher_cursor(
  p_admin_id uuid, p_asset text, p_chain text, p_block bigint)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF p_admin_id IS NULL
     OR NOT public.has_role(p_admin_id, 'super_admin'::app_role) THEN
    RAISE EXCEPTION 'only the super admin can set the watcher cursor';
  END IF;
  IF p_asset NOT IN ('USDT','USDC')
     OR p_chain NOT IN ('ethereum','base','polygon','arbitrum','bsc','tron')
     OR (p_asset = 'USDC' AND p_chain = 'tron')
     OR p_block IS NULL OR p_block < 0 THEN
    RAISE EXCEPTION 'invalid watcher cursor % % %', p_asset, p_chain, p_block;
  END IF;
  INSERT INTO public.usdt_watcher_state (chain, asset, last_scanned_block)
  VALUES (p_chain, p_asset, p_block)
  ON CONFLICT (chain, asset) DO UPDATE SET
    last_scanned_block = EXCLUDED.last_scanned_block, updated_at = now();
  RETURN jsonb_build_object('chain', p_chain, 'asset', p_asset,
    'last_scanned_block', p_block);
END $$;

-- ── 5. Record deposit: USDC EVM accepted, USDC-Tron refused ─────
-- Same signature as 20261296; asset validation is the change.
CREATE OR REPLACE FUNCTION public.usdt_record_deposit(
  p_user_id uuid, p_chain text, p_address text, p_tx_hash text,
  p_log_index integer, p_from_address text, p_amount_base_units numeric,
  p_amount_micro bigint, p_confirmations integer,
  p_required_confirmations integer, p_block_number bigint,
  p_block_hash text DEFAULT NULL, p_asset text DEFAULT 'USDT')
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_row public.usdt_deposits%ROWTYPE;
  v_expected_micro bigint;
  v_asset text := upper(btrim(coalesce(p_asset, 'USDT')));
  v_tx text := CASE WHEN p_chain = 'tron'
    THEN lower(regexp_replace(btrim(coalesce(p_tx_hash,'')), '^0x', ''))
    ELSE '0x' || lower(regexp_replace(btrim(coalesce(p_tx_hash,'')), '^0x', '')) END;
BEGIN
  IF p_chain NOT IN ('ethereum','base','polygon','arbitrum','bsc','tron') THEN
    RAISE EXCEPTION 'unknown stablecoin chain %', p_chain;
  END IF;
  IF v_asset NOT IN ('USDT','USDC') THEN
    RAISE EXCEPTION 'only USDT/USDC deposits are recordable, got %', p_asset;
  END IF;
  IF v_asset = 'USDC' AND p_chain = 'tron' THEN
    -- Circle discontinued USDC minting on Tron 2024-02-21. The legacy
    -- contract must never credit, even if a watcher is misconfigured.
    RAISE EXCEPTION 'USDC on Tron is not supported and is never credited';
  END IF;
  IF (p_chain = 'tron' AND v_tx !~ '^[0-9a-f]{64}$')
     OR (p_chain <> 'tron' AND v_tx !~ '^0x[0-9a-f]{64}$') THEN
    RAISE EXCEPTION 'invalid deposit tx hash for chain %', p_chain;
  END IF;
  IF COALESCE(p_required_confirmations, 0) < (CASE p_chain
       WHEN 'ethereum' THEN 12 WHEN 'base' THEN 150 WHEN 'polygon' THEN 128
       WHEN 'arbitrum' THEN 400 WHEN 'bsc' THEN 15 WHEN 'tron' THEN 19 END) THEN
    RAISE EXCEPTION 'deposit required confirmations below chain minimum';
  END IF;
  IF p_amount_base_units IS NULL OR p_amount_base_units <= 0
     OR p_amount_base_units <> floor(p_amount_base_units)
     OR p_amount_micro IS NULL OR p_amount_micro < 0 THEN
    RAISE EXCEPTION 'invalid deposit amount or confirmations';
  END IF;
  -- Decimals per registry: BSC Binance-Peg USDT and USDC are 18dp,
  -- every other deployment here is 6dp. Hard-coding 6 on BSC would
  -- mis-credit by 10^12.
  v_expected_micro := CASE WHEN p_chain = 'bsc'
    THEN floor(p_amount_base_units / 1000000000000)::bigint
    ELSE p_amount_base_units::bigint END;
  IF v_expected_micro <> p_amount_micro THEN
    RAISE EXCEPTION 'deposit amount_micro does not match base units for % on %',
      v_asset, p_chain;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.usdt_deposit_addresses a
                 WHERE a.user_id = p_user_id AND a.chain = p_chain
                   AND lower(a.address) = lower(btrim(coalesce(p_address, '')))) THEN
    RAISE EXCEPTION 'deposit address is not assigned to this user on this chain';
  END IF;

  INSERT INTO public.usdt_deposits (
    user_id, chain, asset, address, tx_hash, log_index, from_address,
    amount_base_units, amount_micro, confirmations,
    required_confirmations, block_number, block_hash)
  VALUES (p_user_id, p_chain, v_asset, p_address, v_tx,
    COALESCE(p_log_index, 0), p_from_address, p_amount_base_units,
    p_amount_micro, GREATEST(COALESCE(p_confirmations, 0), 0),
    p_required_confirmations, p_block_number, lower(p_block_hash))
  ON CONFLICT (chain, asset, tx_hash, log_index) DO UPDATE SET
    confirmations = GREATEST(public.usdt_deposits.confirmations,
                             EXCLUDED.confirmations),
    required_confirmations = GREATEST(
      public.usdt_deposits.required_confirmations,
      EXCLUDED.required_confirmations),
    block_number = COALESCE(EXCLUDED.block_number,
                            public.usdt_deposits.block_number),
    block_hash = COALESCE(EXCLUDED.block_hash,
                          public.usdt_deposits.block_hash),
    status = CASE WHEN public.usdt_deposits.status = 'reorged'
      THEN 'detected' ELSE public.usdt_deposits.status END,
    updated_at = now()
  RETURNING * INTO v_row;
  IF v_row.user_id <> p_user_id
     OR v_row.amount_micro <> p_amount_micro
     OR lower(v_row.address) <> lower(btrim(p_address)) THEN
    RAISE EXCEPTION 'deposit replay conflicts with the recorded deposit';
  END IF;
  RETURN jsonb_build_object('id', v_row.id, 'status', v_row.status,
    'asset', v_row.asset,
    'confirmations', v_row.confirmations,
    'required_confirmations', v_row.required_confirmations,
    'amount_micro', v_row.amount_micro);
END $$;

-- ── 6. Credit deposit: asset branch, exactly once ────────────────
CREATE OR REPLACE FUNCTION public.usdt_credit_deposit(p_deposit_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_dep public.usdt_deposits%ROWTYPE;
  v_min bigint;
  v_balance bigint;
BEGIN
  SELECT * INTO v_dep FROM public.usdt_deposits d
  WHERE d.id = p_deposit_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'stablecoin deposit not found'; END IF;
  IF v_dep.status = 'credited' THEN
    RETURN jsonb_build_object('id', v_dep.id, 'status', 'credited',
      'asset', v_dep.asset, 'already_credited', true,
      'amount_micro', v_dep.amount_micro);
  END IF;
  IF v_dep.status IN ('below_minimum', 'ignored', 'reorged') THEN
    RETURN jsonb_build_object('id', v_dep.id, 'status', v_dep.status,
      'asset', v_dep.asset, 'already_credited', false,
      'amount_micro', v_dep.amount_micro);
  END IF;
  IF v_dep.confirmations < v_dep.required_confirmations THEN
    RETURN jsonb_build_object('id', v_dep.id, 'status', 'detected',
      'asset', v_dep.asset, 'already_credited', false,
      'amount_micro', v_dep.amount_micro,
      'confirmations', v_dep.confirmations,
      'required_confirmations', v_dep.required_confirmations);
  END IF;
  IF v_dep.asset = 'USDC' THEN
    SELECT c.usdc_min_deposit_micro INTO v_min
    FROM public.stable_config c WHERE c.id = 1;
  ELSE
    SELECT c.min_deposit_micro INTO v_min
    FROM public.usdt_config c WHERE c.id = 1;
  END IF;
  IF v_dep.amount_micro < COALESCE(v_min, 1000000) THEN
    UPDATE public.usdt_deposits SET status = 'below_minimum', updated_at = now()
    WHERE id = v_dep.id;
    RETURN jsonb_build_object('id', v_dep.id, 'status', 'below_minimum',
      'asset', v_dep.asset, 'already_credited', false,
      'amount_micro', v_dep.amount_micro);
  END IF;
  IF v_dep.asset = 'USDC' THEN
    INSERT INTO public.stable_accounts (user_id, asset, balance_minor)
    VALUES (v_dep.user_id, 'USDC', v_dep.amount_micro)
    ON CONFLICT (user_id, asset) DO UPDATE SET
      balance_minor = public.stable_accounts.balance_minor
        + EXCLUDED.balance_minor,
      updated_at = now()
    RETURNING balance_minor INTO v_balance;
    PERFORM public._stable_post_journal(
      'deposit_credit', 'stable_deposit', v_dep.id::text,
      'usdc-deposit:' || v_dep.id::text, 'USDC',
      jsonb_build_array(
        jsonb_build_object('account_kind', 'user_available',
          'user_id', v_dep.user_id, 'amount_minor', v_dep.amount_micro),
        jsonb_build_object('account_kind', 'platform_pool',
          'user_id', NULL, 'amount_minor', -v_dep.amount_micro)));
  ELSE
    PERFORM public._usdt_ensure_account(v_dep.user_id);
    UPDATE public.usdt_accounts
    SET balance_micro = balance_micro + v_dep.amount_micro, updated_at = now()
    WHERE user_id = v_dep.user_id
    RETURNING balance_micro INTO v_balance;
    PERFORM public._usdt_post_journal(
      'deposit_credit', 'usdt_deposit', v_dep.id::text,
      'usdt-deposit:' || v_dep.id::text,
      jsonb_build_array(
        jsonb_build_object('account_kind', 'user_available',
          'user_id', v_dep.user_id, 'amount_micro', v_dep.amount_micro,
          'balance_after_micro', v_balance),
        jsonb_build_object('account_kind', 'platform_contra',
          'user_id', NULL, 'amount_micro', -v_dep.amount_micro,
          'balance_after_micro', NULL)));
  END IF;
  UPDATE public.usdt_deposits
  SET status = 'credited', credited_at = now(), updated_at = now()
  WHERE id = v_dep.id;
  RETURN jsonb_build_object('id', v_dep.id, 'status', 'credited',
    'asset', v_dep.asset, 'already_credited', false,
    'amount_micro', v_dep.amount_micro, 'balance_micro', v_balance);
END $$;

-- ── 7. Reserve withdrawal: asset-aware (p_asset defaults USDT) ───
DROP FUNCTION IF EXISTS public.usdt_reserve_withdrawal(
  uuid, text, text, bigint, text);
CREATE FUNCTION public.usdt_reserve_withdrawal(
  p_user_id uuid, p_chain text, p_to_address text,
  p_amount_micro bigint, p_idempotency_key text,
  p_asset text DEFAULT 'USDT')
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_asset text := upper(btrim(coalesce(p_asset, 'USDT')));
  v_enabled boolean;
  v_min bigint;
  v_max bigint;
  v_daily_limit bigint;
  v_daily_count integer;
  v_fee bigint;
  v_hot text;
  v_cold text;
  v_avail bigint;
  v_existing public.usdt_withdrawals%ROWTYPE;
  v_covered boolean;
  v_row public.usdt_withdrawals%ROWTYPE;
  v_dest text := btrim(coalesce(p_to_address, ''));
  v_day_total bigint;
  v_day_count integer;
BEGIN
  IF p_idempotency_key IS NULL
     OR length(btrim(p_idempotency_key)) < 8
     OR length(p_idempotency_key) > 128 THEN
    RAISE EXCEPTION 'A withdrawal request key of 8 to 128 characters is required.';
  END IF;
  IF v_asset NOT IN ('USDT','USDC') THEN
    RAISE EXCEPTION 'unknown stablecoin asset %', p_asset;
  END IF;
  IF v_asset = 'USDC' AND p_chain = 'tron' THEN
    RAISE EXCEPTION 'USDC on Tron (TRC-20) is not supported: Circle discontinued USDC minting on Tron in February 2024. Withdraw USDC on an EVM network, or USDT on Tron.';
  END IF;
  PERFORM pg_advisory_xact_lock(
    hashtext('stable_withdraw:' || v_asset || ':' || p_user_id::text));

  SELECT * INTO v_existing FROM public.usdt_withdrawals w
  WHERE w.user_id = p_user_id AND w.idempotency_key = p_idempotency_key;
  IF FOUND THEN
    IF v_existing.asset <> v_asset
       OR v_existing.chain <> p_chain
       OR v_existing.amount_micro <> p_amount_micro
       OR (CASE WHEN p_chain = 'tron'
                THEN v_existing.to_address <> v_dest
                ELSE lower(v_existing.to_address) <> lower(v_dest) END) THEN
      RAISE EXCEPTION 'This withdrawal request key was already used for a different withdrawal. Start a new withdrawal instead.';
    END IF;
    RETURN jsonb_build_object('id', v_existing.id, 'status', v_existing.status,
      'asset', v_existing.asset,
      'amount_micro', v_existing.amount_micro, 'fee_micro', v_existing.fee_micro,
      'pool_covered', v_existing.pool_covered, 'idempotent_replay', true);
  END IF;

  IF v_asset = 'USDC' THEN
    SELECT c.usdc_withdrawals_enabled, c.usdc_min_withdraw_micro,
           c.usdc_max_withdraw_micro, c.usdc_daily_withdraw_limit_micro,
           c.usdc_daily_withdraw_count_limit
      INTO v_enabled, v_min, v_max, v_daily_limit, v_daily_count
    FROM public.stable_config c WHERE c.id = 1;
  ELSE
    SELECT c.withdrawals_enabled, c.min_withdraw_micro,
           c.max_withdraw_micro, c.daily_withdraw_limit_micro,
           c.daily_withdraw_count_limit
      INTO v_enabled, v_min, v_max, v_daily_limit, v_daily_count
    FROM public.usdt_config c WHERE c.id = 1;
  END IF;
  IF NOT COALESCE(v_enabled, false) THEN
    RAISE EXCEPTION '% withdrawals are not enabled yet', v_asset;
  END IF;
  IF p_amount_micro IS NULL OR p_amount_micro < v_min THEN
    RAISE EXCEPTION '% withdrawal below minimum', v_asset;
  END IF;
  IF v_max IS NOT NULL AND p_amount_micro > v_max THEN
    RAISE EXCEPTION '% withdrawal above maximum', v_asset;
  END IF;
  IF p_chain = 'tron' THEN
    IF v_dest !~ '^T[1-9A-HJ-NP-Za-km-z]{33}$' THEN
      RAISE EXCEPTION 'That destination address is not valid for this network.';
    END IF;
  ELSIF p_chain IN ('ethereum','base','polygon','arbitrum','bsc') THEN
    IF v_dest !~ '^0x[0-9a-fA-F]{40}$' OR lower(v_dest) = '0x' || repeat('0', 40) THEN
      RAISE EXCEPTION 'That destination address is not valid for this network.';
    END IF;
  ELSE
    RAISE EXCEPTION 'unknown stablecoin chain %', p_chain;
  END IF;

  IF coalesce((SELECT pr.is_frozen FROM public.profiles pr
               WHERE pr.id = p_user_id), false) THEN
    RAISE EXCEPTION 'Your account is currently frozen, so this cannot be completed right now. Please contact support.';
  END IF;
  IF coalesce(public.p2p_kyc_tier(p_user_id), 'T0') = 'T0' THEN
    RAISE EXCEPTION 'Identity verification is required for this. Complete KYC in the app, then try again.';
  END IF;

  IF v_asset = 'USDC' THEN
    SELECT p.withdraw_fee_minor, p.hot_wallet_address, p.cold_wallet_address
      INTO v_fee, v_hot, v_cold
    FROM public.stable_asset_pools p
    WHERE p.asset = 'USDC' AND p.chain = p_chain;
  ELSE
    SELECT p.withdraw_fee_micro, p.hot_wallet_address, p.cold_wallet_address
      INTO v_fee, v_hot, v_cold
    FROM public.usdt_pools p WHERE p.chain = p_chain;
  END IF;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'unknown % chain %', v_asset, p_chain;
  END IF;
  IF v_hot IS NOT NULL AND lower(v_hot) = lower(v_dest) THEN
    RAISE EXCEPTION 'That is the platform hot wallet address. Withdraw to your own wallet instead.';
  END IF;
  IF v_cold IS NOT NULL AND lower(v_cold) = lower(v_dest) THEN
    RAISE EXCEPTION 'That is the platform cold wallet address. Withdraw to your own wallet instead.';
  END IF;
  IF EXISTS (SELECT 1 FROM public.usdt_deposit_addresses a
             WHERE a.user_id = p_user_id AND a.chain = p_chain
               AND lower(a.address) = lower(v_dest)) THEN
    RAISE EXCEPTION 'That is your own BMaGlass deposit address. Withdraw to an external wallet instead.';
  END IF;

  SELECT coalesce(SUM(w.amount_micro + w.fee_micro), 0), COUNT(*)
    INTO v_day_total, v_day_count
  FROM public.usdt_withdrawals w
  WHERE w.user_id = p_user_id AND w.asset = v_asset
    AND w.status IN ('queued','queued_pool','approved','broadcast','confirmed')
    AND w.created_at >= now() - interval '24 hours';
  IF v_day_count >= v_daily_count THEN
    RAISE EXCEPTION 'Daily withdrawal count limit reached. Please try again tomorrow.';
  END IF;
  IF v_day_total + p_amount_micro + v_fee > v_daily_limit THEN
    RAISE EXCEPTION 'This withdrawal would exceed your daily % withdrawal limit. Please try a smaller amount or wait until tomorrow.', v_asset;
  END IF;

  IF v_asset = 'USDC' THEN
    INSERT INTO public.stable_accounts (user_id, asset) VALUES (p_user_id, 'USDC')
    ON CONFLICT (user_id, asset) DO NOTHING;
    SELECT a.balance_minor - a.reserved_minor INTO v_avail
    FROM public.stable_accounts a
    WHERE a.user_id = p_user_id AND a.asset = 'USDC' FOR UPDATE;
  ELSE
    PERFORM public._usdt_ensure_account(p_user_id);
    SELECT a.balance_micro - a.reserved_micro INTO v_avail
    FROM public.usdt_accounts a WHERE a.user_id = p_user_id FOR UPDATE;
  END IF;
  IF COALESCE(v_avail, 0) < p_amount_micro + v_fee THEN
    RAISE EXCEPTION 'insufficient % balance', lower(v_asset);
  END IF;

  v_covered := CASE WHEN v_asset = 'USDC'
    THEN public._stable_pool_available('USDC', p_chain)
    ELSE public._usdt_pool_available(p_chain) END
    >= p_amount_micro + v_fee;
  INSERT INTO public.usdt_withdrawals (
    user_id, asset, chain, to_address, amount_micro, fee_micro, status,
    pool_covered, idempotency_key)
  VALUES (p_user_id, v_asset, p_chain, v_dest, p_amount_micro, v_fee,
    CASE WHEN v_covered THEN 'queued' ELSE 'queued_pool' END,
    v_covered, p_idempotency_key)
  RETURNING * INTO v_row;

  IF v_asset = 'USDC' THEN
    UPDATE public.stable_accounts
    SET reserved_minor = reserved_minor + p_amount_micro + v_fee,
        updated_at = now()
    WHERE user_id = p_user_id AND asset = 'USDC';
    PERFORM public._stable_post_journal(
      'withdrawal_reserve', 'stable_withdrawal', v_row.id::text,
      'usdc-withdraw-reserve:' || v_row.id::text, 'USDC',
      jsonb_build_array(
        jsonb_build_object('account_kind', 'user_available',
          'user_id', p_user_id,
          'amount_minor', -(p_amount_micro + v_fee)),
        jsonb_build_object('account_kind', 'user_reserved',
          'user_id', p_user_id,
          'amount_minor', p_amount_micro + v_fee)));
  ELSE
    UPDATE public.usdt_accounts
    SET reserved_micro = reserved_micro + p_amount_micro + v_fee,
        updated_at = now()
    WHERE user_id = p_user_id;
    PERFORM public._usdt_post_journal(
      'withdrawal_reserve', 'usdt_withdrawal', v_row.id::text,
      'usdt-withdraw-reserve:' || v_row.id::text,
      jsonb_build_array(
        jsonb_build_object('account_kind', 'user_available',
          'user_id', p_user_id, 'amount_micro', -(p_amount_micro + v_fee),
          'balance_after_micro', NULL),
        jsonb_build_object('account_kind', 'user_reserved',
          'user_id', p_user_id, 'amount_micro', p_amount_micro + v_fee,
          'balance_after_micro', NULL)));
  END IF;
  RETURN jsonb_build_object('id', v_row.id, 'status', v_row.status,
    'asset', v_row.asset,
    'amount_micro', v_row.amount_micro, 'fee_micro', v_row.fee_micro,
    'pool_covered', v_row.pool_covered, 'idempotent_replay', false);
END $$;

-- ── 8. Refund + admin transitions: asset branch ──────────────────
CREATE OR REPLACE FUNCTION public._usdt_refund_withdrawal(
  p_withdrawal public.usdt_withdrawals, p_new_status text, p_entry_type text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_total bigint := p_withdrawal.amount_micro + p_withdrawal.fee_micro;
BEGIN
  IF p_withdrawal.asset = 'USDC' THEN
    UPDATE public.stable_accounts
    SET reserved_minor = reserved_minor - v_total, updated_at = now()
    WHERE user_id = p_withdrawal.user_id AND asset = 'USDC';
    PERFORM public._stable_post_journal(
      p_entry_type, 'stable_withdrawal', p_withdrawal.id::text,
      'usdc-withdraw-refund:' || p_withdrawal.id::text, 'USDC',
      jsonb_build_array(
        jsonb_build_object('account_kind', 'user_reserved',
          'user_id', p_withdrawal.user_id, 'amount_minor', -v_total),
        jsonb_build_object('account_kind', 'user_available',
          'user_id', p_withdrawal.user_id, 'amount_minor', v_total)));
  ELSE
    UPDATE public.usdt_accounts
    SET reserved_micro = reserved_micro - v_total, updated_at = now()
    WHERE user_id = p_withdrawal.user_id;
    PERFORM public._usdt_post_journal(
      p_entry_type, 'usdt_withdrawal', p_withdrawal.id::text,
      'usdt-withdraw-refund:' || p_withdrawal.id::text,
      jsonb_build_array(
        jsonb_build_object('account_kind', 'user_reserved',
          'user_id', p_withdrawal.user_id, 'amount_micro', -v_total,
          'balance_after_micro', NULL),
        jsonb_build_object('account_kind', 'user_available',
          'user_id', p_withdrawal.user_id, 'amount_micro', v_total,
          'balance_after_micro', NULL)));
  END IF;
  UPDATE public.usdt_withdrawals
  SET status = p_new_status, updated_at = now(), decided_at = now()
  WHERE id = p_withdrawal.id;
END $$;
REVOKE EXECUTE ON FUNCTION public._usdt_refund_withdrawal(
  public.usdt_withdrawals, text, text) FROM anon, authenticated, PUBLIC;

CREATE OR REPLACE FUNCTION public.usdt_admin_withdrawal(
  p_admin_id uuid, p_withdrawal_id uuid, p_action text,
  p_tx_hash text DEFAULT NULL, p_note text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_row public.usdt_withdrawals%ROWTYPE;
  v_total bigint;
  v_balance bigint;
  v_from_status text;
  v_result jsonb;
  v_available bigint;
  v_tx text := nullif(btrim(coalesce(p_tx_hash, '')), '');
BEGIN
  SELECT * INTO v_row FROM public.usdt_withdrawals w
  WHERE w.id = p_withdrawal_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'stablecoin withdrawal not found'; END IF;
  v_total := v_row.amount_micro + v_row.fee_micro;
  v_from_status := v_row.status;

  IF p_action IN ('approve', 'broadcast', 'confirm')
     AND coalesce((SELECT pr.is_frozen FROM public.profiles pr
                   WHERE pr.id = v_row.user_id), false) THEN
    RAISE EXCEPTION 'This account is frozen. Unfreeze it before releasing the withdrawal, or reject it to refund the balance.';
  END IF;

  IF p_action = 'approve' THEN
    IF v_row.status NOT IN ('queued', 'queued_pool') THEN
      RAISE EXCEPTION 'cannot approve withdrawal in status %', v_row.status;
    END IF;
    IF v_row.asset = 'USDC' THEN
      PERFORM 1 FROM public.stable_asset_pools p
      WHERE p.asset = 'USDC' AND p.chain = v_row.chain FOR UPDATE;
      v_available := public._stable_pool_available('USDC', v_row.chain);
    ELSE
      PERFORM 1 FROM public.usdt_pools p WHERE p.chain = v_row.chain FOR UPDATE;
      v_available := public._usdt_pool_available(v_row.chain);
    END IF;
    IF v_available < v_total THEN
      UPDATE public.usdt_withdrawals
      SET status = 'queued_pool', pool_covered = false, updated_at = now()
      WHERE id = v_row.id;
      v_result := jsonb_build_object('id', v_row.id, 'status', 'queued_pool',
        'asset', v_row.asset, 'pool_covered', false,
        'message', 'Pool on this chain does not cover the withdrawal yet.');
    ELSE
      UPDATE public.usdt_withdrawals
      SET status = 'approved', pool_covered = true, admin_id = p_admin_id,
          admin_note = p_note, decided_at = now(), updated_at = now()
      WHERE id = v_row.id;
      v_result := jsonb_build_object('id', v_row.id, 'status', 'approved',
        'asset', v_row.asset, 'pool_covered', true);
    END IF;
  ELSIF p_action = 'reject' THEN
    IF v_row.status NOT IN ('queued', 'queued_pool') THEN
      RAISE EXCEPTION 'cannot reject withdrawal in status %', v_row.status;
    END IF;
    UPDATE public.usdt_withdrawals
    SET admin_id = p_admin_id, admin_note = p_note WHERE id = v_row.id;
    PERFORM public._usdt_refund_withdrawal(v_row, 'rejected', 'withdrawal_reject_refund');
    v_result := jsonb_build_object('id', v_row.id, 'status', 'rejected',
      'asset', v_row.asset);
  ELSIF p_action = 'broadcast' THEN
    IF v_row.status <> 'approved' THEN
      RAISE EXCEPTION 'cannot broadcast withdrawal in status %', v_row.status;
    END IF;
    IF v_tx IS NULL
       OR (v_row.chain = 'tron' AND v_tx !~ '^[0-9a-fA-F]{64}$')
       OR (v_row.chain <> 'tron' AND v_tx !~ '^0x[0-9a-fA-F]{64}$') THEN
      RAISE EXCEPTION 'A valid transaction hash for this network is required to mark broadcast.';
    END IF;
    IF EXISTS (SELECT 1 FROM public.usdt_withdrawals w
               WHERE w.chain = v_row.chain AND w.asset = v_row.asset
                 AND w.id <> v_row.id
                 AND lower(w.tx_hash) = lower(v_tx)) THEN
      RAISE EXCEPTION 'That transaction hash is already recorded for another withdrawal.';
    END IF;
    UPDATE public.usdt_withdrawals
    SET status = 'broadcast', tx_hash = v_tx,
        admin_id = p_admin_id, broadcast_at = now(), updated_at = now()
    WHERE id = v_row.id;
    v_result := jsonb_build_object('id', v_row.id, 'status', 'broadcast',
      'asset', v_row.asset, 'tx_hash', v_tx);
  ELSIF p_action = 'confirm' THEN
    IF v_row.status <> 'broadcast' THEN
      RAISE EXCEPTION 'cannot confirm withdrawal in status %', v_row.status;
    END IF;
    IF v_row.asset = 'USDC' THEN
      UPDATE public.stable_accounts
      SET balance_minor = balance_minor - v_total,
          reserved_minor = reserved_minor - v_total, updated_at = now()
      WHERE user_id = v_row.user_id AND asset = 'USDC'
      RETURNING balance_minor INTO v_balance;
      PERFORM public._stable_post_journal(
        'withdrawal_settle', 'stable_withdrawal', v_row.id::text,
        'usdc-withdraw-settle:' || v_row.id::text, 'USDC',
        jsonb_build_array(
          jsonb_build_object('account_kind', 'user_reserved',
            'user_id', v_row.user_id, 'amount_minor', -v_total),
          jsonb_build_object('account_kind', 'platform_pool',
            'user_id', NULL, 'amount_minor', v_row.amount_micro))
        || CASE WHEN v_row.fee_micro > 0 THEN jsonb_build_array(
          jsonb_build_object('account_kind', 'platform_revenue',
            'user_id', NULL, 'amount_minor', v_row.fee_micro))
          ELSE '[]'::jsonb END);
      UPDATE public.stable_asset_pools
      SET observed_minor = GREATEST(observed_minor - v_total, 0),
          hot_balance_minor = CASE WHEN hot_balance_minor IS NULL THEN NULL
            ELSE GREATEST(hot_balance_minor - v_total, 0) END,
          updated_at = now()
      WHERE asset = 'USDC' AND chain = v_row.chain;
    ELSE
      UPDATE public.usdt_accounts
      SET balance_micro = balance_micro - v_total,
          reserved_micro = reserved_micro - v_total, updated_at = now()
      WHERE user_id = v_row.user_id
      RETURNING balance_micro INTO v_balance;
      PERFORM public._usdt_post_journal(
        'withdrawal_settle', 'usdt_withdrawal', v_row.id::text,
        'usdt-withdraw-settle:' || v_row.id::text,
        jsonb_build_array(
          jsonb_build_object('account_kind', 'user_reserved',
            'user_id', v_row.user_id, 'amount_micro', -v_total,
            'balance_after_micro', v_balance),
          jsonb_build_object('account_kind', 'platform_contra',
            'user_id', NULL, 'amount_micro', v_row.amount_micro,
            'balance_after_micro', NULL))
        || CASE WHEN v_row.fee_micro > 0 THEN jsonb_build_array(
          jsonb_build_object('account_kind', 'platform_revenue',
            'user_id', NULL, 'amount_micro', v_row.fee_micro,
            'balance_after_micro', NULL))
          ELSE '[]'::jsonb END);
      UPDATE public.usdt_pools
      SET observed_balance_micro = GREATEST(observed_balance_micro - v_total, 0),
          updated_at = now()
      WHERE chain = v_row.chain;
    END IF;
    UPDATE public.usdt_withdrawals
    SET status = 'confirmed', admin_id = p_admin_id,
        confirmed_at = now(), updated_at = now()
    WHERE id = v_row.id;
    v_result := jsonb_build_object('id', v_row.id, 'status', 'confirmed',
      'asset', v_row.asset, 'balance_micro', v_balance);
  ELSIF p_action = 'fail' THEN
    IF v_row.status NOT IN ('approved', 'broadcast') THEN
      RAISE EXCEPTION 'cannot fail withdrawal in status %', v_row.status;
    END IF;
    UPDATE public.usdt_withdrawals
    SET admin_id = p_admin_id, admin_note = p_note WHERE id = v_row.id;
    PERFORM public._usdt_refund_withdrawal(v_row, 'failed', 'withdrawal_fail_refund');
    v_result := jsonb_build_object('id', v_row.id, 'status', 'failed',
      'asset', v_row.asset);
  ELSE
    RAISE EXCEPTION 'unknown stablecoin withdrawal action %', p_action;
  END IF;

  INSERT INTO public.audit_logs
    (user_id, action, table_name, record_id, old_values, new_values)
  VALUES (p_admin_id,
          lower(v_row.asset) || '_withdrawal_' || p_action,
          'usdt_withdrawals', v_row.id::text,
          jsonb_build_object('status', v_from_status),
          jsonb_build_object('status', v_result->>'status',
                             'asset', v_row.asset,
                             'chain', v_row.chain,
                             'amount_micro', v_row.amount_micro,
                             'owner_id', v_row.user_id,
                             'tx_hash', v_tx, 'note', p_note));
  RETURN v_result;
END $$;

-- ── 9. USDC pool observation v2 + admin pool settings + overview ─
CREATE OR REPLACE FUNCTION public.stable_set_pool_observation_v2(
  p_asset text, p_chain text,
  p_hot_wallet_address text, p_cold_wallet_address text,
  p_observed_minor bigint, p_hot_balance_minor bigint,
  p_unswept_balance_minor bigint, p_cold_balance_minor bigint,
  p_gas_balance_native numeric, p_source text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_row public.stable_asset_pools%ROWTYPE;
BEGIN
  IF p_asset <> 'USDC' THEN
    RAISE EXCEPTION 'stable_set_pool_observation_v2 is USDC-only; USDT uses usdt_set_pool_observation_v2';
  END IF;
  IF p_chain NOT IN ('ethereum','base','polygon','arbitrum','bsc') THEN
    RAISE EXCEPTION 'USDC pool chain must be EVM, got %', p_chain;
  END IF;
  IF p_observed_minor IS NULL OR p_observed_minor < 0
     OR char_length(trim(coalesce(p_source, ''))) < 3 THEN
    RAISE EXCEPTION 'observation needs a non-negative balance and a source';
  END IF;
  INSERT INTO public.stable_pool_observations
    (asset, chain, observed_minor, source, hot_wallet_address, actor_id)
  VALUES ('USDC', p_chain, p_observed_minor, trim(p_source),
    p_hot_wallet_address, NULL);
  UPDATE public.stable_asset_pools SET
    hot_wallet_address = COALESCE(p_hot_wallet_address, hot_wallet_address),
    cold_wallet_address = COALESCE(p_cold_wallet_address, cold_wallet_address),
    observed_minor = p_observed_minor,
    hot_balance_minor = p_hot_balance_minor,
    unswept_balance_minor = p_unswept_balance_minor,
    cold_balance_minor = p_cold_balance_minor,
    gas_balance_native = p_gas_balance_native,
    gas_observed_at = CASE WHEN p_gas_balance_native IS NULL
      THEN gas_observed_at ELSE now() END,
    observed_at = now(), observation_source = trim(p_source),
    configured = COALESCE(p_hot_wallet_address, hot_wallet_address) IS NOT NULL,
    updated_at = now()
  WHERE asset = 'USDC' AND chain = p_chain
  RETURNING * INTO v_row;
  IF NOT FOUND THEN RAISE EXCEPTION 'unknown USDC chain %', p_chain; END IF;
  IF p_gas_balance_native IS NOT NULL THEN
    UPDATE public.stablecoin_gas_float
    SET observed_native = p_gas_balance_native, observed_at = now(),
        updated_at = now()
    WHERE chain = p_chain;
  END IF;
  RETURN to_jsonb(v_row);
END $$;

CREATE OR REPLACE FUNCTION public.stable_admin_set_pool(
  p_admin_id uuid, p_asset text, p_chain text,
  p_hot_wallet_address text DEFAULT NULL,
  p_cold_wallet_address text DEFAULT NULL,
  p_withdraw_fee_minor bigint DEFAULT NULL,
  p_sweep_threshold_micro bigint DEFAULT NULL,
  p_hot_target_micro bigint DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_row public.stable_asset_pools%ROWTYPE;
BEGIN
  IF p_admin_id IS NULL
     OR NOT public.has_role(p_admin_id, 'super_admin'::app_role) THEN
    RAISE EXCEPTION 'only the super admin can change pool wallets or fees';
  END IF;
  IF p_asset <> 'USDC'
     OR p_chain NOT IN ('ethereum','base','polygon','arbitrum','bsc') THEN
    RAISE EXCEPTION 'USDC pools are EVM-only, got % on %', p_asset, p_chain;
  END IF;
  IF (p_hot_wallet_address IS NOT NULL
        AND p_hot_wallet_address !~ '^0x[0-9a-fA-F]{40}$')
     OR (p_cold_wallet_address IS NOT NULL
        AND p_cold_wallet_address !~ '^0x[0-9a-fA-F]{40}$') THEN
    RAISE EXCEPTION 'hot/cold wallet address is not valid for this network';
  END IF;
  IF p_hot_wallet_address IS NOT NULL AND p_cold_wallet_address IS NOT NULL
     AND lower(p_hot_wallet_address) = lower(p_cold_wallet_address) THEN
    RAISE EXCEPTION 'hot and cold wallets must be different addresses';
  END IF;
  UPDATE public.stable_asset_pools SET
    hot_wallet_address = COALESCE(p_hot_wallet_address, hot_wallet_address),
    cold_wallet_address = COALESCE(p_cold_wallet_address, cold_wallet_address),
    withdraw_fee_minor = COALESCE(p_withdraw_fee_minor, withdraw_fee_minor),
    sweep_threshold_micro = COALESCE(p_sweep_threshold_micro, sweep_threshold_micro),
    hot_target_micro = COALESCE(p_hot_target_micro, hot_target_micro),
    configured = COALESCE(p_hot_wallet_address, hot_wallet_address) IS NOT NULL,
    updated_at = now()
  WHERE asset = 'USDC' AND chain = p_chain
  RETURNING * INTO v_row;
  IF NOT FOUND THEN RAISE EXCEPTION 'unknown USDC chain %', p_chain; END IF;
  INSERT INTO public.audit_logs
    (user_id, action, table_name, record_id, old_values, new_values)
  VALUES (p_admin_id, 'usdc_pool_settings', 'stable_asset_pools',
          'USDC:' || p_chain, NULL, to_jsonb(v_row));
  RETURN to_jsonb(v_row);
END $$;

CREATE OR REPLACE FUNCTION public.stable_usdc_overview()
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT jsonb_build_object(
    'config', (SELECT to_jsonb(c) FROM public.stable_config c WHERE c.id = 1),
    'pools', COALESCE((SELECT jsonb_agg(jsonb_build_object(
        'asset', p.asset, 'chain', p.chain,
        'hot_wallet_address', p.hot_wallet_address,
        'cold_wallet_address', p.cold_wallet_address,
        'observed_minor', p.observed_minor,
        'hot_balance_minor', p.hot_balance_minor,
        'unswept_balance_minor', p.unswept_balance_minor,
        'cold_balance_minor', p.cold_balance_minor,
        'gas_balance_native', p.gas_balance_native,
        'gas_observed_at', p.gas_observed_at,
        'observed_at', p.observed_at,
        'observation_source', p.observation_source,
        'withdraw_fee_minor', p.withdraw_fee_minor,
        'sweep_threshold_micro', p.sweep_threshold_micro,
        'hot_target_micro', p.hot_target_micro,
        'configured', p.configured,
        'available_minor', public._stable_pool_available('USDC', p.chain),
        'queued_count', (SELECT COUNT(*) FROM public.usdt_withdrawals w
          WHERE w.asset = 'USDC' AND w.chain = p.chain
            AND w.status IN ('queued','queued_pool')),
        'queued_micro', COALESCE((SELECT SUM(w.amount_micro + w.fee_micro)
          FROM public.usdt_withdrawals w
          WHERE w.asset = 'USDC' AND w.chain = p.chain
            AND w.status IN ('queued','queued_pool')), 0)
      ) ORDER BY p.chain)
      FROM public.stable_asset_pools p WHERE p.asset = 'USDC'), '[]'::jsonb),
    'total_liabilities_minor', COALESCE(
      (SELECT SUM(a.balance_minor) FROM public.stable_accounts a
       WHERE a.asset = 'USDC'), 0),
    'total_reserved_minor', COALESCE(
      (SELECT SUM(a.reserved_minor) FROM public.stable_accounts a
       WHERE a.asset = 'USDC'), 0),
    'account_count', (SELECT COUNT(*) FROM public.stable_accounts a
      WHERE a.asset = 'USDC'),
    'sweep_queue', COALESCE((SELECT jsonb_agg(to_jsonb(s) ORDER BY s.created_at)
      FROM (SELECT * FROM public.stablecoin_sweeps
            WHERE status IN ('planned','approved','awaiting_signature','broadcast')
            ORDER BY created_at LIMIT 200) s), '[]'::jsonb))
$$;

-- ── 10. Offline-sign queue columns + status widening ─────────────
ALTER TABLE public.stablecoin_sweeps
  ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'deposit_to_hot'
    CHECK (kind IN ('deposit_to_hot','hot_to_cold','cold_to_hot','withdrawal')),
  ADD COLUMN IF NOT EXISTS withdrawal_id uuid
    REFERENCES public.usdt_withdrawals(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS derivation_index integer
    CHECK (derivation_index IS NULL OR derivation_index >= 0),
  ADD COLUMN IF NOT EXISTS xpub_fingerprint text,
  ADD COLUMN IF NOT EXISTS unsigned_tx jsonb,
  ADD COLUMN IF NOT EXISTS unsigned_canonical text,
  ADD COLUMN IF NOT EXISTS unsigned_fingerprint text,
  ADD COLUMN IF NOT EXISTS signing_hash text,
  ADD COLUMN IF NOT EXISTS nonce bigint CHECK (nonce IS NULL OR nonce >= 0),
  ADD COLUMN IF NOT EXISTS gas_limit bigint
    CHECK (gas_limit IS NULL OR gas_limit > 0),
  ADD COLUMN IF NOT EXISTS fee_cap_wei numeric
    CHECK (fee_cap_wei IS NULL OR fee_cap_wei > 0),
  ADD COLUMN IF NOT EXISTS approved_by uuid,
  ADD COLUMN IF NOT EXISTS approved_at timestamptz,
  ADD COLUMN IF NOT EXISTS unsigned_built_at timestamptz,
  ADD COLUMN IF NOT EXISTS expires_at timestamptz,
  ADD COLUMN IF NOT EXISTS broadcast_at timestamptz,
  ADD COLUMN IF NOT EXISTS verified_at timestamptz,
  ADD COLUMN IF NOT EXISTS verification jsonb,
  ADD COLUMN IF NOT EXISTS settled_at timestamptz;
DO $$
DECLARE v_con text;
BEGIN
  SELECT conname INTO v_con FROM pg_constraint
  WHERE conrelid = 'public.stablecoin_sweeps'::regclass AND contype = 'c'
    AND pg_get_constraintdef(oid) LIKE '%gas_funded%';
  IF v_con IS NOT NULL THEN
    EXECUTE format(
      'ALTER TABLE public.stablecoin_sweeps DROP CONSTRAINT %I', v_con);
  END IF;
END $$;
ALTER TABLE public.stablecoin_sweeps
  DROP CONSTRAINT IF EXISTS stablecoin_sweeps_status_check;
ALTER TABLE public.stablecoin_sweeps
  ADD CONSTRAINT stablecoin_sweeps_status_check CHECK (status IN
    ('planned','approved','awaiting_signature','broadcast','confirmed',
     'failed','cancelled','expired','gas_funded'));
CREATE UNIQUE INDEX IF NOT EXISTS uq_stablecoin_sweeps_chain_tx_hash
  ON public.stablecoin_sweeps (chain, lower(tx_hash))
  WHERE tx_hash IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_stablecoin_sweeps_fingerprint
  ON public.stablecoin_sweeps (unsigned_fingerprint)
  WHERE unsigned_fingerprint IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_stablecoin_sweeps_withdrawal
  ON public.stablecoin_sweeps (withdrawal_id)
  WHERE withdrawal_id IS NOT NULL;
-- One live queue row per withdrawal: no double-signing a payout.
CREATE UNIQUE INDEX IF NOT EXISTS uq_stablecoin_sweeps_live_withdrawal
  ON public.stablecoin_sweeps (withdrawal_id)
  WHERE withdrawal_id IS NOT NULL
    AND status IN ('planned','approved','awaiting_signature','broadcast');

-- Pool hot/cold lookup for route discipline, per asset.
CREATE OR REPLACE FUNCTION public._stable_pool_wallets(
  p_asset text, p_chain text)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT CASE WHEN p_asset = 'USDC' THEN
    (SELECT jsonb_build_object('hot', p.hot_wallet_address,
                               'cold', p.cold_wallet_address)
     FROM public.stable_asset_pools p
     WHERE p.asset = 'USDC' AND p.chain = p_chain)
  ELSE
    (SELECT jsonb_build_object('hot', p.hot_wallet_address,
                               'cold', p.cold_wallet_address)
     FROM public.usdt_pools p WHERE p.chain = p_chain)
  END
$$;
REVOKE EXECUTE ON FUNCTION public._stable_pool_wallets(text, text)
  FROM anon, authenticated, PUBLIC;

-- Create a planned queue row. Route discipline is enforced here,
-- not just in the edge function: deposit sweeps land in hot,
-- hot_to_cold lands in cold, withdrawals leave from hot.
CREATE OR REPLACE FUNCTION public.stable_sweep_create(
  p_admin_id uuid, p_kind text, p_asset text, p_chain text,
  p_from_address text, p_to_address text, p_amount_micro bigint,
  p_withdrawal_id uuid DEFAULT NULL,
  p_derivation_index integer DEFAULT NULL,
  p_xpub_fingerprint text DEFAULT NULL,
  p_idempotency_key text DEFAULT NULL,
  p_note text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_asset text := upper(btrim(coalesce(p_asset, '')));
  v_existing public.stablecoin_sweeps%ROWTYPE;
  v_wallets jsonb;
  v_hot text;
  v_cold text;
  v_w public.usdt_withdrawals%ROWTYPE;
  v_row public.stablecoin_sweeps%ROWTYPE;
  v_key text := coalesce(nullif(btrim(coalesce(p_idempotency_key, '')), ''),
    'sweep:' || gen_random_uuid()::text);
BEGIN
  IF p_admin_id IS NULL
     OR NOT public.has_role(p_admin_id, 'super_admin'::app_role) THEN
    RAISE EXCEPTION 'only the super admin can queue sweeps';
  END IF;
  IF v_asset NOT IN ('USDT','USDC') THEN
    RAISE EXCEPTION 'unknown stablecoin asset %', p_asset;
  END IF;
  IF p_chain = 'tron' THEN
    RAISE EXCEPTION 'The offline-sign queue builds EVM transactions only; Tron transfers are signed with Tron tooling and recorded through the withdrawal flow.';
  END IF;
  IF p_chain NOT IN ('ethereum','base','polygon','arbitrum','bsc') THEN
    RAISE EXCEPTION 'unknown stablecoin chain %', p_chain;
  END IF;
  IF p_kind NOT IN ('deposit_to_hot','hot_to_cold','cold_to_hot','withdrawal') THEN
    RAISE EXCEPTION 'unknown sweep kind %', p_kind;
  END IF;
  IF p_amount_micro IS NULL OR p_amount_micro <= 0 THEN
    RAISE EXCEPTION 'sweep amount must be positive';
  END IF;
  IF coalesce(p_from_address, '') !~ '^0x[0-9a-fA-F]{40}$'
     OR coalesce(p_to_address, '') !~ '^0x[0-9a-fA-F]{40}$'
     OR lower(p_to_address) = '0x' || repeat('0', 40) THEN
    RAISE EXCEPTION 'sweep addresses are not valid for this network';
  END IF;
  IF lower(p_from_address) = lower(p_to_address) THEN
    RAISE EXCEPTION 'sweep source and destination are the same address';
  END IF;

  SELECT * INTO v_existing FROM public.stablecoin_sweeps s
  WHERE s.idempotency_key = v_key;
  IF FOUND THEN
    IF v_existing.kind <> p_kind OR v_existing.asset <> v_asset
       OR v_existing.chain <> p_chain
       OR lower(v_existing.from_address) <> lower(p_from_address)
       OR lower(v_existing.to_address) <> lower(p_to_address)
       OR v_existing.amount_micro <> p_amount_micro
       OR v_existing.withdrawal_id IS DISTINCT FROM p_withdrawal_id THEN
      RAISE EXCEPTION 'This sweep request key was already used for a different sweep.';
    END IF;
    RETURN to_jsonb(v_existing) || jsonb_build_object('idempotent_replay', true);
  END IF;

  v_wallets := public._stable_pool_wallets(v_asset, p_chain);
  v_hot := v_wallets->>'hot';
  v_cold := v_wallets->>'cold';
  IF p_kind = 'deposit_to_hot' THEN
    IF v_hot IS NULL THEN
      RAISE EXCEPTION 'No hot wallet is configured for % on %; set it before sweeping.', v_asset, p_chain;
    END IF;
    IF lower(p_to_address) <> lower(v_hot) THEN
      RAISE EXCEPTION 'Deposit sweeps must land in the configured hot wallet, nowhere else.';
    END IF;
    IF lower(p_from_address) = lower(v_hot)
       OR (v_cold IS NOT NULL AND lower(p_from_address) = lower(v_cold)) THEN
      RAISE EXCEPTION 'Deposit sweep source is the hot/cold wallet itself.';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM public.usdt_deposit_addresses a
                   WHERE a.chain = p_chain AND a.family = 'evm'
                     AND lower(a.address) = lower(p_from_address)) THEN
      RAISE EXCEPTION 'Deposit sweep source is not an assigned deposit address on this chain.';
    END IF;
  ELSIF p_kind = 'hot_to_cold' THEN
    IF v_hot IS NULL OR v_cold IS NULL THEN
      RAISE EXCEPTION 'Hot and cold wallets must both be configured before moving funds to cold.';
    END IF;
    IF lower(p_from_address) <> lower(v_hot)
       OR lower(p_to_address) <> lower(v_cold) THEN
      RAISE EXCEPTION 'hot_to_cold must move from the configured hot wallet to the configured cold wallet.';
    END IF;
  ELSIF p_kind = 'cold_to_hot' THEN
    IF v_hot IS NULL OR v_cold IS NULL THEN
      RAISE EXCEPTION 'Hot and cold wallets must both be configured before refilling hot.';
    END IF;
    IF lower(p_from_address) <> lower(v_cold)
       OR lower(p_to_address) <> lower(v_hot) THEN
      RAISE EXCEPTION 'cold_to_hot must move from the configured cold wallet to the configured hot wallet.';
    END IF;
  ELSIF p_kind = 'withdrawal' THEN
    IF p_withdrawal_id IS NULL THEN
      RAISE EXCEPTION 'withdrawal queue rows need a withdrawal_id';
    END IF;
    SELECT * INTO v_w FROM public.usdt_withdrawals w
    WHERE w.id = p_withdrawal_id FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'withdrawal not found'; END IF;
    IF v_w.status <> 'approved' THEN
      RAISE EXCEPTION 'withdrawal must be approved before queueing its signing transaction (status %)', v_w.status;
    END IF;
    IF v_w.asset <> v_asset OR v_w.chain <> p_chain
       OR lower(v_w.to_address) <> lower(p_to_address)
       OR v_w.amount_micro <> p_amount_micro THEN
      RAISE EXCEPTION 'queue row does not match the approved withdrawal';
    END IF;
    IF v_hot IS NULL OR lower(p_from_address) <> lower(v_hot) THEN
      RAISE EXCEPTION 'Withdrawal transactions must originate from the configured hot wallet.';
    END IF;
  END IF;

  INSERT INTO public.stablecoin_sweeps (
    kind, chain, asset, from_address, to_address, amount_micro,
    withdrawal_id, derivation_index, xpub_fingerprint,
    idempotency_key, admin_id, note)
  VALUES (p_kind, p_chain, v_asset, p_from_address, p_to_address,
    p_amount_micro, p_withdrawal_id, p_derivation_index,
    p_xpub_fingerprint, v_key, p_admin_id, p_note)
  RETURNING * INTO v_row;
  RETURN to_jsonb(v_row) || jsonb_build_object('idempotent_replay', false);
END $$;

-- Approve: reserve estimated gas against a FRESH gas-float
-- observation. A sweep that cannot pay gas is not approved.
CREATE OR REPLACE FUNCTION public.stable_sweep_approve(
  p_admin_id uuid, p_sweep_id uuid, p_estimated_gas_native numeric)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_row public.stablecoin_sweeps%ROWTYPE;
  v_float public.stablecoin_gas_float%ROWTYPE;
BEGIN
  IF p_admin_id IS NULL
     OR NOT public.has_role(p_admin_id, 'super_admin'::app_role) THEN
    RAISE EXCEPTION 'only the super admin can approve sweeps';
  END IF;
  SELECT * INTO v_row FROM public.stablecoin_sweeps s
  WHERE s.id = p_sweep_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'sweep not found'; END IF;
  IF v_row.status <> 'planned' THEN
    RAISE EXCEPTION 'cannot approve sweep in status %', v_row.status;
  END IF;
  IF p_estimated_gas_native IS NULL OR p_estimated_gas_native <= 0 THEN
    RAISE EXCEPTION 'a positive gas estimate is required to approve a sweep';
  END IF;
  SELECT * INTO v_float FROM public.stablecoin_gas_float g
  WHERE g.chain = v_row.chain FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'unknown gas float chain %', v_row.chain; END IF;
  IF v_float.observed_at IS NULL
     OR v_float.observed_at <= now() - interval '30 minutes' THEN
    RAISE EXCEPTION 'gas float observation on % is stale; refresh pool observations before approving', v_row.chain;
  END IF;
  IF v_float.observed_native - v_float.reserved_native
       < p_estimated_gas_native THEN
    RAISE EXCEPTION 'gas float on % cannot cover this sweep; top up gas first', v_row.chain;
  END IF;
  UPDATE public.stablecoin_gas_float
  SET reserved_native = reserved_native + p_estimated_gas_native,
      updated_at = now()
  WHERE chain = v_row.chain;
  UPDATE public.stablecoin_sweeps SET
    status = 'approved', approved_by = p_admin_id, approved_at = now(),
    gas_reserved_native = p_estimated_gas_native,
    admin_id = p_admin_id, updated_at = now()
  WHERE id = v_row.id RETURNING * INTO v_row;
  RETURN to_jsonb(v_row);
END $$;

-- Attach the unsigned tx built by the edge function. The fingerprint
-- is recomputed in SQL (extensions.digest) over the canonical string
-- so a tampered payload cannot be bound to an approved row.
CREATE OR REPLACE FUNCTION public.stable_sweep_attach_unsigned(
  p_admin_id uuid, p_sweep_id uuid, p_unsigned_tx jsonb,
  p_unsigned_canonical text, p_fingerprint text,
  p_signing_hash text, p_nonce bigint, p_gas_limit bigint,
  p_fee_cap_wei numeric, p_expires_at timestamptz)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_row public.stablecoin_sweeps%ROWTYPE;
  v_computed text;
  v_warnings text[] := ARRAY[]::text[];
BEGIN
  IF p_admin_id IS NULL
     OR NOT public.has_role(p_admin_id, 'super_admin'::app_role) THEN
    RAISE EXCEPTION 'only the super admin can attach unsigned transactions';
  END IF;
  SELECT * INTO v_row FROM public.stablecoin_sweeps s
  WHERE s.id = p_sweep_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'sweep not found'; END IF;
  IF v_row.status = 'awaiting_signature'
     AND v_row.unsigned_fingerprint = lower(btrim(coalesce(p_fingerprint, ''))) THEN
    RETURN to_jsonb(v_row) || jsonb_build_object('idempotent_replay', true);
  END IF;
  IF v_row.status <> 'approved' THEN
    RAISE EXCEPTION 'cannot attach an unsigned transaction to a sweep in status %', v_row.status;
  END IF;
  IF p_unsigned_tx IS NULL OR p_unsigned_canonical IS NULL
     OR length(p_unsigned_canonical) < 40 THEN
    RAISE EXCEPTION 'unsigned transaction payload is required';
  END IF;
  v_computed := encode(
    extensions.digest(convert_to(p_unsigned_canonical, 'UTF8'), 'sha256'),
    'hex');
  IF v_computed <> lower(btrim(coalesce(p_fingerprint, ''))) THEN
    RAISE EXCEPTION 'unsigned transaction fingerprint mismatch; refusing to bind a tampered payload';
  END IF;
  IF upper(coalesce(p_unsigned_tx->>'asset', '')) <> v_row.asset
     OR coalesce(p_unsigned_tx->>'chainId', '') <> v_row.chain
     OR lower(coalesce(p_unsigned_tx->>'fromAddress', ''))
          <> lower(v_row.from_address)
     OR lower(coalesce(p_unsigned_tx->>'toAddress', ''))
          <> lower(v_row.to_address)
     OR coalesce(p_unsigned_tx->>'amountMicro', '')
          <> v_row.amount_micro::text THEN
    RAISE EXCEPTION 'unsigned transaction does not match the approved sweep row';
  END IF;
  IF coalesce(p_signing_hash, '') !~ '^0x[0-9a-fA-F]{64}$'
     OR p_nonce IS NULL OR p_nonce < 0
     OR p_gas_limit IS NULL OR p_gas_limit <= 0
     OR p_gas_limit > 300000
     OR p_fee_cap_wei IS NULL OR p_fee_cap_wei <= 0 THEN
    RAISE EXCEPTION 'unsigned transaction gas/nonce fields are not sane';
  END IF;
  IF p_expires_at IS NULL OR p_expires_at <= now()
     OR p_expires_at > now() + interval '7 days' THEN
    RAISE EXCEPTION 'unsigned transaction expiry must be within the next 7 days';
  END IF;
  IF p_gas_limit > 150000 THEN
    v_warnings := array_append(v_warnings,
      'gas limit above 150000 for an ERC-20 transfer; double-check before signing');
  END IF;
  UPDATE public.stablecoin_sweeps SET
    status = 'awaiting_signature',
    unsigned_tx = p_unsigned_tx,
    unsigned_canonical = p_unsigned_canonical,
    unsigned_fingerprint = v_computed,
    signing_hash = lower(p_signing_hash),
    nonce = p_nonce, gas_limit = p_gas_limit, fee_cap_wei = p_fee_cap_wei,
    unsigned_built_at = now(), expires_at = p_expires_at,
    admin_id = p_admin_id, updated_at = now()
  WHERE id = v_row.id RETURNING * INTO v_row;
  RETURN to_jsonb(v_row) || jsonb_build_object(
    'idempotent_replay', false, 'warnings', to_jsonb(v_warnings));
END $$;

-- Record the broadcast hash after offline signing. Withdrawal rows
-- move the withdrawal to broadcast in the same transaction.
CREATE OR REPLACE FUNCTION public.stable_sweep_record_broadcast(
  p_admin_id uuid, p_sweep_id uuid, p_tx_hash text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_row public.stablecoin_sweeps%ROWTYPE;
  v_tx text := lower(btrim(coalesce(p_tx_hash, '')));
BEGIN
  IF p_admin_id IS NULL
     OR NOT public.has_role(p_admin_id, 'super_admin'::app_role) THEN
    RAISE EXCEPTION 'only the super admin can record sweep broadcasts';
  END IF;
  SELECT * INTO v_row FROM public.stablecoin_sweeps s
  WHERE s.id = p_sweep_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'sweep not found'; END IF;
  IF v_row.status = 'broadcast' AND lower(coalesce(v_row.tx_hash, '')) = v_tx THEN
    RETURN to_jsonb(v_row) || jsonb_build_object('idempotent_replay', true);
  END IF;
  IF v_row.status <> 'awaiting_signature' THEN
    RAISE EXCEPTION 'cannot record broadcast for a sweep in status %', v_row.status;
  END IF;
  IF v_row.expires_at IS NOT NULL AND v_row.expires_at <= now() THEN
    RAISE EXCEPTION 'unsigned transaction expired; expire this row and rebuild with a fresh nonce/fee estimate';
  END IF;
  IF v_tx !~ '^0x[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'A valid EVM transaction hash is required to mark broadcast.';
  END IF;
  IF EXISTS (SELECT 1 FROM public.stablecoin_sweeps s
             WHERE s.id <> v_row.id AND lower(s.tx_hash) = v_tx)
     OR EXISTS (SELECT 1 FROM public.usdt_withdrawals w
                WHERE lower(w.tx_hash) = v_tx
                  AND w.id IS DISTINCT FROM v_row.withdrawal_id) THEN
    RAISE EXCEPTION 'That transaction hash is already recorded elsewhere.';
  END IF;
  UPDATE public.stablecoin_sweeps SET
    status = 'broadcast', tx_hash = v_tx, broadcast_at = now(),
    admin_id = p_admin_id, updated_at = now()
  WHERE id = v_row.id RETURNING * INTO v_row;
  IF v_row.kind = 'withdrawal' AND v_row.withdrawal_id IS NOT NULL THEN
    PERFORM public.usdt_admin_withdrawal(
      p_admin_id, v_row.withdrawal_id, 'broadcast', v_tx,
      'offline-sign queue ' || v_row.id::text);
  END IF;
  RETURN to_jsonb(v_row) || jsonb_build_object('idempotent_replay', false);
END $$;

-- Settle after the edge function verified the exact transfer in the
-- receipt. Releases the gas reservation; withdrawal rows settle the
-- ledger through usdt_admin_withdrawal in the same transaction.
CREATE OR REPLACE FUNCTION public.stable_sweep_settle(
  p_admin_id uuid, p_sweep_id uuid, p_verification jsonb,
  p_gas_spent_native numeric DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_row public.stablecoin_sweeps%ROWTYPE;
BEGIN
  IF p_admin_id IS NULL
     OR NOT public.has_role(p_admin_id, 'super_admin'::app_role) THEN
    RAISE EXCEPTION 'only the super admin can settle sweeps';
  END IF;
  SELECT * INTO v_row FROM public.stablecoin_sweeps s
  WHERE s.id = p_sweep_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'sweep not found'; END IF;
  IF v_row.status = 'confirmed' THEN
    RETURN to_jsonb(v_row) || jsonb_build_object('idempotent_replay', true);
  END IF;
  IF v_row.status <> 'broadcast' THEN
    RAISE EXCEPTION 'cannot settle a sweep in status %; broadcast hash and on-chain verification come first', v_row.status;
  END IF;
  IF coalesce((p_verification->>'matched')::boolean, false) IS NOT TRUE THEN
    RAISE EXCEPTION 'on-chain verification did not match the exact transfer; refusing to settle';
  END IF;
  UPDATE public.stablecoin_gas_float
  SET reserved_native = GREATEST(reserved_native - v_row.gas_reserved_native, 0),
      observed_native = GREATEST(
        observed_native - COALESCE(p_gas_spent_native, v_row.gas_reserved_native), 0),
      updated_at = now()
  WHERE chain = v_row.chain;
  UPDATE public.stablecoin_sweeps SET
    status = 'confirmed', verification = p_verification,
    verified_at = now(), settled_at = now(), decided_at = now(),
    gas_spent_native = COALESCE(p_gas_spent_native, gas_reserved_native),
    admin_id = p_admin_id, updated_at = now()
  WHERE id = v_row.id RETURNING * INTO v_row;
  IF v_row.kind = 'withdrawal' AND v_row.withdrawal_id IS NOT NULL THEN
    PERFORM public.usdt_admin_withdrawal(
      p_admin_id, v_row.withdrawal_id, 'confirm', NULL,
      'offline-sign queue settled ' || v_row.id::text);
  END IF;
  INSERT INTO public.audit_logs
    (user_id, action, table_name, record_id, old_values, new_values)
  VALUES (p_admin_id, 'stable_sweep_settle', 'stablecoin_sweeps',
          v_row.id::text,
          jsonb_build_object('status', 'broadcast'),
          jsonb_build_object('status', 'confirmed', 'kind', v_row.kind,
            'asset', v_row.asset, 'chain', v_row.chain,
            'amount_micro', v_row.amount_micro, 'tx_hash', v_row.tx_hash));
  RETURN to_jsonb(v_row) || jsonb_build_object('idempotent_replay', false);
END $$;

-- Fail / cancel / expire: release the gas reservation. A broadcast
-- withdrawal row that fails on-chain refunds through the withdrawal
-- fail path; pre-broadcast cancel leaves the withdrawal approved.
CREATE OR REPLACE FUNCTION public.stable_sweep_abandon(
  p_admin_id uuid, p_sweep_id uuid, p_action text,
  p_note text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_row public.stablecoin_sweeps%ROWTYPE;
  v_new_status text;
BEGIN
  IF p_admin_id IS NULL
     OR NOT public.has_role(p_admin_id, 'super_admin'::app_role) THEN
    RAISE EXCEPTION 'only the super admin can abandon sweeps';
  END IF;
  SELECT * INTO v_row FROM public.stablecoin_sweeps s
  WHERE s.id = p_sweep_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'sweep not found'; END IF;
  IF p_action = 'fail'
     AND v_row.status IN ('planned','approved','awaiting_signature','broadcast') THEN
    v_new_status := 'failed';
  ELSIF p_action = 'cancel'
     AND v_row.status IN ('planned','approved','awaiting_signature') THEN
    v_new_status := 'cancelled';
  ELSIF p_action = 'expire'
     AND v_row.status IN ('approved','awaiting_signature') THEN
    v_new_status := 'expired';
  ELSE
    RAISE EXCEPTION 'cannot % sweep in status %', p_action, v_row.status;
  END IF;
  IF v_row.gas_reserved_native > 0 THEN
    UPDATE public.stablecoin_gas_float
    SET reserved_native = GREATEST(reserved_native - v_row.gas_reserved_native, 0),
        updated_at = now()
    WHERE chain = v_row.chain;
  END IF;
  UPDATE public.stablecoin_sweeps SET
    status = v_new_status, note = COALESCE(p_note, note),
    admin_id = p_admin_id, decided_at = now(), updated_at = now()
  WHERE id = v_row.id RETURNING * INTO v_row;
  IF p_action = 'fail' AND v_row.kind = 'withdrawal'
     AND v_row.withdrawal_id IS NOT NULL
     AND EXISTS (SELECT 1 FROM public.usdt_withdrawals w
                 WHERE w.id = v_row.withdrawal_id
                   AND w.status = 'broadcast') THEN
    PERFORM public.usdt_admin_withdrawal(
      p_admin_id, v_row.withdrawal_id, 'fail', NULL,
      'offline-sign queue failed ' || v_row.id::text);
  END IF;
  RETURN to_jsonb(v_row);
END $$;

-- Legacy sweep RPCs: the unverified broadcast/confirm path is closed.
CREATE OR REPLACE FUNCTION public.stablecoin_plan_sweep(
  p_chain text, p_asset text, p_from_address text, p_to_address text,
  p_amount_micro bigint, p_gas_estimate_native numeric,
  p_idempotency_key text, p_admin_id uuid DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  RAISE EXCEPTION 'stablecoin_plan_sweep is retired; use stable_sweep_create + approve + attach_unsigned (offline-sign queue)';
END $$;

CREATE OR REPLACE FUNCTION public.stablecoin_sweep_transition(
  p_sweep_id uuid, p_action text, p_tx_hash text DEFAULT NULL,
  p_gas_spent_native numeric DEFAULT NULL, p_admin_id uuid DEFAULT NULL,
  p_note text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_row public.stablecoin_sweeps%ROWTYPE;
BEGIN
  IF p_action IN ('fail','cancel') THEN
    -- Cleanup of legacy rows only; releases any gas reservation.
    SELECT * INTO v_row FROM public.stablecoin_sweeps s
    WHERE s.id = p_sweep_id FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'stablecoin sweep not found'; END IF;
    IF v_row.status NOT IN ('planned','gas_funded') THEN
      RAISE EXCEPTION 'cannot % sweep in status % via the legacy path; use stable_sweep_abandon', p_action, v_row.status;
    END IF;
    IF v_row.gas_reserved_native > 0 THEN
      UPDATE public.stablecoin_gas_float
      SET reserved_native = GREATEST(reserved_native - v_row.gas_reserved_native, 0),
          updated_at = now()
      WHERE chain = v_row.chain;
    END IF;
    UPDATE public.stablecoin_sweeps SET
      status = CASE WHEN p_action = 'fail' THEN 'failed' ELSE 'cancelled' END,
      admin_id = COALESCE(p_admin_id, admin_id), note = p_note,
      decided_at = now(), updated_at = now()
    WHERE id = v_row.id RETURNING * INTO v_row;
    RETURN to_jsonb(v_row);
  END IF;
  RAISE EXCEPTION 'stablecoin_sweep_transition % is retired; use the offline-sign queue (approve -> attach_unsigned -> record_broadcast -> settle with on-chain verification)', p_action;
END $$;

-- ── 11. ACLs: service_role only, explicit scoped grants ──────────
-- DROP+CREATE inherits anon/authenticated EXECUTE on Supabase;
-- revoke explicitly and grant only service_role. After applying,
-- verify proacl = {postgres, service_role} (REVOKE can no-op when
-- the grantor differs — check has_function_privilege).
DO $$
DECLARE fn text;
BEGIN
  FOREACH fn IN ARRAY ARRAY[
    'public.stable_update_config(uuid, jsonb)',
    'public.stable_set_watcher_cursor(uuid, text, text, bigint)',
    'public.usdt_record_deposit(uuid, text, text, text, integer, text, numeric, bigint, integer, integer, bigint, text, text)',
    'public.usdt_credit_deposit(uuid)',
    'public.usdt_reserve_withdrawal(uuid, text, text, bigint, text, text)',
    'public.usdt_admin_withdrawal(uuid, uuid, text, text, text)',
    'public.stable_set_pool_observation_v2(text, text, text, text, bigint, bigint, bigint, bigint, numeric, text)',
    'public.stable_admin_set_pool(uuid, text, text, text, text, bigint, bigint, bigint)',
    'public.stable_usdc_overview()',
    'public.stable_sweep_create(uuid, text, text, text, text, text, bigint, uuid, integer, text, text, text)',
    'public.stable_sweep_approve(uuid, uuid, numeric)',
    'public.stable_sweep_attach_unsigned(uuid, uuid, jsonb, text, text, text, bigint, bigint, numeric, timestamptz)',
    'public.stable_sweep_record_broadcast(uuid, uuid, text)',
    'public.stable_sweep_settle(uuid, uuid, jsonb, numeric)',
    'public.stable_sweep_abandon(uuid, uuid, text, text)',
    'public.stablecoin_plan_sweep(text, text, text, text, bigint, numeric, text, uuid)',
    'public.stablecoin_sweep_transition(uuid, text, text, numeric, uuid, text)']
  LOOP
    EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM anon, authenticated, PUBLIC', fn);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', fn);
  END LOOP;
END $$;

-- Queue/gas tables stay service-role only under RLS (re-assert).
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'stablecoin_gas_float','stablecoin_sweeps','usdt_watcher_alerts']
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM anon, authenticated, PUBLIC', t);
    EXECUTE format(
      'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.%I TO service_role', t);
  END LOOP;
END $$;

NOTIFY pgrst, 'reload schema';
