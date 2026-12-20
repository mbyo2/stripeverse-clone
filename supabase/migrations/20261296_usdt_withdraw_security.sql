-- 20261296 — USDT withdraw/security/QA hardening (stablecoin stream C,
-- 2026-12-20). Audit of 20261284 (custodial USDT) + 20261292 (send
-- safety all rails) found, and this migration fixes:
--
--   1. Allowlist/step-up destination was the BARE address. All five
--      EVM chains share the 0x format, so an entry/authorization for
--      Ethereum silently covered BSC/Base/Polygon/Arbitrum — the
--      exact wrong-network loss the allowlist exists to prevent.
--      The USDT trigger now binds 'usdt:<chain>:<address>' (EVM
--      lowercased, Tron case-preserved), matching usdt-core.ts
--      usdtSafetyDestination and src/lib/sendSafety.ts. Existing
--      bare-address entries stop matching (fail-closed): custodial
--      USDT ships disabled, so users re-add per network and the 24h
--      cooling-off applies to the new entry.
--   2. No velocity limits: only per-transaction min/max (max default
--      NULL = unlimited). Adds rolling-24h amount + count caps on
--      usdt_config (defaults 10,000 USDT / 10 withdrawals, super_admin
--      tunable via usdt_update_config), enforced inside the reserve
--      RPC under a per-user advisory lock.
--   3. Freeze/KYC were edge-function-only checks. usdt_reserve_
--      withdrawal now re-checks profiles.is_frozen and KYC tier
--      itself, and usdt_admin_withdrawal refuses approve/broadcast/
--      confirm for a frozen owner (reject/fail refunds still work),
--      so freezing an account actually stops queued money leaving.
--   4. Concurrent approves could over-commit a pool: pool coverage
--      was read without locking the pool row. Approve now locks it.
--   5. Broadcast tx_hash was any 10+ char string and reusable across
--      withdrawals (one on-chain payment claimed for two payouts).
--      Format is validated per family and a partial unique index
--      makes (chain, tx_hash) single-use.
--   6. Idempotent reserve replay returned the old row even when the
--      replay carried a different chain/address/amount. Mismatch now
--      raises. The advisory lock also turns the concurrent-replay
--      unique-violation into a clean replay.
--   7. Withdrawal to the user's own deposit address or the chain hot
--      wallet (fee-burning loop / pool confusion) is refused.
--   8. usdt_record_deposit trusted its caller completely: it now
--      verifies the address is assigned to that user on that chain,
--      amount_micro matches amount_base_units at the chain's
--      decimals, tx_hash format, and a conflicting replay (same
--      chain/tx/log, different user/amount) raises instead of
--      silently updating confirmations on someone else's deposit.
--   9. Admin transitions now write audit_logs (actor, from/to status)
--      instead of only overwriting admin_id on the row.
--
-- Custodial gate preserved: no enabled flag is touched; deposits/
-- withdrawals/convert remain disabled until the CEO enablement
-- sequence. CREATE OR REPLACE preserves ACLs; REVOKE/GRANT are
-- re-asserted anyway (silent-REVOKE lesson — verify proacl live).

-- ── 1. Velocity config ───────────────────────────────────────────
ALTER TABLE public.usdt_config
  ADD COLUMN IF NOT EXISTS daily_withdraw_limit_micro bigint
    NOT NULL DEFAULT 10000000000 CHECK (daily_withdraw_limit_micro > 0),
  ADD COLUMN IF NOT EXISTS daily_withdraw_count_limit integer
    NOT NULL DEFAULT 10 CHECK (daily_withdraw_count_limit > 0);
COMMENT ON COLUMN public.usdt_config.daily_withdraw_limit_micro IS
  'Rolling-24h USDT withdrawal cap per user (amount+fee, micro-USDT).';
COMMENT ON COLUMN public.usdt_config.daily_withdraw_count_limit IS
  'Rolling-24h USDT withdrawal count cap per user.';

