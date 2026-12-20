-- 20261295 — Stream B: atomic double-entry ledger / convert / P2P
-- escrow / POS+payment-link intents / proof-of-reserves for
-- BTC, USDT, USDC, USD, ZMW (2026-12-20).
--
-- AUDIT FINDINGS THIS FIXES (origin/main 5b3435d):
--   1. USDC did not exist anywhere. Added as a custodial stable
--      balance (stable_accounts, micro units) beside USDT
--      (usdt_accounts stays the USDT source of truth; its legacy
--      journal is still posted on every USDT leg so
--      SUM(usdt user lines) = balance_micro keeps reconciling).
--   2. Legacy usdt_execute_convert credited USD/ZMW wallets with NO
--      float gate — converting USDT/BTC into fiat minted wallet
--      liability against nothing. Here EVERY destination is gated:
--      USDT/USDC need fresh observed pool headroom >= gross;
--      BTC needs btc_treasury float; USD/ZMW need configured
--      float_accounts inventory. No pool/float, no convert.
--   3. Legacy pool gate read liabilities+pool with no lock: two
--      concurrent converts could both pass and over-issue. Every
--      money RPC here locks stable_config FIRST, serialising the
--      gate (lock order: config -> quote/hold/intent -> pools/float
--      -> user accounts; no other order is used).
--   4. Quotes were not persisted: no expiry, slippage was an
--      optional edge-side expected_rate, to_minor was edge-computed
--      and trusted. Here quotes are rows with TTL + max slippage,
--      gross/net/fee are recomputed in SQL from the stored rate,
--      and execution re-checks expiry + slippage.
--   5. Fee was an implicit spread with no revenue line. Here fee %
--      (bps) is explicit on the quote/hold/intent and posts a
--      platform_revenue journal line. Convert fee defaults 0 bps
--      (no invented margin; super_admin sets it). P2P fee reads the
--      existing p2p_fee_percent (0.5); POS/link fee reads the
--      existing split_platform_fee_percent (2.5).
--   6. P2P escrow and POS/payment links were BTC-only (USDT P2P
--      explicitly refused). Stable escrow holds + payment intents
--      are added as primitives for those surfaces; wiring them into
--      the P2P order lifecycle / POS checkout is integration work,
--      NOT claimed live here.
--   7. No PoR transparency model: pool overview was admin-only with
--      no staleness/shortfall verdict or history. Added append-only
--      pool observations + aggregate PoR snapshots (public-safe:
--      per-asset totals only, never user rows).
--
-- EVERYTHING SHIPS DISABLED. Enabling any flag requires super_admin
-- plus an explicit XPUB+float acknowledgement in the same call, and
-- the edge layer must still refuse without XPUB secrets (stream A).
-- No seed liquidity, no secrets, no private keys in this migration.
--
-- Minor units: BTC sats (8dp), USDT/USDC micro (6dp), USD/ZMW
-- cents/ngwee (2dp). Journals are PER ASSET and sum to zero; a
-- cross-asset convert posts two journals linked by conversion id.

