-- p2p_global_proofs.sql — staging/QA proofs for 20261310.
-- Self-rolling-back: run AFTER applying the migration on staging with
-- two QA users (T2 seller with P2P BTC, T1+ buyer) substituted below.
-- Every block RAISEs on failure; success prints PASS lines, then the
-- outer ROLLBACK discards everything. Never run against production
-- with real users. Two-session concurrency protocol at the end.
BEGIN;
-- \set seller '00000000-0000-0000-0000-000000000001'
-- \set buyer  '00000000-0000-0000-0000-000000000002'

-- 1. Registry honesty: only ZM enabled, global rails disabled.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.p2p_countries WHERE enabled AND iso2 <> 'ZM') THEN
    RAISE EXCEPTION 'FAIL: non-ZM country enabled by seed';
  END IF;
  IF EXISTS (SELECT 1 FROM public.p2p_payment_rails
             WHERE enabled AND country_iso2 <> 'ZM') THEN
    RAISE EXCEPTION 'FAIL: global rail enabled by seed';
  END IF;
  IF (SELECT count(*) FROM public.p2p_payment_rails WHERE enabled) <> 4 THEN
    RAISE EXCEPTION 'FAIL: expected exactly 4 enabled Zambia rails';
  END IF;
  RAISE NOTICE 'PASS registry honesty';
END $$;

-- 2. No seeded liquidity.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.p2p_ads WHERE created_at > now() - interval '1 minute'
             AND owner_id IS NULL) THEN
    RAISE EXCEPTION 'FAIL: seeded ad';
  END IF;
  RAISE NOTICE 'PASS no seeded ads (manual count check in report)';
END $$;

-- 3. ACLs: anon/authenticated cannot execute money RPCs; RLS on.
DO $$
DECLARE r RECORD;
BEGIN
  FOR r IN SELECT p.oid::regprocedure::text AS sig FROM pg_proc p
           JOIN pg_namespace n ON n.oid = p.pronamespace
           WHERE n.nspname='public' AND p.proname LIKE 'p2p_global_%'
  LOOP
    IF has_function_privilege('anon', r.sig, 'EXECUTE')
       OR has_function_privilege('authenticated', r.sig, 'EXECUTE') THEN
      RAISE EXCEPTION 'FAIL: client EXECUTE on %', r.sig;
    END IF;
    IF NOT has_function_privilege('service_role', r.sig, 'EXECUTE') THEN
      RAISE EXCEPTION 'FAIL: service_role cannot EXECUTE %', r.sig;
    END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
             WHERE n.nspname='public' AND c.relname LIKE 'p2p_%'
               AND c.relkind='r' AND NOT c.relrowsecurity
               AND c.relname IN ('p2p_countries','p2p_currencies',
                 'p2p_payment_rails','p2p_fee_schedule',
                 'p2p_kyc_limit_schedule','p2p_merchant_profiles',
                 'p2p_ratings','p2p_dispute_appeals','p2p_fraud_holds',
                 'p2p_partial_releases','p2p_idempotency_keys')) THEN
    RAISE EXCEPTION 'FAIL: RLS off on a global table';
  END IF;
  RAISE NOTICE 'PASS ACLs + RLS';
END $$;

-- 4. Disabled rail / country refusals (no QA users needed: refusal
--    happens before any balance read for payment methods).
DO $$
BEGIN
  BEGIN
    PERFORM public.p2p_global_create_payment_method(
      gen_random_uuid(), 'eu_sepa', 'DE89370400440532013000', 'QA User');
    RAISE EXCEPTION 'FAIL: disabled SEPA rail accepted';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE 'rail_not_enabled%' THEN RAISE; END IF;
  END BEGIN;
  RAISE NOTICE 'PASS disabled rail refusal';
END $$;

-- 5. Manual QA-user flow (uncomment with real QA ids on staging):
--   a. seller posts sell ad (zm_mtn_momo) -> remaining = total
--   b. buyer creates order twice with same idempotency key ->
--      second is idempotent_replay, escrow locked once
--   c. same key different amount -> idempotency_conflict
--   d. buyer mark_paid; seller partial release 40% -> status
--      partially_released, buyer credited net of 50bps on 40%
--   e. seller release remainder -> completed; second release ->
--      invalid_state (double-settle refused)
--   f. cancel a paid order -> invalid_state; cancel unpaid ->
--      refund, ad remaining restored
--   g. expire: backdate expires_at on unpaid order, run
--      p2p_global_expire_orders() -> expired_unpaid + refund
--   h. rate completed order twice -> second already_rated;
--      p2p_merchant_stats completion_bps/avg_stars update
--   i. dispute -> admin rule -> appeal within 72h -> hold placed;
--      decide overturned -> hold forfeited to loser; second appeal
--      -> appeal_exists
--   j. fraud hold place/resolve released + forfeited; double
--      resolve -> hold_settled
--   k. velocity: 6th open order -> too_many_open_orders;
--      6th same-pair order/day -> velocity_cap
--   l. USDT ad while stable_config.p2p_stable_enabled=false ->
--      not_enabled; USDC order likewise
--   m. RLS cross-user: as buyer JWT, SELECT seller payment methods /
--      fraud holds / idempotency keys -> 0 rows
--
-- Two-session concurrency: session A BEGIN; SELECT ... FROM p2p_ads
-- WHERE id=<ad> FOR UPDATE; session B p2p_global_create_order on the
-- same ad must block, then succeed/refuse on remaining — never
-- over-lock beyond remaining_amount_minor or seller available.
ROLLBACK;
