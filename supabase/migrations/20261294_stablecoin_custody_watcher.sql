-- 20261294: stablecoin custody/watcher hardening (2026-12-20).
-- Stream A audit fixes on top of 20261284 (custodial USDT). This
-- migration does NOT enable anything: usdt_config flags are untouched
-- and stay false until CEO XPUBs + float + gas land (docs/CUSTODIAL-USDT.md).
--
-- 1. Deposits gain asset (USDT now, USDC EVM planned on the same
--    deposit addresses), block_hash (reorg evidence) and a 'reorged'
--    status. Unique key becomes (chain, asset, tx_hash, log_index)
--    with tx_hash normalised lowercase at write time.
-- 2. Deposit addresses record which xpub generation derived them
--    (fingerprint id), so rotation never orphans sweep signing.
-- 3. Pools split hot vs unswept observations + native gas balance;
--    pool coverage fails closed when the observation is stale.
-- 4. Sweep planning + gas-float accounting tables/RPCs. Signing is
--    offline/CEO only; these rows are the audit trail, never keys.
-- 5. Watcher alerts (credited-then-reorged etc.) — alert, never
--    auto-debit a credited user.

-- ── 1. Deposit asset / block hash / reorged status ───────────────
ALTER TABLE public.usdt_deposits
  ADD COLUMN IF NOT EXISTS asset text NOT NULL DEFAULT 'USDT'
    CHECK (asset IN ('USDT','USDC')),
  ADD COLUMN IF NOT EXISTS block_hash text;

DO $$
DECLARE v_con text;
BEGIN
  SELECT conname INTO v_con FROM pg_constraint
  WHERE conrelid = 'public.usdt_deposits'::regclass AND contype = 'u'
    AND pg_get_constraintdef(oid) LIKE '%tx_hash%log_index%'
    AND pg_get_constraintdef(oid) NOT LIKE '%asset%';
  IF v_con IS NOT NULL THEN
    EXECUTE format('ALTER TABLE public.usdt_deposits DROP CONSTRAINT %I', v_con);
  END IF;
END $$;
ALTER TABLE public.usdt_deposits
  DROP CONSTRAINT IF EXISTS usdt_deposits_chain_asset_tx_log_key;
ALTER TABLE public.usdt_deposits
  ADD CONSTRAINT usdt_deposits_chain_asset_tx_log_key
  UNIQUE (chain, asset, tx_hash, log_index);

-- Status check: widen to include 'reorged' (drop by lookup, name-safe).
DO $$
DECLARE v_con text;
BEGIN
  SELECT conname INTO v_con FROM pg_constraint
  WHERE conrelid = 'public.usdt_deposits'::regclass AND contype = 'c'
    AND pg_get_constraintdef(oid) LIKE '%below_minimum%';
  IF v_con IS NOT NULL THEN
    EXECUTE format('ALTER TABLE public.usdt_deposits DROP CONSTRAINT %I', v_con);
  END IF;
END $$;
ALTER TABLE public.usdt_deposits
  ADD CONSTRAINT usdt_deposits_status_check CHECK (status IN
    ('detected','credited','below_minimum','ignored','reorged'));

-- Normalise existing hashes so the new unique key cannot double-count
-- a tx seen in two cases (EVM 0x-lowercase; Tron bare lowercase hex).
UPDATE public.usdt_deposits
SET tx_hash = CASE WHEN chain = 'tron'
  THEN lower(regexp_replace(tx_hash, '^0x', ''))
  ELSE '0x' || lower(regexp_replace(tx_hash, '^0x', '')) END;

-- ── 2. Address xpub provenance ───────────────────────────────────
ALTER TABLE public.usdt_deposit_addresses
  ADD COLUMN IF NOT EXISTS xpub_fingerprint text;

-- ── 3. Pool split + gas observation ─────────────────────────────
ALTER TABLE public.usdt_pools
  ADD COLUMN IF NOT EXISTS cold_wallet_address text,
  ADD COLUMN IF NOT EXISTS hot_observed_micro bigint NOT NULL DEFAULT 0
    CHECK (hot_observed_micro >= 0),
  ADD COLUMN IF NOT EXISTS unswept_observed_micro bigint NOT NULL DEFAULT 0
    CHECK (unswept_observed_micro >= 0),
  ADD COLUMN IF NOT EXISTS gas_native_balance numeric
    CHECK (gas_native_balance IS NULL OR gas_native_balance >= 0),
  ADD COLUMN IF NOT EXISTS gas_observed_at timestamptz,
  ADD COLUMN IF NOT EXISTS sweep_threshold_micro bigint NOT NULL DEFAULT 50000000
    CHECK (sweep_threshold_micro > 0),
  ADD COLUMN IF NOT EXISTS hot_target_micro bigint NOT NULL DEFAULT 0
    CHECK (hot_target_micro >= 0);

