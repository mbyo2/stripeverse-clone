-- 20261284 — Custodial USDT/USD balance (CEO decision 2026-12-15,
-- workstream K; supersedes the Oct-2026 "stablecoins ditched" rule for
-- the custodial dollar balance — see docs/CUSTODIAL-USDT.md).
--
-- MODEL (Binance-style, honest-pool edition):
--   * One custodial USDT balance per user, integer micro-USDT (6dp).
--     Deposits land on per-user watch-only addresses derived from
--     XPUB secrets (EVM family shares one address across
--     Ethereum/Base/Polygon/Arbitrum/BSC; Tron has its own). No seed
--     or private key exists in the DB, repo, or client.
--   * Every balance movement is a double-entry journal in
--     usdt_ledger_entries whose lines sum to zero (user_available /
--     user_reserved against platform_contra / platform_revenue),
--     with a unique idempotency key per journal. usdt_accounts is the
--     materialised balance; the ledger is the audit truth and must
--     always reconcile: SUM(user lines) = balance_micro.
--   * Withdrawals are reserve-first and QUEUED: balance moves
--     available -> reserved at request time; an admin approves; the
--     hot-wallet signer (CEO-only secret, separate step) broadcasts;
--     settlement journal posts on confirmation. If the observed pool
--     on that chain cannot cover the withdrawal it queues as
--     'queued_pool' — honestly labelled, cancellable for a full
--     reserve refund — exactly like the unfunded BTC send gate.
--   * Convert (BTC/ZMW/USD/USDT) is one atomic RPC. Converting INTO
--     USDT creates a liability, so it is refused unless observed
--     pool backing covers total liabilities after the trade.
--     Converting into BTC is refused unless btc_treasury float
--     covers it. No pool, no convert — never a fake balance.
--   * Everything ships DISABLED (usdt_config flags false). Enabling
--     is a CEO step after xpub secrets + hot-wallet funding +
--     float (docs/CUSTODIAL-USDT.md enablement sequence).
--
-- SECURITY: RLS own-row SELECT only for authenticated; no client
-- INSERT/UPDATE/DELETE anywhere; anon gets nothing; every money RPC
-- is service_role-only EXECUTE (verified pattern, BACKEND-AUDIT §5).

