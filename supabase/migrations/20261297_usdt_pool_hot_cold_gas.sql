-- 20261297: admin proof-of-reserves data split (stream F, 2026-12-20).
--
-- usdt_pools.observed_balance_micro conflated hot-wallet + unswept
-- deposit-address balances, and there was no cold-wallet or gas
-- observation at all — the admin panel could show a pool total but
-- not where the money sits or whether the hot wallet can pay gas.
-- New columns are NULLABLE: NULL means "not observed yet" and must
-- render as unknown, never as zero. The watcher fills them via
-- usdt_set_pool_observation_v2; the v1 RPC stays for compatibility.
-- observed_balance_micro remains the total (hot + unswept + cold)
-- that pool gates read, so no gate behaviour changes.

ALTER TABLE public.usdt_pools
  ADD COLUMN IF NOT EXISTS hot_balance_micro bigint
    CHECK (hot_balance_micro IS NULL OR hot_balance_micro >= 0),
  ADD COLUMN IF NOT EXISTS unswept_balance_micro bigint
    CHECK (unswept_balance_micro IS NULL OR unswept_balance_micro >= 0),
  ADD COLUMN IF NOT EXISTS cold_wallet_address text,
  ADD COLUMN IF NOT EXISTS cold_balance_micro bigint
    CHECK (cold_balance_micro IS NULL OR cold_balance_micro >= 0),
  ADD COLUMN IF NOT EXISTS gas_balance_native numeric
    CHECK (gas_balance_native IS NULL OR gas_balance_native >= 0),
  ADD COLUMN IF NOT EXISTS gas_observed_at timestamptz;

-- Integration unification: stream A (20261294) created a different
-- v2 signature writing hot_observed_micro/unswept_observed_micro/
-- gas_native_balance; stream F's nullable split is the admin truth
-- (NULL = not observed). ONE v2 survives (F signature); it writes
-- BOTH column sets so sweep accounting and the admin panel agree.
-- Gas is MAJOR units (ETH/TRX/...) everywhere from here.
DROP FUNCTION IF EXISTS public.usdt_set_pool_observation_v2(
  text, text, bigint, bigint, numeric, text);
CREATE OR REPLACE FUNCTION public.usdt_set_pool_observation_v2(
  p_chain text,
  p_hot_wallet_address text,
  p_cold_wallet_address text,
  p_observed_balance_micro bigint,
  p_hot_balance_micro bigint,
  p_unswept_balance_micro bigint,
  p_cold_balance_micro bigint,
  p_gas_balance_native numeric,
  p_source text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_row public.usdt_pools%ROWTYPE;
BEGIN
  UPDATE public.usdt_pools SET
    hot_wallet_address = COALESCE(p_hot_wallet_address, hot_wallet_address),
    cold_wallet_address = COALESCE(p_cold_wallet_address, cold_wallet_address),
    observed_balance_micro = p_observed_balance_micro,
    hot_balance_micro = p_hot_balance_micro,
    unswept_balance_micro = p_unswept_balance_micro,
    cold_balance_micro = p_cold_balance_micro,
    hot_observed_micro = GREATEST(COALESCE(p_hot_balance_micro, 0), 0),
    unswept_observed_micro = GREATEST(COALESCE(p_unswept_balance_micro, 0), 0),
    gas_balance_native = p_gas_balance_native,
    gas_native_balance = COALESCE(p_gas_balance_native, gas_native_balance),
    gas_observed_at = CASE WHEN p_gas_balance_native IS NULL
      THEN gas_observed_at ELSE now() END,
    observed_at = now(), observation_source = p_source, updated_at = now()
  WHERE chain = p_chain RETURNING * INTO v_row;
  IF NOT FOUND THEN RAISE EXCEPTION 'unknown usdt chain %', p_chain; END IF;
  IF p_gas_balance_native IS NOT NULL THEN
    UPDATE public.stablecoin_gas_float
    SET observed_native = p_gas_balance_native, observed_at = now(),
        updated_at = now()
    WHERE chain = p_chain;
  END IF;
  RETURN to_jsonb(v_row);
END $$;

-- Overview now carries the split + gas so the admin dashboard can
-- compute coverage / hot share / staleness from observed data only.
CREATE OR REPLACE FUNCTION public.usdt_pool_overview()
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT jsonb_build_object(
    'config', (SELECT to_jsonb(c) FROM public.usdt_config c WHERE c.id = 1),
    'pools', COALESCE((SELECT jsonb_agg(jsonb_build_object(
        'chain', p.chain, 'family', p.family,
        'hot_wallet_address', p.hot_wallet_address,
        'cold_wallet_address', p.cold_wallet_address,
        'observed_balance_micro', p.observed_balance_micro,
        'hot_balance_micro', p.hot_balance_micro,
        'unswept_balance_micro', p.unswept_balance_micro,
        'cold_balance_micro', p.cold_balance_micro,
        'gas_balance_native', p.gas_balance_native,
        'hot_observed_micro', p.hot_observed_micro,
        'unswept_observed_micro', p.unswept_observed_micro,
        'sweep_threshold_micro', p.sweep_threshold_micro,
        'hot_target_micro', p.hot_target_micro,
        'gas_observed_at', p.gas_observed_at,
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

-- Service-role only, same as every other USDT money RPC. Verify
-- proacl after applying (REVOKE can silently no-op when the grantor
-- differs — AGENTS.md 2026-10-30).
REVOKE EXECUTE ON FUNCTION public.usdt_set_pool_observation_v2(
  text, text, text, bigint, bigint, bigint, bigint, numeric, text)
  FROM anon, authenticated, PUBLIC;
GRANT EXECUTE ON FUNCTION public.usdt_set_pool_observation_v2(
  text, text, text, bigint, bigint, bigint, bigint, numeric, text)
  TO service_role;
REVOKE EXECUTE ON FUNCTION public.usdt_pool_overview()
  FROM anon, authenticated, PUBLIC;
GRANT EXECUTE ON FUNCTION public.usdt_pool_overview() TO service_role;