-- Pool coverage: fresh observations only. A watcher/RPC outage must
-- fail closed (withdrawals queue as queued_pool), never spend
-- against a stale balance. 30 min = 6 missed 5-min watcher runs.
CREATE OR REPLACE FUNCTION public._usdt_pool_available(p_chain text)
RETURNS bigint LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT GREATEST(
    COALESCE((SELECT p.observed_balance_micro FROM public.usdt_pools p
              WHERE p.chain = p_chain
                AND p.observed_at IS NOT NULL
                AND p.observed_at > now() - interval '30 minutes'), 0)
    - COALESCE((SELECT SUM(w.amount_micro + w.fee_micro)
                FROM public.usdt_withdrawals w
                WHERE w.chain = p_chain
                  AND w.status IN ('approved', 'broadcast')), 0),
    0)
$$;
REVOKE EXECUTE ON FUNCTION public._usdt_pool_available(text)
  FROM anon, authenticated, PUBLIC;

-- ── 4. Sweep + gas-float + alert tables ──────────────────────────
CREATE TABLE IF NOT EXISTS public.stablecoin_gas_float (
  chain text PRIMARY KEY CHECK (chain IN
    ('ethereum','base','polygon','arbitrum','bsc','tron')),
  gas_asset text NOT NULL,
  observed_native numeric NOT NULL DEFAULT 0 CHECK (observed_native >= 0),
  reserved_native numeric NOT NULL DEFAULT 0 CHECK (reserved_native >= 0),
  low_water_native numeric NOT NULL DEFAULT 0 CHECK (low_water_native >= 0),
  observed_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO public.stablecoin_gas_float (chain, gas_asset) VALUES
  ('tron','TRX'), ('ethereum','ETH'), ('base','ETH'),
  ('polygon','POL'), ('arbitrum','ETH'), ('bsc','BNB')
ON CONFLICT (chain) DO NOTHING;

CREATE TABLE IF NOT EXISTS public.stablecoin_sweeps (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  chain text NOT NULL CHECK (chain IN
    ('ethereum','base','polygon','arbitrum','bsc','tron')),
  asset text NOT NULL DEFAULT 'USDT' CHECK (asset IN ('USDT','USDC')),
  from_address text NOT NULL,
  to_address text NOT NULL,
  amount_micro bigint NOT NULL CHECK (amount_micro > 0),
  gas_reserved_native numeric NOT NULL DEFAULT 0 CHECK (gas_reserved_native >= 0),
  gas_spent_native numeric CHECK (gas_spent_native IS NULL OR gas_spent_native >= 0),
  status text NOT NULL DEFAULT 'planned' CHECK (status IN
    ('planned','gas_funded','broadcast','confirmed','failed','cancelled')),
  tx_hash text,
  idempotency_key text NOT NULL UNIQUE,
  admin_id uuid,
  note text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  decided_at timestamptz
);
CREATE INDEX IF NOT EXISTS idx_stablecoin_sweeps_status_chain
  ON public.stablecoin_sweeps (status, chain);

CREATE TABLE IF NOT EXISTS public.usdt_watcher_alerts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind text NOT NULL,
  chain text,
  deposit_id uuid REFERENCES public.usdt_deposits(id) ON DELETE SET NULL,
  detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  resolved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_usdt_watcher_alerts_open
  ON public.usdt_watcher_alerts (created_at DESC) WHERE resolved_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_usdt_watcher_alerts_open_kind_deposit
  ON public.usdt_watcher_alerts (kind, deposit_id)
  WHERE resolved_at IS NULL AND deposit_id IS NOT NULL;

-- RLS + explicit grants (2026-10-30 Supabase rule): service_role only.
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

-- ── 5. Record deposit v2 (asset, block hash, mismatch guard) ─────
DROP FUNCTION IF EXISTS public.usdt_record_deposit(
  uuid, text, text, text, integer, text, numeric, bigint, integer, integer, bigint);
CREATE FUNCTION public.usdt_record_deposit(
  p_user_id uuid, p_chain text, p_address text, p_tx_hash text,
  p_log_index integer, p_from_address text, p_amount_base_units numeric,
  p_amount_micro bigint, p_confirmations integer,
  p_required_confirmations integer, p_block_number bigint,
  p_block_hash text DEFAULT NULL, p_asset text DEFAULT 'USDT')
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_row public.usdt_deposits%ROWTYPE;
  v_tx text := CASE WHEN p_chain = 'tron'
    THEN lower(regexp_replace(trim(p_tx_hash), '^0x', ''))
    ELSE '0x' || lower(regexp_replace(trim(p_tx_hash), '^0x', '')) END;
BEGIN
  INSERT INTO public.usdt_deposits (
    user_id, chain, asset, address, tx_hash, log_index, from_address,
    amount_base_units, amount_micro, confirmations,
    required_confirmations, block_number, block_hash)
  VALUES (p_user_id, p_chain, COALESCE(p_asset, 'USDT'), p_address, v_tx,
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
    -- A reorged row seen canonically again revives to detected; the
    -- credit RPC still gates on confirmations. Terminal credited /
    -- below_minimum rows never move backwards here.
    status = CASE WHEN public.usdt_deposits.status = 'reorged'
      THEN 'detected' ELSE public.usdt_deposits.status END,
    updated_at = now()
  RETURNING * INTO v_row;
  -- Replay/mismatch guard: the same (chain, asset, tx, log) must
  -- always describe the same transfer. A different owner/address/
  -- amount is a watcher bug or an attack — refuse loudly.
  IF v_row.user_id <> p_user_id
     OR lower(v_row.address) <> lower(p_address)
     OR v_row.amount_micro <> p_amount_micro THEN
    RAISE EXCEPTION 'usdt deposit record mismatch for tx %', v_tx;
  END IF;
  RETURN jsonb_build_object('id', v_row.id, 'status', v_row.status,
    'confirmations', v_row.confirmations,
    'required_confirmations', v_row.required_confirmations,
    'amount_micro', v_row.amount_micro);
END $$;

-- Reorg handling: uncredited -> reorged; credited -> alert only.
CREATE OR REPLACE FUNCTION public.usdt_mark_deposit_reorged(p_deposit_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_dep public.usdt_deposits%ROWTYPE;
BEGIN
  SELECT * INTO v_dep FROM public.usdt_deposits d
  WHERE d.id = p_deposit_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'usdt deposit not found'; END IF;
  IF v_dep.status = 'credited' THEN
    INSERT INTO public.usdt_watcher_alerts (kind, chain, deposit_id, detail)
    VALUES ('credited_deposit_reorged', v_dep.chain, v_dep.id,
      jsonb_build_object('tx_hash', v_dep.tx_hash,
        'amount_micro', v_dep.amount_micro, 'user_id', v_dep.user_id))
    ON CONFLICT DO NOTHING;
    RETURN jsonb_build_object('id', v_dep.id, 'status', 'credited',
      'alert', 'credited_deposit_reorged');
  END IF;
  IF v_dep.status IN ('detected', 'below_minimum') THEN
    UPDATE public.usdt_deposits
    SET status = 'reorged', confirmations = 0, updated_at = now()
    WHERE id = v_dep.id;
    RETURN jsonb_build_object('id', v_dep.id, 'status', 'reorged');
  END IF;
  RETURN jsonb_build_object('id', v_dep.id, 'status', v_dep.status);
END $$;

-- ── 6. Assign address v2 (xpub fingerprint provenance) ───────────
DROP FUNCTION IF EXISTS public.usdt_assign_deposit_address(uuid, text, text, integer);
CREATE FUNCTION public.usdt_assign_deposit_address(
  p_user_id uuid, p_family text, p_address text, p_derivation_index integer,
  p_xpub_fingerprint text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_existing text;
  v_chains text[];
  v_chain text;
BEGIN
  IF p_family = 'evm' THEN
    v_chains := ARRAY['ethereum','base','polygon','arbitrum','bsc'];
  ELSIF p_family = 'tron' THEN
    v_chains := ARRAY['tron'];
  ELSE
    RAISE EXCEPTION 'unknown usdt family %', p_family;
  END IF;
  SELECT a.address INTO v_existing FROM public.usdt_deposit_addresses a
  WHERE a.user_id = p_user_id AND a.family = p_family LIMIT 1;
  IF v_existing IS NOT NULL THEN
    IF lower(v_existing) <> lower(p_address) THEN
      RAISE EXCEPTION 'usdt address already assigned for this user and family';
    END IF;
    RETURN (SELECT jsonb_agg(jsonb_build_object(
      'chain', a.chain, 'address', a.address,
      'derivation_index', a.derivation_index) ORDER BY a.chain)
      FROM public.usdt_deposit_addresses a
      WHERE a.user_id = p_user_id AND a.family = p_family);
  END IF;
  FOREACH v_chain IN ARRAY v_chains LOOP
    INSERT INTO public.usdt_deposit_addresses
      (user_id, chain, family, address, derivation_index, xpub_fingerprint)
    VALUES (p_user_id, v_chain, p_family, p_address, p_derivation_index,
      p_xpub_fingerprint);
  END LOOP;
  RETURN (SELECT jsonb_agg(jsonb_build_object(
    'chain', a.chain, 'address', a.address,
    'derivation_index', a.derivation_index) ORDER BY a.chain)
    FROM public.usdt_deposit_addresses a
    WHERE a.user_id = p_user_id AND a.family = p_family);
END $$;

-- ── 7. Pool observation v2 (hot/unswept split + gas) ─────────────
CREATE OR REPLACE FUNCTION public.usdt_set_pool_observation_v2(
  p_chain text, p_hot_wallet_address text,
  p_hot_observed_micro bigint, p_unswept_observed_micro bigint,
  p_gas_native_balance numeric, p_source text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_row public.usdt_pools%ROWTYPE;
BEGIN
  UPDATE public.usdt_pools SET
    hot_wallet_address = COALESCE(p_hot_wallet_address, hot_wallet_address),
    hot_observed_micro = GREATEST(COALESCE(p_hot_observed_micro, 0), 0),
    unswept_observed_micro = GREATEST(COALESCE(p_unswept_observed_micro, 0), 0),
    observed_balance_micro =
      GREATEST(COALESCE(p_hot_observed_micro, 0), 0) +
      GREATEST(COALESCE(p_unswept_observed_micro, 0), 0),
    gas_native_balance = COALESCE(p_gas_native_balance, gas_native_balance),
    gas_observed_at = CASE WHEN p_gas_native_balance IS NULL
      THEN gas_observed_at ELSE now() END,
    observed_at = now(),
    observation_source = p_source,
    updated_at = now()
  WHERE chain = p_chain
  RETURNING * INTO v_row;
  IF NOT FOUND THEN RAISE EXCEPTION 'unknown usdt chain %', p_chain; END IF;
  IF p_gas_native_balance IS NOT NULL THEN
    UPDATE public.stablecoin_gas_float
    SET observed_native = p_gas_native_balance, observed_at = now(),
        updated_at = now()
    WHERE chain = p_chain;
  END IF;
  RETURN jsonb_build_object('chain', v_row.chain,
    'hot_observed_micro', v_row.hot_observed_micro,
    'unswept_observed_micro', v_row.unswept_observed_micro,
    'observed_balance_micro', v_row.observed_balance_micro,
    'gas_native_balance', v_row.gas_native_balance);
END $$;

-- ── 8. Sweep lifecycle + gas reservation accounting ──────────────
-- Plan: reserve estimated gas against the float (refuses when the
-- float cannot cover it — a sweep that cannot pay gas is not planned).
CREATE OR REPLACE FUNCTION public.stablecoin_plan_sweep(
  p_chain text, p_asset text, p_from_address text, p_to_address text,
  p_amount_micro bigint, p_gas_estimate_native numeric,
  p_idempotency_key text, p_admin_id uuid DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_existing public.stablecoin_sweeps%ROWTYPE;
  v_float public.stablecoin_gas_float%ROWTYPE;
  v_row public.stablecoin_sweeps%ROWTYPE;
BEGIN
  SELECT * INTO v_existing FROM public.stablecoin_sweeps s
  WHERE s.idempotency_key = p_idempotency_key;
  IF FOUND THEN
    RETURN jsonb_build_object('id', v_existing.id, 'status', v_existing.status,
      'idempotent_replay', true);
  END IF;
  SELECT * INTO v_float FROM public.stablecoin_gas_float g
  WHERE g.chain = p_chain FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'unknown stablecoin chain %', p_chain; END IF;
  IF v_float.observed_native - v_float.reserved_native
       < COALESCE(p_gas_estimate_native, 0) THEN
    RAISE EXCEPTION 'gas float on % cannot cover this sweep; top up gas first',
      p_chain;
  END IF;
  UPDATE public.stablecoin_gas_float
  SET reserved_native = reserved_native + COALESCE(p_gas_estimate_native, 0),
      updated_at = now()
  WHERE chain = p_chain;
  INSERT INTO public.stablecoin_sweeps (
    chain, asset, from_address, to_address, amount_micro,
    gas_reserved_native, idempotency_key, admin_id)
  VALUES (p_chain, COALESCE(p_asset, 'USDT'), p_from_address, p_to_address,
    p_amount_micro, COALESCE(p_gas_estimate_native, 0),
    p_idempotency_key, p_admin_id)
  RETURNING * INTO v_row;
  RETURN jsonb_build_object('id', v_row.id, 'status', v_row.status,
    'idempotent_replay', false);
END $$;

-- Transitions: gas_funded | broadcast | confirm | fail | cancel.
-- confirm settles actual gas and releases the unused reservation;
-- fail/cancel release the whole reservation. Idempotent by status.
CREATE OR REPLACE FUNCTION public.stablecoin_sweep_transition(
  p_sweep_id uuid, p_action text, p_tx_hash text DEFAULT NULL,
  p_gas_spent_native numeric DEFAULT NULL, p_admin_id uuid DEFAULT NULL,
  p_note text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_row public.stablecoin_sweeps%ROWTYPE;
BEGIN
  SELECT * INTO v_row FROM public.stablecoin_sweeps s
  WHERE s.id = p_sweep_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'stablecoin sweep not found'; END IF;
  IF p_action = 'gas_funded' AND v_row.status = 'planned' THEN
    UPDATE public.stablecoin_sweeps SET status = 'gas_funded',
      admin_id = COALESCE(p_admin_id, admin_id), note = p_note,
      updated_at = now() WHERE id = v_row.id;
  ELSIF p_action = 'broadcast' AND v_row.status IN ('planned','gas_funded') THEN
    IF p_tx_hash IS NULL OR length(trim(p_tx_hash)) < 10 THEN
      RAISE EXCEPTION 'tx_hash required to mark sweep broadcast';
    END IF;
    UPDATE public.stablecoin_sweeps SET status = 'broadcast',
      tx_hash = trim(p_tx_hash), admin_id = COALESCE(p_admin_id, admin_id),
      note = p_note, updated_at = now() WHERE id = v_row.id;
  ELSIF p_action = 'confirm' AND v_row.status = 'broadcast' THEN
    UPDATE public.stablecoin_gas_float
    SET reserved_native = GREATEST(reserved_native - v_row.gas_reserved_native, 0),
        observed_native = GREATEST(
          observed_native - COALESCE(p_gas_spent_native, v_row.gas_reserved_native), 0),
        updated_at = now()
    WHERE chain = v_row.chain;
    UPDATE public.stablecoin_sweeps SET status = 'confirmed',
      gas_spent_native = COALESCE(p_gas_spent_native, gas_reserved_native),
      admin_id = COALESCE(p_admin_id, admin_id), note = p_note,
      decided_at = now(), updated_at = now() WHERE id = v_row.id;
  ELSIF p_action IN ('fail','cancel')
        AND v_row.status IN ('planned','gas_funded','broadcast') THEN
    UPDATE public.stablecoin_gas_float
    SET reserved_native = GREATEST(reserved_native - v_row.gas_reserved_native, 0),
        updated_at = now()
    WHERE chain = v_row.chain;
    UPDATE public.stablecoin_sweeps
    SET status = CASE WHEN p_action = 'fail' THEN 'failed' ELSE 'cancelled' END,
      admin_id = COALESCE(p_admin_id, admin_id), note = p_note,
      decided_at = now(), updated_at = now() WHERE id = v_row.id;
  ELSE
    RAISE EXCEPTION 'cannot % sweep in status %', p_action, v_row.status;
  END IF;
  RETURN (SELECT jsonb_build_object('id', s.id, 'status', s.status,
      'tx_hash', s.tx_hash)
    FROM public.stablecoin_sweeps s WHERE s.id = v_row.id);
END $$;

-- ── 9. Function ACLs: service_role only ──────────────────────────
-- DROP+CREATE inherits anon/authenticated EXECUTE on Supabase; revoke
-- explicitly and grant only service_role. After applying, verify
-- proacl = {postgres, service_role} (REVOKE can no-op when the grantor
-- differs — check has_function_privilege, per AGENTS.md lesson).
DO $$
DECLARE fn text;
BEGIN
  FOREACH fn IN ARRAY ARRAY[
    'public.usdt_record_deposit(uuid, text, text, text, integer, text, numeric, bigint, integer, integer, bigint, text, text)',
    'public.usdt_mark_deposit_reorged(uuid)',
    'public.usdt_assign_deposit_address(uuid, text, text, integer, text)',
    'public.usdt_set_pool_observation_v2(text, text, bigint, bigint, numeric, text)',
    'public.stablecoin_plan_sweep(text, text, text, text, bigint, numeric, text, uuid)',
    'public.stablecoin_sweep_transition(uuid, text, text, numeric, uuid, text)']
  LOOP
    EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM anon, authenticated, PUBLIC', fn);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', fn);
  END LOOP;
END $$;

NOTIFY pgrst, 'reload schema';