-- ── 2. One broadcast tx per withdrawal ───────────────────────────
CREATE UNIQUE INDEX IF NOT EXISTS idx_usdt_withdrawals_chain_tx_hash
  ON public.usdt_withdrawals (chain, lower(tx_hash))
  WHERE tx_hash IS NOT NULL;

-- ── 3. Chain-scoped send-safety destination ──────────────────────
CREATE OR REPLACE FUNCTION public.enforce_send_safety_usdt()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  PERFORM public._bmg_enforce_send_safety(
    NEW.user_id, 'usdt',
    'usdt:' || NEW.chain || ':' ||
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

-- ── 4. Reserve: velocity + freeze/KYC + replay mismatch ──────────
CREATE OR REPLACE FUNCTION public.usdt_reserve_withdrawal(
  p_user_id uuid, p_chain text, p_to_address text,
  p_amount_micro bigint, p_idempotency_key text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_cfg public.usdt_config%ROWTYPE;
  v_fee bigint;
  v_hot text;
  v_acct public.usdt_accounts%ROWTYPE;
  v_existing public.usdt_withdrawals%ROWTYPE;
  v_covered boolean;
  v_row public.usdt_withdrawals%ROWTYPE;
  v_dest text := btrim(coalesce(p_to_address, ''));
  v_day_total bigint;
  v_day_count integer;
BEGIN
  -- Serialize one user's reserves: velocity sums and the idempotency
  -- check are only race-free under this lock.
  IF p_idempotency_key IS NULL
     OR length(btrim(p_idempotency_key)) < 8
     OR length(p_idempotency_key) > 128 THEN
    RAISE EXCEPTION 'A withdrawal request key of 8 to 128 characters is required.';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtext('usdt_withdraw:' || p_user_id::text));

  SELECT * INTO v_existing FROM public.usdt_withdrawals w
  WHERE w.user_id = p_user_id AND w.idempotency_key = p_idempotency_key;
  IF FOUND THEN
    IF v_existing.chain <> p_chain
       OR v_existing.amount_micro <> p_amount_micro
       OR (CASE WHEN p_chain = 'tron'
                THEN v_existing.to_address <> v_dest
                ELSE lower(v_existing.to_address) <> lower(v_dest) END) THEN
      RAISE EXCEPTION 'This withdrawal request key was already used for a different withdrawal. Start a new withdrawal instead.';
    END IF;
    RETURN jsonb_build_object('id', v_existing.id, 'status', v_existing.status,
      'amount_micro', v_existing.amount_micro, 'fee_micro', v_existing.fee_micro,
      'pool_covered', v_existing.pool_covered, 'idempotent_replay', true);
  END IF;

  SELECT * INTO v_cfg FROM public.usdt_config c WHERE c.id = 1;
  IF NOT v_cfg.withdrawals_enabled THEN
    RAISE EXCEPTION 'usdt withdrawals are not enabled yet';
  END IF;
  IF p_amount_micro IS NULL OR p_amount_micro < v_cfg.min_withdraw_micro THEN
    RAISE EXCEPTION 'usdt withdrawal below minimum';
  END IF;
  IF v_cfg.max_withdraw_micro IS NOT NULL
     AND p_amount_micro > v_cfg.max_withdraw_micro THEN
    RAISE EXCEPTION 'usdt withdrawal above maximum';
  END IF;
  -- Cheap format guard so no caller can queue a garbage destination;
  -- full checksum/wrong-network classification lives in the edge fn.
  IF p_chain = 'tron' THEN
    IF v_dest !~ '^T[1-9A-HJ-NP-Za-km-z]{33}$' THEN
      RAISE EXCEPTION 'That destination address is not valid for this network.';
    END IF;
  ELSIF p_chain IN ('ethereum','base','polygon','arbitrum','bsc') THEN
    IF v_dest !~ '^0x[0-9a-fA-F]{40}$' OR lower(v_dest) = '0x' || repeat('0', 40) THEN
      RAISE EXCEPTION 'That destination address is not valid for this network.';
    END IF;
  ELSE
    RAISE EXCEPTION 'unknown usdt chain %', p_chain;
  END IF;

  -- Freeze + KYC re-checked at the money RPC, not only the edge fn.
  IF coalesce((SELECT pr.is_frozen FROM public.profiles pr
               WHERE pr.id = p_user_id), false) THEN
    RAISE EXCEPTION 'Your account is currently frozen, so this cannot be completed right now. Please contact support.';
  END IF;
  IF coalesce(public.p2p_kyc_tier(p_user_id), 'T0') = 'T0' THEN
    RAISE EXCEPTION 'Identity verification is required for this. Complete KYC in the app, then try again.';
  END IF;

  SELECT p.withdraw_fee_micro, p.hot_wallet_address INTO v_fee, v_hot
  FROM public.usdt_pools p WHERE p.chain = p_chain;
  IF NOT FOUND THEN RAISE EXCEPTION 'unknown usdt chain %', p_chain; END IF;

  IF v_hot IS NOT NULL AND lower(v_hot) = lower(v_dest) THEN
    RAISE EXCEPTION 'That is the platform hot wallet address. Withdraw to your own wallet instead.';
  END IF;
  IF EXISTS (SELECT 1 FROM public.usdt_deposit_addresses a
             WHERE a.user_id = p_user_id AND a.chain = p_chain
               AND lower(a.address) = lower(v_dest)) THEN
    RAISE EXCEPTION 'That is your own BMaGlass deposit address. Withdraw to an external wallet instead.';
  END IF;

  -- Rolling-24h velocity (amount includes fee; cancelled/rejected/
  -- failed rows do not consume the allowance).
  SELECT coalesce(SUM(w.amount_micro + w.fee_micro), 0), COUNT(*)
    INTO v_day_total, v_day_count
  FROM public.usdt_withdrawals w
  WHERE w.user_id = p_user_id
    AND w.status IN ('queued','queued_pool','approved','broadcast','confirmed')
    AND w.created_at >= now() - interval '24 hours';
  IF v_day_count >= v_cfg.daily_withdraw_count_limit THEN
    RAISE EXCEPTION 'Daily withdrawal count limit reached. Please try again tomorrow.';
  END IF;
  IF v_day_total + p_amount_micro + v_fee > v_cfg.daily_withdraw_limit_micro THEN
    RAISE EXCEPTION 'This withdrawal would exceed your daily USDT withdrawal limit. Please try a smaller amount or wait until tomorrow.';
  END IF;

  PERFORM public._usdt_ensure_account(p_user_id);
  SELECT * INTO v_acct FROM public.usdt_accounts a
  WHERE a.user_id = p_user_id FOR UPDATE;
  IF v_acct.balance_micro - v_acct.reserved_micro < p_amount_micro + v_fee THEN
    RAISE EXCEPTION 'insufficient usdt balance';
  END IF;

  v_covered := public._usdt_pool_available(p_chain) >= p_amount_micro + v_fee;
  INSERT INTO public.usdt_withdrawals (
    user_id, chain, to_address, amount_micro, fee_micro, status,
    pool_covered, idempotency_key)
  VALUES (p_user_id, p_chain, v_dest, p_amount_micro, v_fee,
    CASE WHEN v_covered THEN 'queued' ELSE 'queued_pool' END,
    v_covered, p_idempotency_key)
  RETURNING * INTO v_row;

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
        'balance_after_micro', v_acct.balance_micro),
      jsonb_build_object('account_kind', 'user_reserved',
        'user_id', p_user_id, 'amount_micro', p_amount_micro + v_fee,
        'balance_after_micro', v_acct.balance_micro)));
  RETURN jsonb_build_object('id', v_row.id, 'status', v_row.status,
    'amount_micro', v_row.amount_micro, 'fee_micro', v_row.fee_micro,
    'pool_covered', v_row.pool_covered, 'idempotent_replay', false);