-- ── 1. Config + pools ────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.usdt_config (
  id integer PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  deposits_enabled boolean NOT NULL DEFAULT false,
  withdrawals_enabled boolean NOT NULL DEFAULT false,
  convert_enabled boolean NOT NULL DEFAULT false,
  min_deposit_micro bigint NOT NULL DEFAULT 1000000 CHECK (min_deposit_micro > 0),
  min_withdraw_micro bigint NOT NULL DEFAULT 10000000 CHECK (min_withdraw_micro > 0),
  max_withdraw_micro bigint CHECK (max_withdraw_micro IS NULL OR max_withdraw_micro > 0),
  convert_spread_bps integer NOT NULL DEFAULT 0
    CHECK (convert_spread_bps >= 0 AND convert_spread_bps < 10000),
  updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO public.usdt_config (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS public.usdt_pools (
  chain text PRIMARY KEY CHECK (chain IN
    ('ethereum','base','polygon','arbitrum','bsc','tron')),
  family text NOT NULL CHECK (family IN ('evm','tron')),
  hot_wallet_address text,
  observed_balance_micro bigint NOT NULL DEFAULT 0
    CHECK (observed_balance_micro >= 0),
  observed_at timestamptz,
  observation_source text,
  withdraw_fee_micro bigint NOT NULL DEFAULT 0 CHECK (withdraw_fee_micro >= 0),
  updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO public.usdt_pools (chain, family) VALUES
  ('tron','tron'), ('ethereum','evm'), ('base','evm'),
  ('polygon','evm'), ('arbitrum','evm'), ('bsc','evm')
ON CONFLICT (chain) DO NOTHING;

-- ── 2. Accounts + double-entry ledger ────────────────────────────
CREATE TABLE IF NOT EXISTS public.usdt_accounts (
  user_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  balance_micro bigint NOT NULL DEFAULT 0 CHECK (balance_micro >= 0),
  reserved_micro bigint NOT NULL DEFAULT 0
    CHECK (reserved_micro >= 0 AND reserved_micro <= balance_micro),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.usdt_ledger_entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  journal_id uuid NOT NULL,
  line_no integer NOT NULL,
  user_id uuid REFERENCES auth.users(id) ON DELETE CASCADE,
  account_kind text NOT NULL CHECK (account_kind IN
    ('user_available','user_reserved','platform_contra','platform_revenue')),
  amount_micro bigint NOT NULL CHECK (amount_micro <> 0),
  balance_after_micro bigint,
  entry_type text NOT NULL,
  reference_type text,
  reference_id text,
  idempotency_key text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (journal_id, line_no),
  UNIQUE (idempotency_key, line_no),
  CHECK ((account_kind LIKE 'user_%') = (user_id IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS idx_usdt_ledger_user_created
  ON public.usdt_ledger_entries (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_usdt_ledger_journal
  ON public.usdt_ledger_entries (journal_id);

-- ── 3. Deposit addresses / deposits ──────────────────────────────
CREATE SEQUENCE IF NOT EXISTS public.usdt_evm_derivation_seq MINVALUE 0 START WITH 0;
CREATE SEQUENCE IF NOT EXISTS public.usdt_tron_derivation_seq MINVALUE 0 START WITH 0;

CREATE TABLE IF NOT EXISTS public.usdt_deposit_addresses (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  chain text NOT NULL CHECK (chain IN
    ('ethereum','base','polygon','arbitrum','bsc','tron')),
  family text NOT NULL CHECK (family IN ('evm','tron')),
  address text NOT NULL,
  derivation_index integer NOT NULL CHECK (derivation_index >= 0),
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, chain),
  UNIQUE (chain, address),
  UNIQUE (chain, derivation_index)
);
CREATE INDEX IF NOT EXISTS idx_usdt_deposit_addresses_address
  ON public.usdt_deposit_addresses (lower(address));

CREATE TABLE IF NOT EXISTS public.usdt_deposits (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  chain text NOT NULL CHECK (chain IN
    ('ethereum','base','polygon','arbitrum','bsc','tron')),
  address text NOT NULL,
  tx_hash text NOT NULL,
  log_index integer NOT NULL DEFAULT 0,
  from_address text,
  amount_base_units numeric NOT NULL CHECK (amount_base_units > 0),
  amount_micro bigint NOT NULL CHECK (amount_micro >= 0),
  confirmations integer NOT NULL DEFAULT 0,
  required_confirmations integer NOT NULL,
  block_number bigint,
  status text NOT NULL DEFAULT 'detected' CHECK (status IN
    ('detected','credited','below_minimum','ignored')),
  credited_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (chain, tx_hash, log_index)
);
CREATE INDEX IF NOT EXISTS idx_usdt_deposits_user_created
  ON public.usdt_deposits (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_usdt_deposits_status
  ON public.usdt_deposits (status, chain);

-- ── 4. Withdrawals (queued, reserve-first) ───────────────────────
CREATE TABLE IF NOT EXISTS public.usdt_withdrawals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  chain text NOT NULL CHECK (chain IN
    ('ethereum','base','polygon','arbitrum','bsc','tron')),
  to_address text NOT NULL,
  amount_micro bigint NOT NULL CHECK (amount_micro > 0),
  fee_micro bigint NOT NULL DEFAULT 0 CHECK (fee_micro >= 0),
  status text NOT NULL DEFAULT 'queued' CHECK (status IN
    ('queued','queued_pool','approved','broadcast','confirmed',
     'rejected','cancelled','failed')),
  pool_covered boolean NOT NULL DEFAULT false,
  idempotency_key text NOT NULL,
  tx_hash text,
  admin_id uuid,
  admin_note text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  decided_at timestamptz,
  broadcast_at timestamptz,
  confirmed_at timestamptz,
  UNIQUE (user_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS idx_usdt_withdrawals_user_created
  ON public.usdt_withdrawals (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_usdt_withdrawals_status_chain
  ON public.usdt_withdrawals (status, chain);

-- ── 5. Convert transactions ──────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.usdt_convert_transactions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  from_asset text NOT NULL CHECK (from_asset IN ('BTC','USDT','USD','ZMW')),
  to_asset text NOT NULL CHECK (to_asset IN ('BTC','USDT','USD','ZMW')),
  from_minor bigint NOT NULL CHECK (from_minor > 0),
  to_minor bigint NOT NULL CHECK (to_minor > 0),
  rate numeric NOT NULL CHECK (rate > 0),
  rate_source text NOT NULL,
  rate_as_of timestamptz NOT NULL,
  spread_bps integer NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'completed' CHECK (status = 'completed'),
  idempotency_key text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, idempotency_key),
  CHECK (from_asset <> to_asset)
);
CREATE INDEX IF NOT EXISTS idx_usdt_convert_user_created
  ON public.usdt_convert_transactions (user_id, created_at DESC);

-- Watcher scan cursor per chain (service-role only, no client read).
CREATE TABLE IF NOT EXISTS public.usdt_watcher_state (
  chain text PRIMARY KEY,
  last_scanned_block bigint NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.usdt_watcher_state ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.usdt_watcher_state FROM anon, authenticated, PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.usdt_watcher_state
  TO service_role;

-- ── 6. RLS + grants (own-row read; service_role writes; no anon) ──
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'usdt_config','usdt_pools','usdt_accounts','usdt_ledger_entries',
    'usdt_deposit_addresses','usdt_deposits','usdt_withdrawals',
    'usdt_convert_transactions']
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM anon, authenticated, PUBLIC', t);
    EXECUTE format('GRANT SELECT ON TABLE public.%I TO authenticated', t);
    EXECUTE format(
      'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.%I TO service_role', t);
  END LOOP;
END $$;
REVOKE ALL ON SEQUENCE public.usdt_evm_derivation_seq FROM anon, authenticated, PUBLIC;
REVOKE ALL ON SEQUENCE public.usdt_tron_derivation_seq FROM anon, authenticated, PUBLIC;
GRANT USAGE, SELECT ON SEQUENCE public.usdt_evm_derivation_seq TO service_role;
GRANT USAGE, SELECT ON SEQUENCE public.usdt_tron_derivation_seq TO service_role;

-- Config/pools are reference data for signed-in users (limits, fees,
-- enabled flags). No secrets live in these tables.
DROP POLICY IF EXISTS "Authenticated read usdt config" ON public.usdt_config;
CREATE POLICY "Authenticated read usdt config" ON public.usdt_config
  FOR SELECT TO authenticated USING (true);
DROP POLICY IF EXISTS "Authenticated read usdt pools" ON public.usdt_pools;
CREATE POLICY "Authenticated read usdt pools" ON public.usdt_pools
  FOR SELECT TO authenticated USING (true);

DROP POLICY IF EXISTS "Users view own usdt account" ON public.usdt_accounts;
CREATE POLICY "Users view own usdt account" ON public.usdt_accounts
  FOR SELECT TO authenticated USING (
    (SELECT auth.uid()) = user_id
    OR public.has_role((SELECT auth.uid()), 'admin'::app_role)
    OR public.has_role((SELECT auth.uid()), 'super_admin'::app_role));
DROP POLICY IF EXISTS "Users view own usdt ledger" ON public.usdt_ledger_entries;
CREATE POLICY "Users view own usdt ledger" ON public.usdt_ledger_entries
  FOR SELECT TO authenticated USING (
    (SELECT auth.uid()) = user_id
    OR public.has_role((SELECT auth.uid()), 'admin'::app_role)
    OR public.has_role((SELECT auth.uid()), 'super_admin'::app_role));
DROP POLICY IF EXISTS "Users view own usdt deposit addresses" ON public.usdt_deposit_addresses;
CREATE POLICY "Users view own usdt deposit addresses" ON public.usdt_deposit_addresses
  FOR SELECT TO authenticated USING (
    (SELECT auth.uid()) = user_id
    OR public.has_role((SELECT auth.uid()), 'admin'::app_role)
    OR public.has_role((SELECT auth.uid()), 'super_admin'::app_role));
DROP POLICY IF EXISTS "Users view own usdt deposits" ON public.usdt_deposits;
CREATE POLICY "Users view own usdt deposits" ON public.usdt_deposits
  FOR SELECT TO authenticated USING (
    (SELECT auth.uid()) = user_id
    OR public.has_role((SELECT auth.uid()), 'admin'::app_role)
    OR public.has_role((SELECT auth.uid()), 'super_admin'::app_role));
DROP POLICY IF EXISTS "Users view own usdt withdrawals" ON public.usdt_withdrawals;
CREATE POLICY "Users view own usdt withdrawals" ON public.usdt_withdrawals
  FOR SELECT TO authenticated USING (
    (SELECT auth.uid()) = user_id
    OR public.has_role((SELECT auth.uid()), 'admin'::app_role)
    OR public.has_role((SELECT auth.uid()), 'super_admin'::app_role));
DROP POLICY IF EXISTS "Users view own usdt converts" ON public.usdt_convert_transactions;
CREATE POLICY "Users view own usdt converts" ON public.usdt_convert_transactions
  FOR SELECT TO authenticated USING (
    (SELECT auth.uid()) = user_id
    OR public.has_role((SELECT auth.uid()), 'admin'::app_role)
    OR public.has_role((SELECT auth.uid()), 'super_admin'::app_role));

-- ── 7. Internal helpers (not RPC-callable) ───────────────────────
CREATE OR REPLACE FUNCTION public._usdt_ensure_account(p_user_id uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  INSERT INTO public.usdt_accounts (user_id) VALUES (p_user_id)
  ON CONFLICT (user_id) DO NOTHING;
END $$;

-- Post a balanced journal. p_lines: [{account_kind, user_id,
-- amount_micro, balance_after_micro}]. Raises unless lines sum to 0.
CREATE OR REPLACE FUNCTION public._usdt_post_journal(
  p_entry_type text, p_reference_type text, p_reference_id text,
  p_idempotency_key text, p_lines jsonb)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_journal uuid := gen_random_uuid();
  v_sum bigint;
  v_line jsonb;
  v_no integer := 0;
BEGIN
  SELECT COALESCE(SUM((l->>'amount_micro')::bigint), 0) INTO v_sum
  FROM jsonb_array_elements(p_lines) AS l;
  IF v_sum <> 0 THEN
    RAISE EXCEPTION 'usdt journal does not balance (sum %)', v_sum;
  END IF;
  IF jsonb_array_length(p_lines) < 2 THEN
    RAISE EXCEPTION 'usdt journal needs at least two lines';
  END IF;
  FOR v_line IN SELECT * FROM jsonb_array_elements(p_lines) LOOP
    v_no := v_no + 1;
    INSERT INTO public.usdt_ledger_entries (
      journal_id, line_no, user_id, account_kind, amount_micro,
      balance_after_micro, entry_type, reference_type, reference_id,
      idempotency_key)
    VALUES (
      v_journal, v_no,
      NULLIF(v_line->>'user_id', '')::uuid,
      v_line->>'account_kind',
      (v_line->>'amount_micro')::bigint,
      NULLIF(v_line->>'balance_after_micro', '')::bigint,
      p_entry_type, p_reference_type, p_reference_id, p_idempotency_key);
  END LOOP;
  RETURN v_journal;
END $$;

REVOKE EXECUTE ON FUNCTION public._usdt_ensure_account(uuid)
  FROM anon, authenticated, PUBLIC;
REVOKE EXECUTE ON FUNCTION public._usdt_post_journal(text, text, text, text, jsonb)
  FROM anon, authenticated, PUBLIC;

-- ── 8. Address assignment ────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.usdt_next_derivation_index(p_family text)
RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF p_family = 'evm' THEN
    RETURN nextval('public.usdt_evm_derivation_seq');
  ELSIF p_family = 'tron' THEN
    RETURN nextval('public.usdt_tron_derivation_seq');
  END IF;
  RAISE EXCEPTION 'unknown usdt family %', p_family;
END $$;

-- Insert the address rows for a family (EVM: one address, five chain
-- rows; Tron: one row). Idempotent: returns the existing assignment
-- and refuses if a different address was already assigned.
CREATE OR REPLACE FUNCTION public.usdt_assign_deposit_address(
  p_user_id uuid, p_family text, p_address text, p_derivation_index integer)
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
      (user_id, chain, family, address, derivation_index)
    VALUES (p_user_id, v_chain, p_family, p_address, p_derivation_index);
  END LOOP;
  RETURN (SELECT jsonb_agg(jsonb_build_object(
    'chain', a.chain, 'address', a.address,
    'derivation_index', a.derivation_index) ORDER BY a.chain)
    FROM public.usdt_deposit_addresses a
    WHERE a.user_id = p_user_id AND a.family = p_family);
END $$;

-- ── 9. Deposits: record (watcher) + credit (exactly once) ───────
CREATE OR REPLACE FUNCTION public.usdt_record_deposit(
  p_user_id uuid, p_chain text, p_address text, p_tx_hash text,
  p_log_index integer, p_from_address text, p_amount_base_units numeric,
  p_amount_micro bigint, p_confirmations integer,
  p_required_confirmations integer, p_block_number bigint)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_row public.usdt_deposits%ROWTYPE;
BEGIN
  INSERT INTO public.usdt_deposits (
    user_id, chain, address, tx_hash, log_index, from_address,
    amount_base_units, amount_micro, confirmations,
    required_confirmations, block_number)
  VALUES (p_user_id, p_chain, p_address, p_tx_hash, COALESCE(p_log_index, 0),
    p_from_address, p_amount_base_units, p_amount_micro,
    GREATEST(COALESCE(p_confirmations, 0), 0), p_required_confirmations,
    p_block_number)
  ON CONFLICT (chain, tx_hash, log_index) DO UPDATE SET
    confirmations = GREATEST(public.usdt_deposits.confirmations,
                             EXCLUDED.confirmations),
    block_number = COALESCE(EXCLUDED.block_number,
                            public.usdt_deposits.block_number),
    updated_at = now()
  RETURNING * INTO v_row;
  RETURN jsonb_build_object('id', v_row.id, 'status', v_row.status,
    'confirmations', v_row.confirmations,
    'required_confirmations', v_row.required_confirmations,
    'amount_micro', v_row.amount_micro);
END $$;

CREATE OR REPLACE FUNCTION public.usdt_credit_deposit(p_deposit_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_dep public.usdt_deposits%ROWTYPE;
  v_min bigint;
  v_balance bigint;
BEGIN
  SELECT * INTO v_dep FROM public.usdt_deposits d
  WHERE d.id = p_deposit_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'usdt deposit not found'; END IF;
  IF v_dep.status = 'credited' THEN
    RETURN jsonb_build_object('id', v_dep.id, 'status', 'credited',
      'already_credited', true, 'amount_micro', v_dep.amount_micro);
  END IF;
  IF v_dep.status IN ('below_minimum', 'ignored') THEN
    RETURN jsonb_build_object('id', v_dep.id, 'status', v_dep.status,
      'already_credited', false, 'amount_micro', v_dep.amount_micro);
  END IF;
  IF v_dep.confirmations < v_dep.required_confirmations THEN
    RETURN jsonb_build_object('id', v_dep.id, 'status', 'detected',
      'already_credited', false, 'amount_micro', v_dep.amount_micro,
      'confirmations', v_dep.confirmations,
      'required_confirmations', v_dep.required_confirmations);
  END IF;
  SELECT c.min_deposit_micro INTO v_min FROM public.usdt_config c WHERE c.id = 1;
  IF v_dep.amount_micro < v_min THEN
    UPDATE public.usdt_deposits SET status = 'below_minimum', updated_at = now()
    WHERE id = v_dep.id;
    RETURN jsonb_build_object('id', v_dep.id, 'status', 'below_minimum',
      'already_credited', false, 'amount_micro', v_dep.amount_micro);
  END IF;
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
  UPDATE public.usdt_deposits
  SET status = 'credited', credited_at = now(), updated_at = now()
  WHERE id = v_dep.id;
  RETURN jsonb_build_object('id', v_dep.id, 'status', 'credited',
    'already_credited', false, 'amount_micro', v_dep.amount_micro,
    'balance_micro', v_balance);
END $$;

-- ── 10. Withdrawals: reserve / cancel / admin transitions ────────
-- Pool coverage for a chain: observed pool minus withdrawals already
-- approved/broadcast (committed to leave the pool).
CREATE OR REPLACE FUNCTION public._usdt_pool_available(p_chain text)
RETURNS bigint LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT GREATEST(
    COALESCE((SELECT p.observed_balance_micro FROM public.usdt_pools p
              WHERE p.chain = p_chain), 0)
    - COALESCE((SELECT SUM(w.amount_micro + w.fee_micro)
                FROM public.usdt_withdrawals w
                WHERE w.chain = p_chain
                  AND w.status IN ('approved', 'broadcast')), 0),
    0)
$$;
REVOKE EXECUTE ON FUNCTION public._usdt_pool_available(text)
  FROM anon, authenticated, PUBLIC;

CREATE OR REPLACE FUNCTION public.usdt_reserve_withdrawal(
  p_user_id uuid, p_chain text, p_to_address text,
  p_amount_micro bigint, p_idempotency_key text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_cfg public.usdt_config%ROWTYPE;
  v_fee bigint;
  v_acct public.usdt_accounts%ROWTYPE;
  v_existing public.usdt_withdrawals%ROWTYPE;
  v_covered boolean;
  v_row public.usdt_withdrawals%ROWTYPE;
BEGIN
  SELECT * INTO v_existing FROM public.usdt_withdrawals w
  WHERE w.user_id = p_user_id AND w.idempotency_key = p_idempotency_key;
  IF FOUND THEN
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
  SELECT p.withdraw_fee_micro INTO v_fee FROM public.usdt_pools p
  WHERE p.chain = p_chain;
  IF NOT FOUND THEN RAISE EXCEPTION 'unknown usdt chain %', p_chain; END IF;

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
  VALUES (p_user_id, p_chain, p_to_address, p_amount_micro, v_fee,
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

-- Shared refund of a reserved withdrawal (cancel/reject/fail).
CREATE OR REPLACE FUNCTION public._usdt_refund_withdrawal(
  p_withdrawal public.usdt_withdrawals, p_new_status text, p_entry_type text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_total bigint := p_withdrawal.amount_micro + p_withdrawal.fee_micro;
BEGIN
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
  UPDATE public.usdt_withdrawals
  SET status = p_new_status, updated_at = now(), decided_at = now()
  WHERE id = p_withdrawal.id;
END $$;
REVOKE EXECUTE ON FUNCTION public._usdt_refund_withdrawal(
  public.usdt_withdrawals, text, text) FROM anon, authenticated, PUBLIC;

CREATE OR REPLACE FUNCTION public.usdt_cancel_withdrawal(
  p_user_id uuid, p_withdrawal_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_row public.usdt_withdrawals%ROWTYPE;
BEGIN
  SELECT * INTO v_row FROM public.usdt_withdrawals w
  WHERE w.id = p_withdrawal_id AND w.user_id = p_user_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'usdt withdrawal not found'; END IF;
  IF v_row.status NOT IN ('queued', 'queued_pool') THEN
    RAISE EXCEPTION 'usdt withdrawal can no longer be cancelled (status %)',
      v_row.status;
  END IF;
  PERFORM public._usdt_refund_withdrawal(v_row, 'cancelled', 'withdrawal_cancel_refund');
  RETURN jsonb_build_object('id', v_row.id, 'status', 'cancelled');
END $$;

-- Admin transitions: approve | reject | broadcast | confirm | fail.
-- approve re-checks pool coverage at decision time; an uncovered
-- withdrawal stays queued_pool (returned, not raised) so the queue
-- state is always honest.
CREATE OR REPLACE FUNCTION public.usdt_admin_withdrawal(
  p_admin_id uuid, p_withdrawal_id uuid, p_action text,
  p_tx_hash text DEFAULT NULL, p_note text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_row public.usdt_withdrawals%ROWTYPE;
  v_total bigint;
  v_balance bigint;
BEGIN
  SELECT * INTO v_row FROM public.usdt_withdrawals w
  WHERE w.id = p_withdrawal_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'usdt withdrawal not found'; END IF;
  v_total := v_row.amount_micro + v_row.fee_micro;

  IF p_action = 'approve' THEN
    IF v_row.status NOT IN ('queued', 'queued_pool') THEN
      RAISE EXCEPTION 'cannot approve withdrawal in status %', v_row.status;
    END IF;
    IF public._usdt_pool_available(v_row.chain) < v_total THEN
      UPDATE public.usdt_withdrawals
      SET status = 'queued_pool', pool_covered = false, updated_at = now()
      WHERE id = v_row.id;
      RETURN jsonb_build_object('id', v_row.id, 'status', 'queued_pool',
        'pool_covered', false,
        'message', 'Pool on this chain does not cover the withdrawal yet.');
    END IF;
    UPDATE public.usdt_withdrawals
    SET status = 'approved', pool_covered = true, admin_id = p_admin_id,
        admin_note = p_note, decided_at = now(), updated_at = now()
    WHERE id = v_row.id;
    RETURN jsonb_build_object('id', v_row.id, 'status', 'approved',
      'pool_covered', true);
  ELSIF p_action = 'reject' THEN
    IF v_row.status NOT IN ('queued', 'queued_pool') THEN
      RAISE EXCEPTION 'cannot reject withdrawal in status %', v_row.status;
    END IF;
    UPDATE public.usdt_withdrawals
    SET admin_id = p_admin_id, admin_note = p_note WHERE id = v_row.id;
    PERFORM public._usdt_refund_withdrawal(v_row, 'rejected', 'withdrawal_reject_refund');
    RETURN jsonb_build_object('id', v_row.id, 'status', 'rejected');
  ELSIF p_action = 'broadcast' THEN
    IF v_row.status <> 'approved' THEN
      RAISE EXCEPTION 'cannot broadcast withdrawal in status %', v_row.status;
    END IF;
    IF p_tx_hash IS NULL OR length(trim(p_tx_hash)) < 10 THEN
      RAISE EXCEPTION 'tx_hash required to mark broadcast';
    END IF;
    UPDATE public.usdt_withdrawals
    SET status = 'broadcast', tx_hash = trim(p_tx_hash),
        admin_id = p_admin_id, broadcast_at = now(), updated_at = now()
    WHERE id = v_row.id;
    RETURN jsonb_build_object('id', v_row.id, 'status', 'broadcast',
      'tx_hash', trim(p_tx_hash));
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
    -- The pool observation is stale by this amount until the watcher
    -- re-observes; decrement it now so coverage checks stay honest.
    UPDATE public.usdt_pools
    SET observed_balance_micro = GREATEST(observed_balance_micro - v_total, 0),
        updated_at = now()
    WHERE chain = v_row.chain;
    UPDATE public.usdt_withdrawals
    SET status = 'confirmed', admin_id = p_admin_id,
        confirmed_at = now(), updated_at = now()
    WHERE id = v_row.id;
    RETURN jsonb_build_object('id', v_row.id, 'status', 'confirmed',
      'balance_micro', v_balance);
  ELSIF p_action = 'fail' THEN
    IF v_row.status NOT IN ('approved', 'broadcast') THEN
      RAISE EXCEPTION 'cannot fail withdrawal in status %', v_row.status;
    END IF;
    UPDATE public.usdt_withdrawals
    SET admin_id = p_admin_id, admin_note = p_note WHERE id = v_row.id;
    PERFORM public._usdt_refund_withdrawal(v_row, 'failed', 'withdrawal_fail_refund');
    RETURN jsonb_build_object('id', v_row.id, 'status', 'failed');
  END IF;
  RAISE EXCEPTION 'unknown usdt withdrawal action %', p_action;
END $$;

-- ── 11. Convert: BTC / ZMW / USD / USDT, one atomic transaction ──
-- Minor units: BTC sats, USDT micro, USD/ZMW cents. The edge
-- function resolves live rates (BTC index, USDT/USD spot, stored
-- exchange_rates) and computes p_to_minor; this RPC re-validates
-- balances and pool backing and is the only writer.
-- Lock order: btc_treasury -> wallets -> crypto_wallets -> usdt.
CREATE OR REPLACE FUNCTION public.usdt_execute_convert(
  p_user_id uuid, p_from_asset text, p_to_asset text,
  p_from_minor bigint, p_to_minor bigint, p_rate numeric,
  p_rate_source text, p_rate_as_of timestamptz, p_spread_bps integer,
  p_idempotency_key text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_cfg public.usdt_config%ROWTYPE;
  v_existing public.usdt_convert_transactions%ROWTYPE;
  v_row public.usdt_convert_transactions%ROWTYPE;
  v_float bigint;
  v_sats bigint;
  v_avail bigint;
  v_fiat numeric;
  v_liabilities bigint;
  v_pool_total bigint;
  v_balance bigint;
BEGIN
  SELECT * INTO v_existing FROM public.usdt_convert_transactions c
  WHERE c.user_id = p_user_id AND c.idempotency_key = p_idempotency_key;
  IF FOUND THEN
    RETURN jsonb_build_object('id', v_existing.id, 'status', 'completed',
      'from_asset', v_existing.from_asset, 'to_asset', v_existing.to_asset,
      'from_minor', v_existing.from_minor, 'to_minor', v_existing.to_minor,
      'rate', v_existing.rate, 'idempotent_replay', true);
  END IF;
  SELECT * INTO v_cfg FROM public.usdt_config c WHERE c.id = 1;
  IF NOT v_cfg.convert_enabled THEN
    RAISE EXCEPTION 'usdt convert is not enabled yet';
  END IF;
  IF p_from_asset = p_to_asset THEN
    RAISE EXCEPTION 'convert assets must differ';
  END IF;
  IF p_from_minor <= 0 OR p_to_minor <= 0 OR p_rate <= 0 THEN
    RAISE EXCEPTION 'convert amounts and rate must be positive';
  END IF;

  -- Pool backing gate for creating USDT liabilities.
  IF p_to_asset = 'USDT' THEN
    SELECT COALESCE(SUM(a.balance_micro), 0) INTO v_liabilities
    FROM public.usdt_accounts a;
    SELECT COALESCE(SUM(p.observed_balance_micro), 0) INTO v_pool_total
    FROM public.usdt_pools p;
    IF v_liabilities + p_to_minor > v_pool_total THEN
      RAISE EXCEPTION 'usdt pool backing insufficient for this convert';
    END IF;
  END IF;

  -- Debit the source asset.
  IF p_from_asset = 'BTC' THEN
    SELECT t.float_sats INTO v_float FROM public.btc_treasury t
    WHERE t.id = 1 FOR UPDATE;
    SELECT c.available_sats INTO v_sats FROM public.crypto_wallets c
    WHERE c.user_id = p_user_id AND c.asset = 'BTC' FOR UPDATE;
    IF v_sats IS NULL OR v_sats < p_from_minor THEN
      RAISE EXCEPTION 'insufficient btc balance';
    END IF;
    UPDATE public.crypto_wallets
    SET balance_sats = balance_sats - p_from_minor,
        available_sats = available_sats - p_from_minor, updated_at = now()
    WHERE user_id = p_user_id AND asset = 'BTC';
    UPDATE public.btc_treasury
    SET float_sats = float_sats + p_from_minor WHERE id = 1;
  ELSIF p_from_asset = 'USDT' THEN
    PERFORM public._usdt_ensure_account(p_user_id);
    SELECT a.balance_micro - a.reserved_micro INTO v_avail
    FROM public.usdt_accounts a WHERE a.user_id = p_user_id FOR UPDATE;
    IF v_avail < p_from_minor THEN
      RAISE EXCEPTION 'insufficient usdt balance';
    END IF;
    UPDATE public.usdt_accounts
    SET balance_micro = balance_micro - p_from_minor, updated_at = now()
    WHERE user_id = p_user_id RETURNING balance_micro INTO v_balance;
    PERFORM public._usdt_post_journal(
      'convert_out', 'usdt_convert', p_idempotency_key,
      'usdt-convert-out:' || p_user_id::text || ':' || p_idempotency_key,
      jsonb_build_array(
        jsonb_build_object('account_kind', 'user_available',
          'user_id', p_user_id, 'amount_micro', -p_from_minor,
          'balance_after_micro', v_balance),
        jsonb_build_object('account_kind', 'platform_contra',
          'user_id', NULL, 'amount_micro', p_from_minor,
          'balance_after_micro', NULL)));
  ELSIF p_from_asset IN ('USD', 'ZMW') THEN
    v_fiat := p_from_minor::numeric / 100;
    SELECT w.balance INTO v_fiat FROM public.wallets w
    WHERE w.user_id = p_user_id AND w.currency = p_from_asset FOR UPDATE;
    IF v_fiat IS NULL OR v_fiat < p_from_minor::numeric / 100 THEN
      RAISE EXCEPTION 'insufficient % balance', lower(p_from_asset);
    END IF;
    UPDATE public.wallets
    SET balance = balance - p_from_minor::numeric / 100, updated_at = now()
    WHERE user_id = p_user_id AND currency = p_from_asset;
  ELSE
    RAISE EXCEPTION 'unknown convert asset %', p_from_asset;
  END IF;

  -- Credit the destination asset.
  IF p_to_asset = 'BTC' THEN
    SELECT t.float_sats INTO v_float FROM public.btc_treasury t
    WHERE t.id = 1 FOR UPDATE;
    IF v_float IS NULL OR v_float < p_to_minor THEN
      RAISE EXCEPTION 'btc treasury float insufficient for this convert';
    END IF;
    UPDATE public.btc_treasury
    SET float_sats = float_sats - p_to_minor WHERE id = 1;
    INSERT INTO public.crypto_wallets (user_id, asset, balance_sats, available_sats)
    VALUES (p_user_id, 'BTC', p_to_minor, p_to_minor)
    ON CONFLICT (user_id, asset) DO UPDATE SET
      balance_sats = public.crypto_wallets.balance_sats + EXCLUDED.balance_sats,
      available_sats = public.crypto_wallets.available_sats + EXCLUDED.available_sats,
      updated_at = now();
  ELSIF p_to_asset = 'USDT' THEN
    PERFORM public._usdt_ensure_account(p_user_id);
    UPDATE public.usdt_accounts
    SET balance_micro = balance_micro + p_to_minor, updated_at = now()
    WHERE user_id = p_user_id RETURNING balance_micro INTO v_balance;
    PERFORM public._usdt_post_journal(
      'convert_in', 'usdt_convert', p_idempotency_key,
      'usdt-convert-in:' || p_user_id::text || ':' || p_idempotency_key,
      jsonb_build_array(
        jsonb_build_object('account_kind', 'user_available',
          'user_id', p_user_id, 'amount_micro', p_to_minor,
          'balance_after_micro', v_balance),
        jsonb_build_object('account_kind', 'platform_contra',
          'user_id', NULL, 'amount_micro', -p_to_minor,
          'balance_after_micro', NULL)));
  ELSIF p_to_asset IN ('USD', 'ZMW') THEN
    INSERT INTO public.wallets (user_id, currency, balance)
    VALUES (p_user_id, p_to_asset, p_to_minor::numeric / 100)
    ON CONFLICT (user_id, currency) DO UPDATE SET
      balance = public.wallets.balance + EXCLUDED.balance, updated_at = now();
  ELSE
    RAISE EXCEPTION 'unknown convert asset %', p_to_asset;
  END IF;

  INSERT INTO public.usdt_convert_transactions (
    user_id, from_asset, to_asset, from_minor, to_minor, rate,
    rate_source, rate_as_of, spread_bps, idempotency_key)
  VALUES (p_user_id, p_from_asset, p_to_asset, p_from_minor, p_to_minor,
    p_rate, p_rate_source, p_rate_as_of, COALESCE(p_spread_bps, 0),
    p_idempotency_key)
  RETURNING * INTO v_row;
  RETURN jsonb_build_object('id', v_row.id, 'status', 'completed',
    'from_asset', v_row.from_asset, 'to_asset', v_row.to_asset,
    'from_minor', v_row.from_minor, 'to_minor', v_row.to_minor,
    'rate', v_row.rate, 'rate_as_of', v_row.rate_as_of,
    'idempotent_replay', false);
END $$;

-- ── 12. Admin pool overview / observation / config ───────────────
CREATE OR REPLACE FUNCTION public.usdt_pool_overview()
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT jsonb_build_object(
    'config', (SELECT to_jsonb(c) FROM public.usdt_config c WHERE c.id = 1),
    'pools', COALESCE((SELECT jsonb_agg(jsonb_build_object(
        'chain', p.chain, 'family', p.family,
        'hot_wallet_address', p.hot_wallet_address,
        'observed_balance_micro', p.observed_balance_micro,
        'observed_at', p.observed_at,
        'observation_source', p.observation_source,
        'withdraw_fee_micro', p.withdraw_fee_micro,
        'available_micro', public._usdt_pool_available(p.chain),
        'queued_count', (SELECT COUNT(*) FROM public.usdt_withdrawals w
          WHERE w.chain = p.chain AND w.status IN ('queued','queued_pool')),
        'queued_micro', COALESCE((SELECT SUM(w.amount_micro + w.fee_micro)
          FROM public.usdt_withdrawals w
          WHERE w.chain = p.chain AND w.status IN ('queued','queued_pool')), 0)
      ) ORDER BY p.chain) FROM public.usdt_pools p), '[]'::jsonb),
    'total_liabilities_micro',
      COALESCE((SELECT SUM(a.balance_micro) FROM public.usdt_accounts a), 0),
    'total_reserved_micro',
      COALESCE((SELECT SUM(a.reserved_micro) FROM public.usdt_accounts a), 0),
    'total_pool_micro',
      COALESCE((SELECT SUM(p.observed_balance_micro) FROM public.usdt_pools p), 0),
    'account_count', (SELECT COUNT(*) FROM public.usdt_accounts))
$$;

CREATE OR REPLACE FUNCTION public.usdt_set_pool_observation(
  p_chain text, p_hot_wallet_address text,
  p_observed_balance_micro bigint, p_source text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_row public.usdt_pools%ROWTYPE;
BEGIN
  UPDATE public.usdt_pools SET
    hot_wallet_address = COALESCE(p_hot_wallet_address, hot_wallet_address),
    observed_balance_micro = p_observed_balance_micro,
    observed_at = now(), observation_source = p_source, updated_at = now()
  WHERE chain = p_chain RETURNING * INTO v_row;
  IF NOT FOUND THEN RAISE EXCEPTION 'unknown usdt chain %', p_chain; END IF;
  RETURN to_jsonb(v_row);
END $$;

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
    updated_at = now()
  WHERE id = 1 RETURNING * INTO v_row;
  RETURN to_jsonb(v_row);
END $$;

CREATE OR REPLACE FUNCTION public.usdt_set_withdraw_fee(
  p_chain text, p_fee_micro bigint)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_row public.usdt_pools%ROWTYPE;
BEGIN
  IF p_fee_micro < 0 THEN RAISE EXCEPTION 'fee cannot be negative'; END IF;
  UPDATE public.usdt_pools
  SET withdraw_fee_micro = p_fee_micro, updated_at = now()
  WHERE chain = p_chain RETURNING * INTO v_row;
  IF NOT FOUND THEN RAISE EXCEPTION 'unknown usdt chain %', p_chain; END IF;
  RETURN to_jsonb(v_row);
END $$;

-- ── 13. Money RPCs: service_role-only EXECUTE ────────────────────
DO $$
DECLARE fn text;
BEGIN
  FOREACH fn IN ARRAY ARRAY[
    'public.usdt_next_derivation_index(text)',
    'public.usdt_assign_deposit_address(uuid, text, text, integer)',
    'public.usdt_record_deposit(uuid, text, text, text, integer, text, numeric, bigint, integer, integer, bigint)',
    'public.usdt_credit_deposit(uuid)',
    'public.usdt_reserve_withdrawal(uuid, text, text, bigint, text)',
    'public.usdt_cancel_withdrawal(uuid, uuid)',
    'public.usdt_admin_withdrawal(uuid, uuid, text, text, text)',
    'public.usdt_execute_convert(uuid, text, text, bigint, bigint, numeric, text, timestamptz, integer, text)',
    'public.usdt_pool_overview()',
    'public.usdt_set_pool_observation(text, text, bigint, text)',
    'public.usdt_update_config(jsonb)',
    'public.usdt_set_withdraw_fee(text, bigint)']
  LOOP
    EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM anon, authenticated, PUBLIC', fn);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', fn);
  END LOOP;
END $$;

-- ── 14. Watcher cron (every 5 minutes; service-role bridge) ──────
-- The function answers not_configured until xpub secrets exist, so
-- scheduling before enablement is harmless. Deploy the function in
-- the same integration window as this migration.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'usdt-watcher') THEN
    PERFORM cron.unschedule('usdt-watcher');
  END IF;
END $$;
SELECT cron.schedule(
  'usdt-watcher',
  '*/5 * * * *',
  $$
  SELECT net.http_post(
    url := 'https://hhxwwozpvgktuqutfkhc.supabase.co/functions/v1/usdt-watcher',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'Authorization', 'Bearer ' || (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'service_role_key')
    ),
    body := '{"action":"scan"}'::jsonb
  );
  $$
);