-- ── 1. Config (singleton, disabled) ──────────────────────────────
CREATE TABLE IF NOT EXISTS public.stable_config (
  id integer PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  convert_enabled boolean NOT NULL DEFAULT false,
  p2p_stable_enabled boolean NOT NULL DEFAULT false,
  pos_stable_enabled boolean NOT NULL DEFAULT false,
  convert_fee_bps integer NOT NULL DEFAULT 0
    CHECK (convert_fee_bps >= 0 AND convert_fee_bps < 10000),
  quote_ttl_seconds integer NOT NULL DEFAULT 60
    CHECK (quote_ttl_seconds BETWEEN 5 AND 3600),
  max_slippage_bps integer NOT NULL DEFAULT 200
    CHECK (max_slippage_bps BETWEEN 0 AND 5000),
  pool_observation_max_age_seconds integer NOT NULL DEFAULT 900
    CHECK (pool_observation_max_age_seconds BETWEEN 60 AND 86400),
  enabled_ack_by uuid,
  enabled_ack_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO public.stable_config (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

-- ── 2. USDC accounts (USDT stays in usdt_accounts) ───────────────
CREATE TABLE IF NOT EXISTS public.stable_accounts (
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  asset text NOT NULL CHECK (asset = 'USDC'),
  balance_minor bigint NOT NULL DEFAULT 0 CHECK (balance_minor >= 0),
  reserved_minor bigint NOT NULL DEFAULT 0
    CHECK (reserved_minor >= 0 AND reserved_minor <= balance_minor),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, asset)
);

-- ── 3. Pools + append-only observations (PoR input) ──────────────
CREATE TABLE IF NOT EXISTS public.stable_asset_pools (
  asset text NOT NULL CHECK (asset IN ('BTC','USDT','USDC','USD','ZMW')),
  chain text NOT NULL,
  hot_wallet_address text,
  observed_minor bigint NOT NULL DEFAULT 0 CHECK (observed_minor >= 0),
  observed_at timestamptz,
  observation_source text,
  configured boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (asset, chain)
);
-- Seed zero / unconfigured. Never invent float.
INSERT INTO public.stable_asset_pools (asset, chain) VALUES
  ('USDC','ethereum'), ('USDC','base'), ('USDC','polygon'),
  ('USDC','arbitrum'), ('USDC','bsc')
ON CONFLICT (asset, chain) DO NOTHING;

CREATE TABLE IF NOT EXISTS public.stable_pool_observations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  asset text NOT NULL CHECK (asset IN ('BTC','USDT','USDC','USD','ZMW')),
  chain text NOT NULL,
  observed_minor bigint NOT NULL CHECK (observed_minor >= 0),
  source text NOT NULL CHECK (char_length(trim(source)) >= 3),
  hot_wallet_address text,
  actor_id uuid,
  observed_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS stable_pool_obs_idx
  ON public.stable_pool_observations (asset, chain, observed_at DESC);

-- ── 4. Double-entry ledger (per asset, sums to zero) ─────────────
CREATE TABLE IF NOT EXISTS public.stable_ledger_entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  journal_id uuid NOT NULL,
  line_no integer NOT NULL,
  asset text NOT NULL CHECK (asset IN ('BTC','USDT','USDC','USD','ZMW')),
  user_id uuid REFERENCES auth.users(id) ON DELETE CASCADE,
  account_kind text NOT NULL CHECK (account_kind IN
    ('user_available','user_reserved','escrow',
     'platform_pool','platform_revenue')),
  amount_minor bigint NOT NULL CHECK (amount_minor <> 0),
  entry_type text NOT NULL,
  reference_type text,
  reference_id text,
  idempotency_key text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (journal_id, line_no),
  UNIQUE (idempotency_key, line_no),
  CHECK ((account_kind LIKE 'user_%') = (user_id IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS stable_ledger_user_idx
  ON public.stable_ledger_entries (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS stable_ledger_journal_idx
  ON public.stable_ledger_entries (journal_id);
CREATE INDEX IF NOT EXISTS stable_ledger_revenue_idx
  ON public.stable_ledger_entries (asset, account_kind);

-- DB-level balance proof: at COMMIT every journal must sum to zero
-- for its single asset. _stable_post_journal also checks eagerly.
CREATE OR REPLACE FUNCTION public._stable_assert_journal_balanced()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_sum bigint; v_assets integer; v_lines integer;
BEGIN
  SELECT COALESCE(SUM(e.amount_minor),0), COUNT(DISTINCT e.asset), COUNT(*)
    INTO v_sum, v_assets, v_lines
  FROM public.stable_ledger_entries e WHERE e.journal_id = NEW.journal_id;
  IF v_lines < 2 OR v_assets <> 1 OR v_sum <> 0 THEN
    RAISE EXCEPTION 'stable journal does not balance (lines %, assets %, sum %)',
      v_lines, v_assets, v_sum;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_stable_journal_balanced ON public.stable_ledger_entries;
CREATE CONSTRAINT TRIGGER trg_stable_journal_balanced
  AFTER INSERT ON public.stable_ledger_entries
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION public._stable_assert_journal_balanced();

-- ── 5. Quotes + conversions ──────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.stable_quotes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  from_asset text NOT NULL CHECK (from_asset IN ('BTC','USDT','USDC','USD','ZMW')),
  to_asset text NOT NULL CHECK (to_asset IN ('BTC','USDT','USDC','USD','ZMW')),
  from_minor bigint NOT NULL CHECK (from_minor > 0),
  gross_to_minor bigint NOT NULL CHECK (gross_to_minor > 0),
  fee_to_minor bigint NOT NULL CHECK (fee_to_minor >= 0),
  net_to_minor bigint NOT NULL CHECK (net_to_minor > 0),
  rate numeric NOT NULL CHECK (rate > 0), -- major-to per major-from
  rate_source text NOT NULL,
  rate_as_of timestamptz NOT NULL,
  fee_bps integer NOT NULL CHECK (fee_bps >= 0 AND fee_bps < 10000),
  max_slippage_bps integer NOT NULL CHECK (max_slippage_bps BETWEEN 0 AND 5000),
  status text NOT NULL DEFAULT 'quoted'
    CHECK (status IN ('quoted','consumed','expired')),
  idempotency_key text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  UNIQUE (user_id, idempotency_key),
  CHECK (from_asset <> to_asset),
  CHECK (gross_to_minor = net_to_minor + fee_to_minor)
);
CREATE INDEX IF NOT EXISTS stable_quotes_user_idx
  ON public.stable_quotes (user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.stable_convert_transactions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  quote_id uuid NOT NULL UNIQUE REFERENCES public.stable_quotes(id),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  from_asset text NOT NULL,
  to_asset text NOT NULL,
  from_minor bigint NOT NULL CHECK (from_minor > 0),
  gross_to_minor bigint NOT NULL CHECK (gross_to_minor > 0),
  fee_to_minor bigint NOT NULL CHECK (fee_to_minor >= 0),
  net_to_minor bigint NOT NULL CHECK (net_to_minor > 0),
  rate numeric NOT NULL CHECK (rate > 0),
  fee_bps integer NOT NULL,
  idempotency_key text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, idempotency_key)
);

-- ── 6. P2P stable escrow holds ───────────────────────────────────
CREATE TABLE IF NOT EXISTS public.stable_escrow_holds (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seller_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  buyer_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  asset text NOT NULL CHECK (asset IN ('USDT','USDC')),
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  fee_bps integer NOT NULL CHECK (fee_bps >= 0 AND fee_bps < 10000),
  fee_minor bigint,
  status text NOT NULL DEFAULT 'locked'
    CHECK (status IN ('locked','released','refunded')),
  order_reference text,
  idempotency_key text NOT NULL,
  settle_idempotency_key text,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  settled_at timestamptz,
  UNIQUE (seller_id, idempotency_key),
  CHECK (seller_id <> buyer_id)
);
CREATE INDEX IF NOT EXISTS stable_escrow_status_idx
  ON public.stable_escrow_holds (status, asset);

-- ── 7. POS / payment-link stable payment intents ─────────────────
CREATE TABLE IF NOT EXISTS public.stable_payment_intents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  merchant_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  purpose text NOT NULL CHECK (purpose IN ('pos','payment_link')),
  price_asset text NOT NULL CHECK (price_asset IN ('BTC','USDT','USDC','USD','ZMW')),
  price_minor bigint NOT NULL CHECK (price_minor > 0),
  pay_asset text NOT NULL CHECK (pay_asset IN ('USDT','USDC')),
  gross_pay_minor bigint NOT NULL CHECK (gross_pay_minor > 0),
  fee_minor bigint NOT NULL CHECK (fee_minor >= 0),
  fee_bps integer NOT NULL CHECK (fee_bps >= 0 AND fee_bps < 10000),
  fee_payer text NOT NULL CHECK (fee_payer IN ('buyer','seller')),
  buyer_total_minor bigint NOT NULL CHECK (buyer_total_minor > 0),
  merchant_receives_minor bigint NOT NULL CHECK (merchant_receives_minor > 0),
  rate numeric NOT NULL CHECK (rate > 0),
  rate_source text NOT NULL,
  status text NOT NULL DEFAULT 'created'
    CHECK (status IN ('created','paid','expired','cancelled')),
  payer_id uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  external_reference text,
  idempotency_key text NOT NULL,
  settle_idempotency_key text,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  paid_at timestamptz,
  UNIQUE (merchant_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS stable_intents_merchant_idx
  ON public.stable_payment_intents (merchant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS stable_intents_status_idx
  ON public.stable_payment_intents (status, expires_at);

-- ── 8. PoR snapshots (aggregate transparency) ────────────────────
CREATE TABLE IF NOT EXISTS public.stable_por_snapshots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  captured_at timestamptz NOT NULL DEFAULT now(),
  assets jsonb NOT NULL -- [{asset, liabilities_minor, observed_minor,
                        --   headroom_minor, coverage_bps, stale,
                        --   configured, status}] aggregates only
);
CREATE INDEX IF NOT EXISTS stable_por_captured_idx
  ON public.stable_por_snapshots (captured_at DESC);

-- ── 9. RLS + scoped grants ───────────────────────────────────────
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'stable_config','stable_accounts','stable_asset_pools',
    'stable_pool_observations','stable_ledger_entries','stable_quotes',
    'stable_convert_transactions','stable_escrow_holds',
    'stable_payment_intents','stable_por_snapshots']
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM anon, authenticated, PUBLIC', t);
    EXECUTE format('GRANT SELECT ON TABLE public.%I TO authenticated', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.%I TO service_role', t);
  END LOOP;
END $$;
-- Aggregate PoR snapshots are the public transparency surface.
GRANT SELECT ON TABLE public.stable_por_snapshots TO anon;

DROP POLICY IF EXISTS "Authenticated read stable config" ON public.stable_config;
CREATE POLICY "Authenticated read stable config" ON public.stable_config
  FOR SELECT TO authenticated USING (true);
DROP POLICY IF EXISTS "Anyone read por snapshots" ON public.stable_por_snapshots;
CREATE POLICY "Anyone read por snapshots" ON public.stable_por_snapshots
  FOR SELECT TO anon, authenticated USING (true);
DROP POLICY IF EXISTS "Admins read stable pools" ON public.stable_asset_pools;
CREATE POLICY "Admins read stable pools" ON public.stable_asset_pools
  FOR SELECT TO authenticated USING (
    public.has_role((SELECT auth.uid()), 'admin'::app_role)
    OR public.has_role((SELECT auth.uid()), 'super_admin'::app_role));
DROP POLICY IF EXISTS "Admins read pool observations" ON public.stable_pool_observations;
CREATE POLICY "Admins read pool observations" ON public.stable_pool_observations
  FOR SELECT TO authenticated USING (
    public.has_role((SELECT auth.uid()), 'admin'::app_role)
    OR public.has_role((SELECT auth.uid()), 'super_admin'::app_role));
DROP POLICY IF EXISTS "Users view own stable account" ON public.stable_accounts;
CREATE POLICY "Users view own stable account" ON public.stable_accounts
  FOR SELECT TO authenticated USING (
    (SELECT auth.uid()) = user_id
    OR public.has_role((SELECT auth.uid()), 'admin'::app_role)
    OR public.has_role((SELECT auth.uid()), 'super_admin'::app_role));
DROP POLICY IF EXISTS "Users view own stable ledger" ON public.stable_ledger_entries;
CREATE POLICY "Users view own stable ledger" ON public.stable_ledger_entries
  FOR SELECT TO authenticated USING (
    (SELECT auth.uid()) = user_id
    OR public.has_role((SELECT auth.uid()), 'admin'::app_role)
    OR public.has_role((SELECT auth.uid()), 'super_admin'::app_role));
DROP POLICY IF EXISTS "Users view own stable quotes" ON public.stable_quotes;
CREATE POLICY "Users view own stable quotes" ON public.stable_quotes
  FOR SELECT TO authenticated USING (
    (SELECT auth.uid()) = user_id
    OR public.has_role((SELECT auth.uid()), 'admin'::app_role)
    OR public.has_role((SELECT auth.uid()), 'super_admin'::app_role));
DROP POLICY IF EXISTS "Users view own stable converts" ON public.stable_convert_transactions;
CREATE POLICY "Users view own stable converts" ON public.stable_convert_transactions
  FOR SELECT TO authenticated USING (
    (SELECT auth.uid()) = user_id
    OR public.has_role((SELECT auth.uid()), 'admin'::app_role)
    OR public.has_role((SELECT auth.uid()), 'super_admin'::app_role));
DROP POLICY IF EXISTS "Parties view stable escrow" ON public.stable_escrow_holds;
CREATE POLICY "Parties view stable escrow" ON public.stable_escrow_holds
  FOR SELECT TO authenticated USING (
    (SELECT auth.uid()) IN (seller_id, buyer_id)
    OR public.has_role((SELECT auth.uid()), 'admin'::app_role)
    OR public.has_role((SELECT auth.uid()), 'super_admin'::app_role));
DROP POLICY IF EXISTS "Parties view stable intents" ON public.stable_payment_intents;
CREATE POLICY "Parties view stable intents" ON public.stable_payment_intents
  FOR SELECT TO authenticated USING (
    (SELECT auth.uid()) IN (merchant_id, payer_id)
    OR public.has_role((SELECT auth.uid()), 'admin'::app_role)
    OR public.has_role((SELECT auth.uid()), 'super_admin'::app_role));

-- ── 10. Internal helpers (not RPC-callable) ──────────────────────
CREATE OR REPLACE FUNCTION public._stable_decimals(p_asset text)
RETURNS integer LANGUAGE sql IMMUTABLE SET search_path = public AS $$
  SELECT CASE p_asset WHEN 'BTC' THEN 8 WHEN 'USDT' THEN 6
    WHEN 'USDC' THEN 6 ELSE 2 END
$$;

CREATE OR REPLACE FUNCTION public._stable_post_journal(
  p_entry_type text, p_reference_type text, p_reference_id text,
  p_idempotency_key text, p_asset text, p_lines jsonb)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_journal uuid := gen_random_uuid();
  v_sum bigint; v_line jsonb; v_no integer := 0;
BEGIN
  SELECT COALESCE(SUM((l->>'amount_minor')::bigint),0) INTO v_sum
  FROM jsonb_array_elements(p_lines) AS l;
  IF v_sum <> 0 OR jsonb_array_length(p_lines) < 2 THEN
    RAISE EXCEPTION 'stable journal does not balance (sum %)', v_sum;
  END IF;
  FOR v_line IN SELECT * FROM jsonb_array_elements(p_lines) LOOP
    v_no := v_no + 1;
    INSERT INTO public.stable_ledger_entries (
      journal_id, line_no, asset, user_id, account_kind, amount_minor,
      entry_type, reference_type, reference_id, idempotency_key)
    VALUES (v_journal, v_no, p_asset,
      NULLIF(v_line->>'user_id','')::uuid, v_line->>'account_kind',
      (v_line->>'amount_minor')::bigint,
      p_entry_type, p_reference_type, p_reference_id, p_idempotency_key);
  END LOOP;
  RETURN v_journal;
END $$;

-- Revenue claims already posted against an asset's pool.
CREATE OR REPLACE FUNCTION public._stable_revenue_claims(p_asset text)
RETURNS bigint LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT COALESCE(SUM(e.amount_minor),0) FROM public.stable_ledger_entries e
  WHERE e.asset = p_asset AND e.account_kind = 'platform_revenue'
$$;

-- Fresh observed backing + liabilities + headroom for a stable asset.
-- Only FRESH observations count toward backing (conservative): a
-- stale chain contributes zero, never its last-seen balance.
CREATE OR REPLACE FUNCTION public._stable_pool_state(
  p_asset text, p_max_age_seconds integer)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_observed bigint := 0; v_fresh integer := 0;
  v_liabilities bigint := 0; v_configured boolean := false;
BEGIN
  IF p_asset = 'USDT' THEN
    SELECT COALESCE(SUM(p.observed_balance_micro),0), COUNT(*)
      INTO v_observed, v_fresh
    FROM public.usdt_pools p
    WHERE p.observed_at IS NOT NULL
      AND p.observed_at >= now() - make_interval(secs => p_max_age_seconds);
    v_configured := v_fresh > 0;
    SELECT COALESCE(SUM(a.balance_micro),0) INTO v_liabilities
    FROM public.usdt_accounts a;
  ELSIF p_asset = 'USDC' THEN
    SELECT COALESCE(SUM(p.observed_minor),0), COUNT(*)
      INTO v_observed, v_fresh
    FROM public.stable_asset_pools p
    WHERE p.asset = 'USDC' AND p.configured AND p.observed_at IS NOT NULL
      AND p.observed_at >= now() - make_interval(secs => p_max_age_seconds);
    v_configured := v_fresh > 0;
    SELECT COALESCE(SUM(a.balance_minor),0) INTO v_liabilities
    FROM public.stable_accounts a WHERE a.asset = 'USDC';
  ELSE
    RAISE EXCEPTION 'pool state only for stable assets, got %', p_asset;
  END IF;
  v_liabilities := v_liabilities + public._stable_revenue_claims(p_asset);
  RETURN jsonb_build_object(
    'asset', p_asset, 'configured', v_configured,
    'fresh_observations', v_fresh,
    'observed_minor', v_observed,
    'liabilities_minor', v_liabilities,
    'headroom_minor', v_observed - v_liabilities);
END $$;

-- Debit/credit a user's available balance in any asset. Caller has
-- locked stable_config and checked destination backing. USDT legs
-- also post the legacy usdt journal (p_legacy_key) for reconciliation.
CREATE OR REPLACE FUNCTION public._stable_debit_user(
  p_user_id uuid, p_asset text, p_minor bigint,
  p_legacy_entry text, p_legacy_key text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_avail bigint; v_balance bigint;
BEGIN
  IF p_asset = 'USDT' THEN
    PERFORM public._usdt_ensure_account(p_user_id);
    SELECT a.balance_micro - a.reserved_micro INTO v_avail
    FROM public.usdt_accounts a WHERE a.user_id = p_user_id FOR UPDATE;
    IF v_avail < p_minor THEN RAISE EXCEPTION 'insufficient_balance: insufficient USDT balance'; END IF;
    UPDATE public.usdt_accounts SET balance_micro = balance_micro - p_minor,
      updated_at = now() WHERE user_id = p_user_id
    RETURNING balance_micro INTO v_balance;
    PERFORM public._usdt_post_journal(p_legacy_entry, 'stable_ledger',
      p_legacy_key, p_legacy_key, jsonb_build_array(
        jsonb_build_object('account_kind','user_available','user_id',p_user_id,
          'amount_micro',-p_minor,'balance_after_micro',v_balance),
        jsonb_build_object('account_kind','platform_contra','user_id',NULL,
          'amount_micro',p_minor,'balance_after_micro',NULL)));
  ELSIF p_asset = 'USDC' THEN
    INSERT INTO public.stable_accounts (user_id, asset) VALUES (p_user_id,'USDC')
    ON CONFLICT (user_id, asset) DO NOTHING;
    SELECT a.balance_minor - a.reserved_minor INTO v_avail
    FROM public.stable_accounts a
    WHERE a.user_id = p_user_id AND a.asset = 'USDC' FOR UPDATE;
    IF v_avail < p_minor THEN RAISE EXCEPTION 'insufficient_balance: insufficient USDC balance'; END IF;
    UPDATE public.stable_accounts SET balance_minor = balance_minor - p_minor,
      updated_at = now() WHERE user_id = p_user_id AND asset = 'USDC';
  ELSIF p_asset = 'BTC' THEN
    SELECT c.available_sats INTO v_avail FROM public.crypto_wallets c
    WHERE c.user_id = p_user_id AND c.asset = 'BTC' FOR UPDATE;
    IF v_avail IS NULL OR v_avail < p_minor THEN
      RAISE EXCEPTION 'insufficient_balance: insufficient BTC balance';
    END IF;
    UPDATE public.crypto_wallets
    SET balance_sats = balance_sats - p_minor,
        available_sats = available_sats - p_minor, updated_at = now()
    WHERE user_id = p_user_id AND asset = 'BTC';
  ELSIF p_asset IN ('USD','ZMW') THEN
    SELECT round(w.balance * 100)::bigint INTO v_avail FROM public.wallets w
    WHERE w.user_id = p_user_id AND w.currency = p_asset
      AND w.account_id IS NULL FOR UPDATE;
    IF v_avail IS NULL OR v_avail < p_minor THEN
      RAISE EXCEPTION 'insufficient_balance: insufficient % balance', p_asset;
    END IF;
    UPDATE public.wallets SET balance = balance - p_minor::numeric / 100,
      updated_at = now()
    WHERE user_id = p_user_id AND currency = p_asset AND account_id IS NULL;
  ELSE
    RAISE EXCEPTION 'unknown asset %', p_asset;
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public._stable_credit_user(
  p_user_id uuid, p_asset text, p_minor bigint,
  p_legacy_entry text, p_legacy_key text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_balance bigint;
BEGIN
  IF p_asset = 'USDT' THEN
    PERFORM public._usdt_ensure_account(p_user_id);
    UPDATE public.usdt_accounts SET balance_micro = balance_micro + p_minor,
      updated_at = now() WHERE user_id = p_user_id
    RETURNING balance_micro INTO v_balance;
    PERFORM public._usdt_post_journal(p_legacy_entry, 'stable_ledger',
      p_legacy_key, p_legacy_key, jsonb_build_array(
        jsonb_build_object('account_kind','user_available','user_id',p_user_id,
          'amount_micro',p_minor,'balance_after_micro',v_balance),
        jsonb_build_object('account_kind','platform_contra','user_id',NULL,
          'amount_micro',-p_minor,'balance_after_micro',NULL)));
  ELSIF p_asset = 'USDC' THEN
    INSERT INTO public.stable_accounts (user_id, asset, balance_minor)
    VALUES (p_user_id, 'USDC', p_minor)
    ON CONFLICT (user_id, asset) DO UPDATE SET
      balance_minor = public.stable_accounts.balance_minor + EXCLUDED.balance_minor,
      updated_at = now();
  ELSIF p_asset = 'BTC' THEN
    INSERT INTO public.crypto_wallets (user_id, asset, balance_sats, available_sats)
    VALUES (p_user_id, 'BTC', p_minor, p_minor)
    ON CONFLICT (user_id, asset) DO UPDATE SET
      balance_sats = public.crypto_wallets.balance_sats + EXCLUDED.balance_sats,
      available_sats = public.crypto_wallets.available_sats + EXCLUDED.available_sats,
      updated_at = now();
  ELSIF p_asset IN ('USD','ZMW') THEN
    INSERT INTO public.wallets (user_id, currency, balance)
    VALUES (p_user_id, p_asset, p_minor::numeric / 100)
    ON CONFLICT (user_id, currency) WHERE account_id IS NULL DO UPDATE SET
      balance = public.wallets.balance + EXCLUDED.balance, updated_at = now();
  ELSE
    RAISE EXCEPTION 'unknown asset %', p_asset;
  END IF;
END $$;

-- Platform inventory (BTC treasury float / fiat float_accounts).
-- Debit = paying a convert destination out of real inventory;
-- credit = a convert source leg replenishing inventory.
CREATE OR REPLACE FUNCTION public._stable_inventory_move(
  p_asset text, p_delta_minor bigint, p_reason text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_rail text; v_before bigint; v_configured boolean;
BEGIN
  IF p_asset = 'BTC' THEN
    SELECT t.float_sats INTO v_before FROM public.btc_treasury t
    WHERE t.id = 1 FOR UPDATE;
    IF v_before IS NULL OR v_before + p_delta_minor < 0 THEN
      RAISE EXCEPTION 'float_insufficient: BTC treasury float is insufficient for this convert';
    END IF;
    UPDATE public.btc_treasury SET float_sats = float_sats + p_delta_minor
    WHERE id = 1;
  ELSIF p_asset IN ('USD','ZMW') THEN
    v_rail := CASE p_asset WHEN 'USD' THEN 'paypal_usd' ELSE 'lenco_zmw' END;
    SELECT f.balance_minor, f.configured INTO v_before, v_configured
    FROM public.float_accounts f WHERE f.rail = v_rail FOR UPDATE;
    IF v_before IS NULL THEN
      RAISE EXCEPTION 'float_insufficient: % float is not configured', p_asset;
    END IF;
    IF p_delta_minor < 0 AND (NOT v_configured OR v_before + p_delta_minor < 0) THEN
      RAISE EXCEPTION 'float_insufficient: % float is insufficient for this convert', p_asset;
    END IF;
    UPDATE public.float_accounts
    SET balance_minor = balance_minor + p_delta_minor,
        configured = true, updated_at = now()
    WHERE rail = v_rail;
    INSERT INTO public.float_entries
      (rail, entry_type, delta_minor, balance_before_minor,
       balance_after_minor, reason)
    VALUES (v_rail, 'adjustment', p_delta_minor, v_before,
      v_before + p_delta_minor, p_reason);
  END IF;
  -- USDT/USDC have no inventory row: pool headroom is the gate and
  -- liabilities move with user balances.
END $$;

REVOKE EXECUTE ON FUNCTION public._stable_assert_journal_balanced() FROM anon, authenticated, PUBLIC;
REVOKE EXECUTE ON FUNCTION public._stable_decimals(text) FROM anon, authenticated, PUBLIC;
REVOKE EXECUTE ON FUNCTION public._stable_post_journal(text,text,text,text,text,jsonb) FROM anon, authenticated, PUBLIC;
REVOKE EXECUTE ON FUNCTION public._stable_revenue_claims(text) FROM anon, authenticated, PUBLIC;
REVOKE EXECUTE ON FUNCTION public._stable_pool_state(text,integer) FROM anon, authenticated, PUBLIC;
REVOKE EXECUTE ON FUNCTION public._stable_debit_user(uuid,text,bigint,text,text) FROM anon, authenticated, PUBLIC;
REVOKE EXECUTE ON FUNCTION public._stable_credit_user(uuid,text,bigint,text,text) FROM anon, authenticated, PUBLIC;
REVOKE EXECUTE ON FUNCTION public._stable_inventory_move(text,bigint,text) FROM anon, authenticated, PUBLIC;

-- ── 11. Convert: persisted quote + atomic execute ────────────────
CREATE OR REPLACE FUNCTION public.stable_create_quote(
  p_user_id uuid, p_from_asset text, p_to_asset text,
  p_from_minor bigint, p_rate numeric, p_rate_source text,
  p_rate_as_of timestamptz, p_idempotency_key text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_cfg public.stable_config%ROWTYPE;
  v_existing public.stable_quotes%ROWTYPE;
  v_gross bigint; v_net bigint; v_row public.stable_quotes%ROWTYPE;
BEGIN
  SELECT * INTO v_cfg FROM public.stable_config c WHERE c.id = 1 FOR UPDATE;
  SELECT * INTO v_existing FROM public.stable_quotes q
  WHERE q.user_id = p_user_id AND q.idempotency_key = p_idempotency_key;
  IF FOUND THEN
    IF v_existing.from_asset <> p_from_asset OR v_existing.to_asset <> p_to_asset
       OR v_existing.from_minor <> p_from_minor THEN
      RAISE EXCEPTION 'idempotency_conflict: idempotency key already used with different parameters';
    END IF;
    RETURN to_jsonb(v_existing) || jsonb_build_object('idempotent_replay', true);
  END IF;
  IF NOT v_cfg.convert_enabled THEN
    RAISE EXCEPTION 'not_enabled: convert is not enabled yet. It opens once pools/float are funded so every conversion is backed.';
  END IF;
  IF p_from_asset = p_to_asset THEN
    RAISE EXCEPTION 'same_asset: choose two different assets';
  END IF;
  IF p_from_minor <= 0 OR p_rate <= 0 THEN
    RAISE EXCEPTION 'invalid_amount: amount and rate must be positive';
  END IF;
  IF p_rate_as_of < now() - interval '5 minutes' THEN
    RAISE EXCEPTION 'rate_stale: rate is stale; refusing to quote';
  END IF;
  v_gross := floor(p_from_minor::numeric * p_rate
    * power(10::numeric, public._stable_decimals(p_to_asset)::numeric)
    / power(10::numeric, public._stable_decimals(p_from_asset)::numeric))::bigint;
  v_net := floor(v_gross::numeric * (10000 - v_cfg.convert_fee_bps) / 10000)::bigint;
  IF v_net <= 0 THEN
    RAISE EXCEPTION 'amount_too_small: amount is too small to convert at the live rate after fees';
  END IF;
  INSERT INTO public.stable_quotes (
    user_id, from_asset, to_asset, from_minor, gross_to_minor,
    fee_to_minor, net_to_minor, rate, rate_source, rate_as_of,
    fee_bps, max_slippage_bps, idempotency_key, expires_at)
  VALUES (p_user_id, p_from_asset, p_to_asset, p_from_minor, v_gross,
    v_gross - v_net, v_net, p_rate, p_rate_source, p_rate_as_of,
    v_cfg.convert_fee_bps, v_cfg.max_slippage_bps, p_idempotency_key,
    now() + make_interval(secs => v_cfg.quote_ttl_seconds))
  RETURNING * INTO v_row;
  RETURN to_jsonb(v_row) || jsonb_build_object('idempotent_replay', false);
END $$;

CREATE OR REPLACE FUNCTION public.stable_execute_convert(
  p_user_id uuid, p_quote_id uuid, p_current_rate numeric,
  p_idempotency_key text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_cfg public.stable_config%ROWTYPE;
  v_existing public.stable_convert_transactions%ROWTYPE;
  v_q public.stable_quotes%ROWTYPE;
  v_pool jsonb; v_row public.stable_convert_transactions%ROWTYPE;
BEGIN
  -- Config lock first: serialises the pool/float gate across all
  -- concurrent converts (the legacy race this fixes).
  SELECT * INTO v_cfg FROM public.stable_config c WHERE c.id = 1 FOR UPDATE;
  SELECT * INTO v_existing FROM public.stable_convert_transactions t
  WHERE t.user_id = p_user_id AND t.idempotency_key = p_idempotency_key;
  IF FOUND THEN
    IF v_existing.quote_id <> p_quote_id THEN
      RAISE EXCEPTION 'idempotency_conflict: idempotency key already used with different parameters';
    END IF;
    RETURN to_jsonb(v_existing) || jsonb_build_object('idempotent_replay', true);
  END IF;
  IF NOT v_cfg.convert_enabled THEN
    RAISE EXCEPTION 'not_enabled: convert is not enabled yet';
  END IF;
  SELECT * INTO v_q FROM public.stable_quotes q
  WHERE q.id = p_quote_id AND q.user_id = p_user_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'quote_not_found: quote not found'; END IF;
  IF v_q.status = 'consumed' THEN
    RAISE EXCEPTION 'quote_consumed: this quote was already executed';
  END IF;
  IF now() > v_q.expires_at THEN
    RAISE EXCEPTION 'quote_expired: this quote has expired. Please get a fresh quote.';
  END IF;
  IF p_current_rate IS NULL OR p_current_rate <= 0 THEN
    RAISE EXCEPTION 'rate_unavailable: live rate unavailable; refusing to execute';
  END IF;
  IF abs(p_current_rate - v_q.rate) / v_q.rate * 10000 > v_q.max_slippage_bps THEN
    RAISE EXCEPTION 'slippage_exceeded: the rate moved beyond your slippage limit. Please review a fresh quote.';
  END IF;

  -- Destination backing gate (before any debit).
  IF v_q.to_asset IN ('USDT','USDC') THEN
    v_pool := public._stable_pool_state(v_q.to_asset,
      v_cfg.pool_observation_max_age_seconds);
    IF NOT (v_pool->>'configured')::boolean THEN
      RAISE EXCEPTION 'pool_not_configured: % pool is not configured or its observation is stale; convert is unavailable', v_q.to_asset;
    END IF;
    IF (v_pool->>'headroom_minor')::bigint < v_q.gross_to_minor THEN
      RAISE EXCEPTION 'pool_insufficient: % pool backing is insufficient for this convert', v_q.to_asset;
    END IF;
  ELSE
    -- Inventory check+debit is atomic inside _stable_inventory_move;
    -- do it now (fee portion stays in inventory as revenue).
    PERFORM public._stable_inventory_move(v_q.to_asset, -v_q.net_to_minor,
      'stable convert ' || p_idempotency_key);
  END IF;

  -- Source debit (+ inventory replenishment for BTC/fiat sources).
  PERFORM public._stable_debit_user(p_user_id, v_q.from_asset, v_q.from_minor,
    'convert_out', 'stable-convert-out:' || p_user_id::text || ':' || p_idempotency_key);
  IF v_q.from_asset NOT IN ('USDT','USDC') THEN
    PERFORM public._stable_inventory_move(v_q.from_asset, v_q.from_minor,
      'stable convert ' || p_idempotency_key);
  END IF;
  -- Destination credit.
  PERFORM public._stable_credit_user(p_user_id, v_q.to_asset, v_q.net_to_minor,
    'convert_in', 'stable-convert-in:' || p_user_id::text || ':' || p_idempotency_key);

  -- Double-entry journals, one per asset.
  PERFORM public._stable_post_journal('convert_out','stable_convert',
    p_idempotency_key, 'stable:' || p_user_id::text || ':' || p_idempotency_key || ':out',
    v_q.from_asset, jsonb_build_array(
      jsonb_build_object('account_kind','user_available','user_id',p_user_id,
        'amount_minor',-v_q.from_minor),
      jsonb_build_object('account_kind','platform_pool','user_id',NULL,
        'amount_minor',v_q.from_minor)));
  PERFORM public._stable_post_journal('convert_in','stable_convert',
    p_idempotency_key, 'stable:' || p_user_id::text || ':' || p_idempotency_key || ':in',
    v_q.to_asset,
    jsonb_build_array(
      jsonb_build_object('account_kind','platform_pool','user_id',NULL,
        'amount_minor',-v_q.gross_to_minor),
      jsonb_build_object('account_kind','user_available','user_id',p_user_id,
        'amount_minor',v_q.net_to_minor))
    || CASE WHEN v_q.fee_to_minor > 0 THEN jsonb_build_array(
      jsonb_build_object('account_kind','platform_revenue','user_id',NULL,
        'amount_minor',v_q.fee_to_minor))
      ELSE '[]'::jsonb END);

  UPDATE public.stable_quotes SET status = 'consumed' WHERE id = v_q.id;
  INSERT INTO public.stable_convert_transactions (
    quote_id, user_id, from_asset, to_asset, from_minor, gross_to_minor,
    fee_to_minor, net_to_minor, rate, fee_bps, idempotency_key)
  VALUES (v_q.id, p_user_id, v_q.from_asset, v_q.to_asset, v_q.from_minor,
    v_q.gross_to_minor, v_q.fee_to_minor, v_q.net_to_minor, v_q.rate,
    v_q.fee_bps, p_idempotency_key)
  RETURNING * INTO v_row;
  RETURN to_jsonb(v_row) || jsonb_build_object('idempotent_replay', false);
END $$;

-- ── 12. P2P stable escrow ────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.stable_p2p_lock(
  p_seller_id uuid, p_buyer_id uuid, p_asset text, p_amount_minor bigint,
  p_order_reference text, p_expires_at timestamptz, p_idempotency_key text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_cfg public.stable_config%ROWTYPE;
  v_existing public.stable_escrow_holds%ROWTYPE;
  v_fee_bps integer; v_row public.stable_escrow_holds%ROWTYPE;
  v_avail bigint; v_balance bigint;
BEGIN
  SELECT * INTO v_cfg FROM public.stable_config c WHERE c.id = 1 FOR UPDATE;
  SELECT * INTO v_existing FROM public.stable_escrow_holds h
  WHERE h.seller_id = p_seller_id AND h.idempotency_key = p_idempotency_key;
  IF FOUND THEN
    IF v_existing.buyer_id <> p_buyer_id OR v_existing.asset <> p_asset
       OR v_existing.amount_minor <> p_amount_minor THEN
      RAISE EXCEPTION 'idempotency_conflict: idempotency key already used with different parameters';
    END IF;
    RETURN to_jsonb(v_existing) || jsonb_build_object('idempotent_replay', true);
  END IF;
  IF NOT v_cfg.p2p_stable_enabled THEN
    RAISE EXCEPTION 'not_enabled: stablecoin P2P is not enabled yet';
  END IF;
  IF p_asset NOT IN ('USDT','USDC') OR p_amount_minor <= 0
     OR p_seller_id = p_buyer_id THEN
    RAISE EXCEPTION 'invalid_amount: invalid escrow parameters';
  END IF;
  SELECT round(COALESCE(s.p2p_fee_percent,0) * 100)::integer INTO v_fee_bps
  FROM public.platform_settings s WHERE s.id;
  v_fee_bps := COALESCE(v_fee_bps, 0);

  IF p_asset = 'USDT' THEN
    PERFORM public._usdt_ensure_account(p_seller_id);
    SELECT a.balance_micro - a.reserved_micro, a.balance_micro
      INTO v_avail, v_balance
    FROM public.usdt_accounts a WHERE a.user_id = p_seller_id FOR UPDATE;
    IF v_avail < p_amount_minor THEN
      RAISE EXCEPTION 'insufficient_balance: insufficient USDT balance to lock escrow';
    END IF;
    UPDATE public.usdt_accounts
    SET reserved_micro = reserved_micro + p_amount_minor, updated_at = now()
    WHERE user_id = p_seller_id;
  ELSE
    INSERT INTO public.stable_accounts (user_id, asset) VALUES (p_seller_id,'USDC')
    ON CONFLICT (user_id, asset) DO NOTHING;
    SELECT a.balance_minor - a.reserved_minor INTO v_avail
    FROM public.stable_accounts a
    WHERE a.user_id = p_seller_id AND a.asset = 'USDC' FOR UPDATE;
    IF v_avail < p_amount_minor THEN
      RAISE EXCEPTION 'insufficient_balance: insufficient USDC balance to lock escrow';
    END IF;
    UPDATE public.stable_accounts
    SET reserved_minor = reserved_minor + p_amount_minor, updated_at = now()
    WHERE user_id = p_seller_id AND asset = 'USDC';
  END IF;

  INSERT INTO public.stable_escrow_holds (
    seller_id, buyer_id, asset, amount_minor, fee_bps,
    order_reference, idempotency_key, expires_at)
  VALUES (p_seller_id, p_buyer_id, p_asset, p_amount_minor, v_fee_bps,
    p_order_reference, p_idempotency_key, p_expires_at)
  RETURNING * INTO v_row;

  IF p_asset = 'USDT' THEN
    PERFORM public._usdt_post_journal('p2p_escrow_lock','stable_escrow',
      v_row.id::text, 'stable-escrow-lock:' || v_row.id::text,
      jsonb_build_array(
        jsonb_build_object('account_kind','user_available','user_id',p_seller_id,
          'amount_micro',-p_amount_minor,'balance_after_micro',v_balance),
        jsonb_build_object('account_kind','user_reserved','user_id',p_seller_id,
          'amount_micro',p_amount_minor,'balance_after_micro',v_balance)));
  END IF;
  PERFORM public._stable_post_journal('p2p_escrow_lock','stable_escrow',
    v_row.id::text, 'stable-escrow:' || v_row.id::text || ':lock', p_asset,
    jsonb_build_array(
      jsonb_build_object('account_kind','user_available','user_id',p_seller_id,
        'amount_minor',-p_amount_minor),
      jsonb_build_object('account_kind','escrow','user_id',NULL,
        'amount_minor',p_amount_minor)));
  RETURN to_jsonb(v_row) || jsonb_build_object('idempotent_replay', false);
END $$;

CREATE OR REPLACE FUNCTION public.stable_p2p_settle(
  p_hold_id uuid, p_outcome text, p_idempotency_key text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_h public.stable_escrow_holds%ROWTYPE;
  v_net bigint; v_fee bigint;
BEGIN
  PERFORM 1 FROM public.stable_config c WHERE c.id = 1 FOR UPDATE;
  SELECT * INTO v_h FROM public.stable_escrow_holds h
  WHERE h.id = p_hold_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'hold_not_found: escrow hold not found'; END IF;
  IF v_h.status <> 'locked' THEN
    IF v_h.settle_idempotency_key = p_idempotency_key THEN
      RETURN to_jsonb(v_h) || jsonb_build_object('idempotent_replay', true);
    END IF;
    RAISE EXCEPTION 'hold_settled: escrow hold is already %', v_h.status;
  END IF;
  IF p_outcome NOT IN ('release','refund') THEN
    RAISE EXCEPTION 'invalid_outcome: outcome must be release or refund';
  END IF;
  IF p_outcome = 'release' THEN
    v_net := floor(v_h.amount_minor::numeric * (10000 - v_h.fee_bps) / 10000)::bigint;
    v_fee := v_h.amount_minor - v_net;
  ELSE
    v_net := v_h.amount_minor; v_fee := 0;
  END IF;

  -- Unreserve seller; release debits seller balance, refund does not.
  IF v_h.asset = 'USDT' THEN
    UPDATE public.usdt_accounts SET
      reserved_micro = reserved_micro - v_h.amount_minor,
      balance_micro = balance_micro
        - CASE WHEN p_outcome = 'release' THEN v_h.amount_minor ELSE 0 END,
      updated_at = now()
    WHERE user_id = v_h.seller_id;
    PERFORM public._usdt_post_journal(
      CASE WHEN p_outcome='release' THEN 'p2p_escrow_release' ELSE 'p2p_escrow_refund' END,
      'stable_escrow', v_h.id::text,
      'stable-escrow-settle:' || v_h.id::text,
      jsonb_build_array(
        jsonb_build_object('account_kind','user_reserved','user_id',v_h.seller_id,
          'amount_micro',-v_h.amount_minor,'balance_after_micro',NULL))
      || CASE WHEN p_outcome = 'release' THEN
        jsonb_build_array(
          jsonb_build_object('account_kind','user_available','user_id',v_h.buyer_id,
            'amount_micro',v_net,'balance_after_micro',NULL))
        || CASE WHEN v_fee > 0 THEN jsonb_build_array(
          jsonb_build_object('account_kind','platform_revenue','user_id',NULL,
            'amount_micro',v_fee,'balance_after_micro',NULL))
          ELSE '[]'::jsonb END
        ELSE jsonb_build_array(
          jsonb_build_object('account_kind','user_available','user_id',v_h.seller_id,
            'amount_micro',v_h.amount_minor,'balance_after_micro',NULL))
        END);
    IF p_outcome = 'release' THEN
      PERFORM public._usdt_ensure_account(v_h.buyer_id);
      UPDATE public.usdt_accounts
      SET balance_micro = balance_micro + v_net, updated_at = now()
      WHERE user_id = v_h.buyer_id;
    END IF;
  ELSE
    UPDATE public.stable_accounts SET
      reserved_minor = reserved_minor - v_h.amount_minor,
      balance_minor = balance_minor
        - CASE WHEN p_outcome = 'release' THEN v_h.amount_minor ELSE 0 END,
      updated_at = now()
    WHERE user_id = v_h.seller_id AND asset = 'USDC';
    IF p_outcome = 'release' THEN
      INSERT INTO public.stable_accounts (user_id, asset, balance_minor)
      VALUES (v_h.buyer_id, 'USDC', v_net)
      ON CONFLICT (user_id, asset) DO UPDATE SET
        balance_minor = public.stable_accounts.balance_minor + EXCLUDED.balance_minor,
        updated_at = now();
    END IF;
  END IF;

  PERFORM public._stable_post_journal(
    CASE WHEN p_outcome='release' THEN 'p2p_escrow_release' ELSE 'p2p_escrow_refund' END,
    'stable_escrow', v_h.id::text,
    'stable-escrow:' || v_h.id::text || ':settle', v_h.asset,
    jsonb_build_array(
      jsonb_build_object('account_kind','escrow','user_id',NULL,
        'amount_minor',-v_h.amount_minor))
    || CASE WHEN p_outcome = 'release' THEN
      jsonb_build_array(
        jsonb_build_object('account_kind','user_available','user_id',v_h.buyer_id,
          'amount_minor',v_net))
      || CASE WHEN v_fee > 0 THEN jsonb_build_array(
        jsonb_build_object('account_kind','platform_revenue','user_id',NULL,
          'amount_minor',v_fee)) ELSE '[]'::jsonb END
      ELSE jsonb_build_array(
        jsonb_build_object('account_kind','user_available','user_id',v_h.seller_id,
          'amount_minor',v_h.amount_minor))
      END);

  UPDATE public.stable_escrow_holds SET
    status = CASE WHEN p_outcome='release' THEN 'released' ELSE 'refunded' END,
    fee_minor = v_fee, settle_idempotency_key = p_idempotency_key,
    settled_at = now()
  WHERE id = v_h.id RETURNING * INTO v_h;
  RETURN to_jsonb(v_h) || jsonb_build_object('idempotent_replay', false);
END $$;

-- ── 13. POS / payment-link intents ───────────────────────────────
CREATE OR REPLACE FUNCTION public.stable_create_payment_intent(
  p_merchant_id uuid, p_purpose text, p_price_asset text,
  p_price_minor bigint, p_pay_asset text, p_rate numeric,
  p_rate_source text, p_fee_payer text, p_external_reference text,
  p_ttl_seconds integer, p_idempotency_key text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_cfg public.stable_config%ROWTYPE;
  v_existing public.stable_payment_intents%ROWTYPE;
  v_fee_bps integer; v_gross bigint; v_net bigint; v_fee bigint;
  v_row public.stable_payment_intents%ROWTYPE;
BEGIN
  SELECT * INTO v_cfg FROM public.stable_config c WHERE c.id = 1 FOR UPDATE;
  SELECT * INTO v_existing FROM public.stable_payment_intents i
  WHERE i.merchant_id = p_merchant_id AND i.idempotency_key = p_idempotency_key;
  IF FOUND THEN
    IF v_existing.price_asset <> p_price_asset
       OR v_existing.price_minor <> p_price_minor
       OR v_existing.pay_asset <> p_pay_asset
       OR v_existing.fee_payer <> p_fee_payer THEN
      RAISE EXCEPTION 'idempotency_conflict: idempotency key already used with different parameters';
    END IF;
    RETURN to_jsonb(v_existing) || jsonb_build_object('idempotent_replay', true);
  END IF;
  IF NOT v_cfg.pos_stable_enabled THEN
    RAISE EXCEPTION 'not_enabled: stablecoin POS/payment links are not enabled yet';
  END IF;
  IF p_pay_asset NOT IN ('USDT','USDC') OR p_price_minor <= 0 OR p_rate <= 0
     OR p_fee_payer NOT IN ('buyer','seller')
     OR p_ttl_seconds NOT BETWEEN 30 AND 86400 THEN
    RAISE EXCEPTION 'invalid_amount: invalid payment intent parameters';
  END IF;
  SELECT round(COALESCE(s.split_platform_fee_percent,0) * 100)::integer
    INTO v_fee_bps FROM public.platform_settings s WHERE s.id;
  v_fee_bps := COALESCE(v_fee_bps, 0);
  v_gross := floor(p_price_minor::numeric * p_rate
    * power(10::numeric, public._stable_decimals(p_pay_asset)::numeric)
    / power(10::numeric, public._stable_decimals(p_price_asset)::numeric))::bigint;
  v_net := floor(v_gross::numeric * (10000 - v_fee_bps) / 10000)::bigint;
  v_fee := v_gross - v_net;
  IF v_gross <= 0 OR v_net <= 0 THEN
    RAISE EXCEPTION 'amount_too_small: amount is too small at the live rate';
  END IF;
  INSERT INTO public.stable_payment_intents (
    merchant_id, purpose, price_asset, price_minor, pay_asset,
    gross_pay_minor, fee_minor, fee_bps, fee_payer, buyer_total_minor,
    merchant_receives_minor, rate, rate_source, external_reference,
    idempotency_key, expires_at)
  VALUES (p_merchant_id, p_purpose, p_price_asset, p_price_minor, p_pay_asset,
    v_gross, v_fee, v_fee_bps, p_fee_payer,
    CASE WHEN p_fee_payer='buyer' THEN v_gross + v_fee ELSE v_gross END,
    CASE WHEN p_fee_payer='buyer' THEN v_gross ELSE v_net END,
    p_rate, p_rate_source, p_external_reference, p_idempotency_key,
    now() + make_interval(secs => p_ttl_seconds))
  RETURNING * INTO v_row;
  RETURN to_jsonb(v_row) || jsonb_build_object('idempotent_replay', false);
END $$;

-- Settle from payer's INTERNAL custodial balance only. An external
-- on-chain payment must arrive via the watcher credit path (stream
-- A); a client assertion can never mark an intent paid.
CREATE OR REPLACE FUNCTION public.stable_settle_payment_intent(
  p_intent_id uuid, p_payer_id uuid, p_idempotency_key text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_i public.stable_payment_intents%ROWTYPE;
BEGIN
  PERFORM 1 FROM public.stable_config c WHERE c.id = 1 FOR UPDATE;
  SELECT * INTO v_i FROM public.stable_payment_intents i
  WHERE i.id = p_intent_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'intent_not_found: payment intent not found'; END IF;
  IF v_i.status = 'paid' THEN
    IF v_i.settle_idempotency_key = p_idempotency_key AND v_i.payer_id = p_payer_id THEN
      RETURN to_jsonb(v_i) || jsonb_build_object('idempotent_replay', true);
    END IF;
    RAISE EXCEPTION 'intent_paid: this payment was already settled';
  END IF;
  IF v_i.status <> 'created' THEN
    RAISE EXCEPTION 'intent_closed: payment intent is %', v_i.status;
  END IF;
  IF now() > v_i.expires_at THEN
    RAISE EXCEPTION 'intent_expired: this payment request has expired. Ask the merchant for a fresh one.';
  END IF;
  PERFORM public._stable_debit_user(p_payer_id, v_i.pay_asset,
    v_i.buyer_total_minor, 'stable_payment_intent_settle',
    'stable-intent-debit:' || v_i.id::text);
  -- Merchant credit without a second legacy contra journal: the
  -- debit helper already posted payer->contra; credit posts
  -- merchant<-contra, and the fee is contra->revenue below. For
  -- USDC there is no legacy journal at all.
  IF v_i.pay_asset = 'USDT' THEN
    PERFORM public._usdt_ensure_account(v_i.merchant_id);
    UPDATE public.usdt_accounts
    SET balance_micro = balance_micro + v_i.merchant_receives_minor,
        updated_at = now()
    WHERE user_id = v_i.merchant_id;
    PERFORM public._usdt_post_journal('stable_payment_intent_settle',
      'stable_intent', v_i.id::text, 'stable-intent-credit:' || v_i.id::text,
      jsonb_build_array(
        jsonb_build_object('account_kind','user_available','user_id',v_i.merchant_id,
          'amount_micro',v_i.merchant_receives_minor,'balance_after_micro',NULL),
        jsonb_build_object('account_kind','platform_contra','user_id',NULL,
          'amount_micro',-v_i.merchant_receives_minor,'balance_after_micro',NULL))
      || CASE WHEN v_i.fee_minor > 0 THEN jsonb_build_array(
        jsonb_build_object('account_kind','platform_revenue','user_id',NULL,
          'amount_micro',v_i.fee_minor,'balance_after_micro',NULL),
        jsonb_build_object('account_kind','platform_contra','user_id',NULL,
          'amount_micro',-v_i.fee_minor,'balance_after_micro',NULL))
        ELSE '[]'::jsonb END);
  ELSE
    INSERT INTO public.stable_accounts (user_id, asset, balance_minor)
    VALUES (v_i.merchant_id, 'USDC', v_i.merchant_receives_minor)
    ON CONFLICT (user_id, asset) DO UPDATE SET
      balance_minor = public.stable_accounts.balance_minor + EXCLUDED.balance_minor,
      updated_at = now();
  END IF;
  PERFORM public._stable_post_journal('stable_payment_intent_settle',
    'stable_intent', v_i.id::text, 'stable-intent:' || v_i.id::text || ':settle',
    v_i.pay_asset,
    jsonb_build_array(
      jsonb_build_object('account_kind','user_available','user_id',p_payer_id,
        'amount_minor',-v_i.buyer_total_minor),
      jsonb_build_object('account_kind','user_available','user_id',v_i.merchant_id,
        'amount_minor',v_i.merchant_receives_minor))
    || CASE WHEN v_i.fee_minor > 0 THEN jsonb_build_array(
      jsonb_build_object('account_kind','platform_revenue','user_id',NULL,
        'amount_minor',v_i.fee_minor)) ELSE '[]'::jsonb END);
  UPDATE public.stable_payment_intents SET status = 'paid',
    payer_id = p_payer_id, settle_idempotency_key = p_idempotency_key,
    paid_at = now()
  WHERE id = v_i.id RETURNING * INTO v_i;
  RETURN to_jsonb(v_i) || jsonb_build_object('idempotent_replay', false);
END $$;

-- ── 14. Admin pools / PoR / config ───────────────────────────────
CREATE OR REPLACE FUNCTION public.stable_record_pool_observation(
  p_actor_id uuid, p_asset text, p_chain text, p_observed_minor bigint,
  p_source text, p_hot_wallet_address text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_row public.stable_pool_observations%ROWTYPE;
BEGIN
  IF p_actor_id IS NOT NULL
     AND NOT public.has_role(p_actor_id, 'super_admin'::app_role) THEN
    RAISE EXCEPTION 'only the super admin can record pool observations';
  END IF;
  IF p_observed_minor < 0 OR char_length(trim(COALESCE(p_source,''))) < 3 THEN
    RAISE EXCEPTION 'observation needs a non-negative balance and a source';
  END IF;
  INSERT INTO public.stable_pool_observations
    (asset, chain, observed_minor, source, hot_wallet_address, actor_id)
  VALUES (p_asset, p_chain, p_observed_minor, trim(p_source),
    p_hot_wallet_address, p_actor_id)
  RETURNING * INTO v_row;
  INSERT INTO public.stable_asset_pools
    (asset, chain, hot_wallet_address, observed_minor, observed_at,
     observation_source, configured, updated_at)
  VALUES (p_asset, p_chain, p_hot_wallet_address, p_observed_minor, now(),
    trim(p_source), true, now())
  ON CONFLICT (asset, chain) DO UPDATE SET
    hot_wallet_address = COALESCE(EXCLUDED.hot_wallet_address,
      public.stable_asset_pools.hot_wallet_address),
    observed_minor = EXCLUDED.observed_minor, observed_at = now(),
    observation_source = EXCLUDED.observation_source,
    configured = true, updated_at = now();
  -- Keep the legacy USDT pool table in step for USDT chains.
  IF p_asset = 'USDT' THEN
    UPDATE public.usdt_pools SET
      hot_wallet_address = COALESCE(p_hot_wallet_address, hot_wallet_address),
      observed_balance_micro = p_observed_minor, observed_at = now(),
      observation_source = trim(p_source), updated_at = now()
    WHERE chain = p_chain;
  END IF;
  RETURN to_jsonb(v_row);
END $$;

CREATE OR REPLACE FUNCTION public.stable_por()
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_cfg public.stable_config%ROWTYPE;
  v_assets jsonb := '[]'::jsonb;
  v_asset text; v_state jsonb; v_liab bigint; v_obs bigint;
  v_configured boolean; v_stale boolean;
BEGIN
  SELECT * INTO v_cfg FROM public.stable_config c WHERE c.id = 1;
  FOREACH v_asset IN ARRAY ARRAY['BTC','USDT','USDC','USD','ZMW'] LOOP
    IF v_asset IN ('USDT','USDC') THEN
      v_state := public._stable_pool_state(v_asset,
        v_cfg.pool_observation_max_age_seconds);
      v_liab := (v_state->>'liabilities_minor')::bigint;
      v_obs := (v_state->>'observed_minor')::bigint;
      v_configured := (v_state->>'configured')::boolean;
      v_stale := NOT v_configured;
    ELSIF v_asset = 'BTC' THEN
      SELECT COALESCE(SUM(c.balance_sats),0) INTO v_liab
      FROM public.crypto_wallets c WHERE c.asset = 'BTC';
      -- Observed = user liabilities + treasury float inventory, so
      -- headroom is exactly the float available to pay converts.
      SELECT v_liab + COALESCE(t.float_sats,0) INTO v_obs
      FROM public.btc_treasury t WHERE t.id = 1;
      v_obs := COALESCE(v_obs, v_liab);
      v_configured := true; v_stale := false;
    ELSE
      SELECT COALESCE(SUM(round(w.balance*100)::bigint),0) INTO v_liab
      FROM public.wallets w WHERE w.currency = v_asset AND w.account_id IS NULL;
      SELECT v_liab + COALESCE(f.balance_minor,0),
             COALESCE(f.configured,false)
        INTO v_obs, v_configured
      FROM public.float_accounts f
      WHERE f.rail = CASE v_asset WHEN 'USD' THEN 'paypal_usd' ELSE 'lenco_zmw' END;
      v_obs := COALESCE(v_obs, v_liab);
      v_configured := COALESCE(v_configured,false);
      v_stale := false;
    END IF;
    v_assets := v_assets || jsonb_build_array(jsonb_build_object(
      'asset', v_asset,
      'liabilities_minor', v_liab,
      'observed_minor', v_obs,
      'headroom_minor', v_obs - v_liab,
      'coverage_bps', CASE WHEN v_liab = 0 THEN NULL
        ELSE floor(v_obs::numeric * 10000 / v_liab)::bigint END,
      'stale', v_stale,
      'configured', v_configured,
      'status', CASE
        WHEN NOT v_configured THEN 'unconfigured'
        WHEN v_obs - v_liab < 0 THEN 'shortfall'
        WHEN v_stale THEN 'stale'
        ELSE 'ok' END));
  END LOOP;
  RETURN jsonb_build_object('captured_at', now(), 'assets', v_assets);
END $$;

CREATE OR REPLACE FUNCTION public.stable_capture_por_snapshot()
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_por jsonb; v_id uuid;
BEGIN
  v_por := public.stable_por();
  INSERT INTO public.stable_por_snapshots (assets)
  VALUES (v_por->'assets') RETURNING id INTO v_id;
  RETURN v_por || jsonb_build_object('snapshot_id', v_id);
END $$;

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
    OR (COALESCE((p_patch->>'pos_stable_enabled')::boolean, false) AND NOT v_row.pos_stable_enabled);
  IF v_enabling AND COALESCE((p_patch->>'ack_xpub_and_float')::boolean, false) IS NOT TRUE THEN
    RAISE EXCEPTION 'enabling requires ack_xpub_and_float: XPUB secrets configured and pools/float funded (custodial stays disabled without them)';
  END IF;
  UPDATE public.stable_config SET
    convert_enabled = COALESCE((p_patch->>'convert_enabled')::boolean, convert_enabled),
    p2p_stable_enabled = COALESCE((p_patch->>'p2p_stable_enabled')::boolean, p2p_stable_enabled),
    pos_stable_enabled = COALESCE((p_patch->>'pos_stable_enabled')::boolean, pos_stable_enabled),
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
  RETURN to_jsonb(v_row);
END $$;

-- ── 15. Money RPCs: service_role-only EXECUTE ────────────────────
DO $$
DECLARE fn text;
BEGIN
  FOREACH fn IN ARRAY ARRAY[
    'public.stable_create_quote(uuid, text, text, bigint, numeric, text, timestamptz, text)',
    'public.stable_execute_convert(uuid, uuid, numeric, text)',
    'public.stable_p2p_lock(uuid, uuid, text, bigint, text, timestamptz, text)',
    'public.stable_p2p_settle(uuid, text, text)',
    'public.stable_create_payment_intent(uuid, text, text, bigint, text, numeric, text, text, text, integer, text)',
    'public.stable_settle_payment_intent(uuid, uuid, text)',
    'public.stable_record_pool_observation(uuid, text, text, bigint, text, text)',
    'public.stable_por()',
    'public.stable_capture_por_snapshot()',
    'public.stable_update_config(uuid, jsonb)']
  LOOP
    EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM anon, authenticated, PUBLIC', fn);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', fn);
  END LOOP;
END $$;