END $$;

-- ── 5. Admin transitions: freeze gate, pool lock, tx format, audit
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
  v_tx text := nullif(btrim(coalesce(p_tx_hash, '')), '');
BEGIN
  SELECT * INTO v_row FROM public.usdt_withdrawals w
  WHERE w.id = p_withdrawal_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'usdt withdrawal not found'; END IF;
  v_total := v_row.amount_micro + v_row.fee_micro;
  v_from_status := v_row.status;

  -- A frozen owner's queued money must not leave: approve/broadcast/
  -- confirm refuse; reject/fail (refunds) remain available.
  IF p_action IN ('approve', 'broadcast', 'confirm')
     AND coalesce((SELECT pr.is_frozen FROM public.profiles pr
                   WHERE pr.id = v_row.user_id), false) THEN
    RAISE EXCEPTION 'This account is frozen. Unfreeze it before releasing the withdrawal, or reject it to refund the balance.';
  END IF;

  IF p_action = 'approve' THEN
    IF v_row.status NOT IN ('queued', 'queued_pool') THEN
      RAISE EXCEPTION 'cannot approve withdrawal in status %', v_row.status;
    END IF;
    -- Lock the pool row so two concurrent approves cannot both pass
    -- the coverage check against the same observed balance.
    PERFORM 1 FROM public.usdt_pools p WHERE p.chain = v_row.chain FOR UPDATE;
    IF public._usdt_pool_available(v_row.chain) < v_total THEN
      UPDATE public.usdt_withdrawals
      SET status = 'queued_pool', pool_covered = false, updated_at = now()
      WHERE id = v_row.id;
      v_result := jsonb_build_object('id', v_row.id, 'status', 'queued_pool',
        'pool_covered', false,
        'message', 'Pool on this chain does not cover the withdrawal yet.');
    ELSE
      UPDATE public.usdt_withdrawals
      SET status = 'approved', pool_covered = true, admin_id = p_admin_id,
          admin_note = p_note, decided_at = now(), updated_at = now()
      WHERE id = v_row.id;
      v_result := jsonb_build_object('id', v_row.id, 'status', 'approved',
        'pool_covered', true);
    END IF;
  ELSIF p_action = 'reject' THEN
    IF v_row.status NOT IN ('queued', 'queued_pool') THEN
      RAISE EXCEPTION 'cannot reject withdrawal in status %', v_row.status;
    END IF;
    UPDATE public.usdt_withdrawals
    SET admin_id = p_admin_id, admin_note = p_note WHERE id = v_row.id;
    PERFORM public._usdt_refund_withdrawal(v_row, 'rejected', 'withdrawal_reject_refund');
    v_result := jsonb_build_object('id', v_row.id, 'status', 'rejected');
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
               WHERE w.chain = v_row.chain AND w.id <> v_row.id
                 AND lower(w.tx_hash) = lower(v_tx)) THEN
      RAISE EXCEPTION 'That transaction hash is already recorded for another withdrawal.';
    END IF;
    UPDATE public.usdt_withdrawals
    SET status = 'broadcast', tx_hash = v_tx,
        admin_id = p_admin_id, broadcast_at = now(), updated_at = now()
    WHERE id = v_row.id;
    v_result := jsonb_build_object('id', v_row.id, 'status', 'broadcast',
      'tx_hash', v_tx);
  ELSIF p_action = 'confirm' THEN
    IF v_row.status <> 'broadcast' THEN
      RAISE EXCEPTION 'cannot confirm withdrawal in status %', v_row.status;
    END IF;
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
    UPDATE public.usdt_withdrawals
    SET status = 'confirmed', admin_id = p_admin_id,
        confirmed_at = now(), updated_at = now()
    WHERE id = v_row.id;
    v_result := jsonb_build_object('id', v_row.id, 'status', 'confirmed',
      'balance_micro', v_balance);
  ELSIF p_action = 'fail' THEN
    IF v_row.status NOT IN ('approved', 'broadcast') THEN
      RAISE EXCEPTION 'cannot fail withdrawal in status %', v_row.status;
    END IF;
    UPDATE public.usdt_withdrawals
    SET admin_id = p_admin_id, admin_note = p_note WHERE id = v_row.id;
    PERFORM public._usdt_refund_withdrawal(v_row, 'failed', 'withdrawal_fail_refund');
    v_result := jsonb_build_object('id', v_row.id, 'status', 'failed');
  ELSE
    RAISE EXCEPTION 'unknown usdt withdrawal action %', p_action;
  END IF;

  INSERT INTO public.audit_logs
    (user_id, action, table_name, record_id, old_values, new_values)
  VALUES (p_admin_id, 'usdt_withdrawal_' || p_action,
          'usdt_withdrawals', v_row.id::text,
          jsonb_build_object('status', v_from_status),
          jsonb_build_object('status', v_result->>'status',
                             'chain', v_row.chain,
                             'amount_micro', v_row.amount_micro,
                             'owner_id', v_row.user_id,
                             'tx_hash', v_tx, 'note', p_note));
  RETURN v_result;
END $$;

-- ── 6. Record deposit: verify assignment/amount, conflict raises ─
-- Integration note: stream A (20261294) widened this RPC with
-- p_block_hash + p_asset and normalized tx hashes; stream C's caller
-- validation is ported INTO that signature here (no old-signature
-- overload may survive). Confirmation floors are stream A's raised
-- values (Base 150 / Polygon 128 / Arbitrum 400).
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
  v_tx text := CASE WHEN p_chain = 'tron'
    THEN lower(regexp_replace(btrim(coalesce(p_tx_hash,'')), '^0x', ''))
    ELSE '0x' || lower(regexp_replace(btrim(coalesce(p_tx_hash,'')), '^0x', '')) END;
BEGIN
  IF p_chain NOT IN ('ethereum','base','polygon','arbitrum','bsc','tron') THEN
    RAISE EXCEPTION 'unknown usdt chain %', p_chain;
  END IF;
  IF COALESCE(p_asset, 'USDT') <> 'USDT' THEN
    RAISE EXCEPTION 'only USDT deposits are recordable, got %', p_asset;
  END IF;
  IF (p_chain = 'tron' AND v_tx !~ '^[0-9a-f]{64}$')
     OR (p_chain <> 'tron' AND v_tx !~ '^0x[0-9a-f]{64}$') THEN
    RAISE EXCEPTION 'invalid usdt deposit tx hash for chain %', p_chain;
  END IF;
  -- Parenthesized: bare CASE..THEN inside IF confuses the PL/pgSQL
  -- condition scanner (first THEN ends the condition).
  IF COALESCE(p_required_confirmations, 0) < (CASE p_chain
       WHEN 'ethereum' THEN 12 WHEN 'base' THEN 150 WHEN 'polygon' THEN 128
       WHEN 'arbitrum' THEN 400 WHEN 'bsc' THEN 15 WHEN 'tron' THEN 19 END) THEN
    RAISE EXCEPTION 'usdt deposit required confirmations below chain minimum';
  END IF;
  IF p_amount_base_units IS NULL OR p_amount_base_units <= 0
     OR p_amount_base_units <> floor(p_amount_base_units)
     OR p_amount_micro IS NULL OR p_amount_micro < 0 THEN
    RAISE EXCEPTION 'invalid usdt deposit amount or confirmations';
  END IF;
  -- BSC USDT is 18dp, every other chain 6dp (usdt-core registry).
  v_expected_micro := CASE WHEN p_chain = 'bsc'
    THEN floor(p_amount_base_units / 1000000000000)::bigint
    ELSE p_amount_base_units::bigint END;
  IF v_expected_micro <> p_amount_micro THEN
    RAISE EXCEPTION 'usdt deposit amount_micro does not match base units';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.usdt_deposit_addresses a
                 WHERE a.user_id = p_user_id AND a.chain = p_chain
                   AND lower(a.address) = lower(btrim(coalesce(p_address, '')))) THEN
    RAISE EXCEPTION 'usdt deposit address is not assigned to this user on this chain';
  END IF;

  INSERT INTO public.usdt_deposits (
    user_id, chain, asset, address, tx_hash, log_index, from_address,
    amount_base_units, amount_micro, confirmations,
    required_confirmations, block_number, block_hash)
  VALUES (p_user_id, p_chain, 'USDT', p_address, v_tx,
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
    RAISE EXCEPTION 'usdt deposit replay conflicts with the recorded deposit';
  END IF;
  RETURN jsonb_build_object('id', v_row.id, 'status', v_row.status,
    'confirmations', v_row.confirmations,
    'required_confirmations', v_row.required_confirmations,
    'amount_micro', v_row.amount_micro);
END $$;

-- ── 7. Config: velocity keys + range sanity ──────────────────────
CREATE OR REPLACE FUNCTION public.usdt_update_config(p_patch jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_row public.usdt_config%ROWTYPE;
BEGIN
  UPDATE public.usdt_config SET
    deposits_enabled = COALESCE((p_patch->>'deposits_enabled')::boolean, deposits_enabled),
    withdrawals_enabled = COALESCE((p_patch->>'withdrawals_enabled')::boolean, withdrawals_enabled),
    convert_enabled = COALESCE((p_patch->>'convert_enabled')::boolean, convert_enabled),
    min_deposit_micro = COALESCE((p_patch->>'min_deposit_micro')::bigint, min_deposit_micro),
    min_withdraw_micro = COALESCE((p_patch->>'min_withdraw_micro')::bigint, min_withdraw_micro),
    max_withdraw_micro = CASE WHEN p_patch ? 'max_withdraw_micro'
      THEN (p_patch->>'max_withdraw_micro')::bigint ELSE max_withdraw_micro END,
    convert_spread_bps = COALESCE((p_patch->>'convert_spread_bps')::integer, convert_spread_bps),
    daily_withdraw_limit_micro = COALESCE(
      (p_patch->>'daily_withdraw_limit_micro')::bigint, daily_withdraw_limit_micro),
    daily_withdraw_count_limit = COALESCE(
      (p_patch->>'daily_withdraw_count_limit')::integer, daily_withdraw_count_limit),
    updated_at = now()
  WHERE id = 1 RETURNING * INTO v_row;
  IF v_row.max_withdraw_micro IS NOT NULL
     AND v_row.max_withdraw_micro < v_row.min_withdraw_micro THEN
    RAISE EXCEPTION 'maximum withdrawal cannot be below the minimum withdrawal';
  END IF;
  IF v_row.daily_withdraw_limit_micro < v_row.min_withdraw_micro THEN
    RAISE EXCEPTION 'daily withdrawal limit cannot be below the minimum withdrawal';
  END IF;
  RETURN to_jsonb(v_row);
END $$;

-- ── 8. ACL re-assert (service_role only) ─────────────────────────
REVOKE EXECUTE ON FUNCTION public.usdt_reserve_withdrawal(uuid, text, text, bigint, text)
  FROM anon, authenticated, PUBLIC;
GRANT EXECUTE ON FUNCTION public.usdt_reserve_withdrawal(uuid, text, text, bigint, text)
  TO service_role;
REVOKE EXECUTE ON FUNCTION public.usdt_admin_withdrawal(uuid, uuid, text, text, text)
  FROM anon, authenticated, PUBLIC;
GRANT EXECUTE ON FUNCTION public.usdt_admin_withdrawal(uuid, uuid, text, text, text)
  TO service_role;
REVOKE EXECUTE ON FUNCTION public.usdt_record_deposit(uuid, text, text, text, integer, text, numeric, bigint, integer, integer, bigint, text, text)
  FROM anon, authenticated, PUBLIC;
GRANT EXECUTE ON FUNCTION public.usdt_record_deposit(uuid, text, text, text, integer, text, numeric, bigint, integer, integer, bigint, text, text)
  TO service_role;
REVOKE EXECUTE ON FUNCTION public.usdt_update_config(jsonb)
  FROM anon, authenticated, PUBLIC;
GRANT EXECUTE ON FUNCTION public.usdt_update_config(jsonb) TO service_role;
