-- stablecoin_ledger_proofs.sql — stream B proofs for migration
-- 20261294. STAGING/QA ONLY. Everything runs in one transaction and
-- ROLLS BACK: config stays disabled, no pool is really funded, no
-- balance persists. Requires two existing QA auth.users rows
-- (pass -v qa_user_1=... -v qa_user_2=... to psql, or edit below).
--
-- Concurrency proof (manual, two psql sessions against staging):
--   Session A: BEGIN; SELECT stable_execute_convert(...) for a
--     quote that exactly drains pool headroom; (do not commit yet)
--   Session B: SELECT stable_execute_convert(...) for a second
--     quote against the same headroom;  -- must BLOCK on the
--     stable_config row lock, then raise pool_insufficient after A
--     commits. Over-issue = proof failure.
-- Same shape for double-spend (two quotes, one balance) and replay
-- (same idempotency key twice concurrently: one execution, second
-- returns idempotent_replay=true after the lock clears).

BEGIN;

DO $$
DECLARE
  v_u1 uuid := :'qa_user_1'::uuid;
  v_u2 uuid := :'qa_user_2'::uuid;
  v_q jsonb; v_r jsonb; v_hold jsonb; v_intent jsonb;
  v_sum bigint;
BEGIN
  -- Enable inside the proof transaction only (rolled back).
  PERFORM public.stable_update_config(NULL, jsonb_build_object(
    'convert_enabled', true, 'p2p_stable_enabled', true,
    'pos_stable_enabled', true, 'convert_fee_bps', 100,
    'ack_xpub_and_float', true));

  -- Fund observed USDC pool (proof only) + give u1 $200 wallet.
  PERFORM public.stable_record_pool_observation(
    NULL, 'USDC', 'base', 100000000, 'qa proof observation');
  INSERT INTO public.wallets (user_id, currency, balance)
  VALUES (v_u1, 'USD', 200)
  ON CONFLICT (user_id, currency) WHERE account_id IS NULL
  DO UPDATE SET balance = public.wallets.balance + 200;

  -- Quote $100 -> USDC at rate 1, 1% fee: gross 100, net 99, fee 1.
  v_q := public.stable_create_quote(v_u1, 'USD', 'USDC', 10000, 1,
    'qa', now(), 'qa-quote-0001');
  ASSERT (v_q->>'gross_to_minor')::bigint = 100000000, 'gross';
  ASSERT (v_q->>'net_to_minor')::bigint = 99000000, 'net';
  ASSERT (v_q->>'fee_to_minor')::bigint = 1000000, 'fee';

  -- Execute + replay (same key/quote returns original, no double).
  v_r := public.stable_execute_convert(v_u1, (v_q->>'id')::uuid, 1, 'qa-exec-0001');
  ASSERT (v_r->>'idempotent_replay')::boolean = false, 'first execute';
  v_r := public.stable_execute_convert(v_u1, (v_q->>'id')::uuid, 1, 'qa-exec-0001');
  ASSERT (v_r->>'idempotent_replay')::boolean = true, 'replay';
  ASSERT (SELECT balance_minor FROM public.stable_accounts
          WHERE user_id = v_u1 AND asset = 'USDC') = 99000000, 'usdc balance';

  -- Pool headroom now 0 (100 observed - 99 user - 1 revenue):
  -- a second $100 convert must refuse pool_insufficient.
  v_q := public.stable_create_quote(v_u1, 'USD', 'USDC', 10000, 1,
    'qa', now(), 'qa-quote-0002');
  BEGIN
    PERFORM public.stable_execute_convert(v_u1, (v_q->>'id')::uuid, 1, 'qa-exec-0002');
    RAISE EXCEPTION 'PROOF FAIL: over-issue convert succeeded';
  EXCEPTION WHEN OTHERS THEN
    ASSERT SQLERRM LIKE 'pool_insufficient%', 'expected pool_insufficient, got ' || SQLERRM;
  END;

  -- Slippage: quote at rate 1, execute at 1.10 (10% > 2% limit).
  v_q := public.stable_create_quote(v_u1, 'USDC', 'USD', 1000000, 1,
    'qa', now(), 'qa-quote-0003');
  BEGIN
    PERFORM public.stable_execute_convert(v_u1, (v_q->>'id')::uuid, 1.10, 'qa-exec-0003');
    RAISE EXCEPTION 'PROOF FAIL: slippage convert succeeded';
  EXCEPTION WHEN OTHERS THEN
    ASSERT SQLERRM LIKE 'slippage_exceeded%', 'expected slippage, got ' || SQLERRM;
  END;

  -- Fiat destination float gate: USDC -> ZMW with no lenco float.
  v_q := public.stable_create_quote(v_u1, 'USDC', 'ZMW', 1000000, 25,
    'qa', now(), 'qa-quote-0004');
  BEGIN
    PERFORM public.stable_execute_convert(v_u1, (v_q->>'id')::uuid, 25, 'qa-exec-0004');
    RAISE EXCEPTION 'PROOF FAIL: unfunded fiat convert succeeded';
  EXCEPTION WHEN OTHERS THEN
    ASSERT SQLERRM LIKE 'float_insufficient%', 'expected float, got ' || SQLERRM;
  END;

  -- P2P escrow: lock 50 USDC, release to u2 net of 0.5% fee.
  v_hold := public.stable_p2p_lock(v_u1, v_u2, 'USDC', 50000000,
    'qa-order-1', now() + interval '1 hour', 'qa-lock-0001');
  v_r := public.stable_p2p_settle((v_hold->>'id')::uuid, 'release', 'qa-settle-01');
  ASSERT (v_r->>'fee_minor')::bigint = 250000, 'p2p fee';
  ASSERT (SELECT balance_minor FROM public.stable_accounts
          WHERE user_id = v_u2 AND asset = 'USDC') = 49750000, 'buyer net';
  -- Double-settle under a fresh key refuses.
  BEGIN
    PERFORM public.stable_p2p_settle((v_hold->>'id')::uuid, 'refund', 'qa-settle-02');
    RAISE EXCEPTION 'PROOF FAIL: double settle succeeded';
  EXCEPTION WHEN OTHERS THEN
    ASSERT SQLERRM LIKE 'hold_settled%', 'expected hold_settled, got ' || SQLERRM;
  END;

  -- POS intent: u2 merchant, K250 price, pay USDC seller-pays 2.5%.
  v_intent := public.stable_create_payment_intent(v_u2, 'pos', 'ZMW',
    25000, 'USDC', 0.04, 'qa', 'seller', 'qa-pos-1', 900, 'qa-intent-01');
  ASSERT (v_intent->>'gross_pay_minor')::bigint = 10000000, 'intent gross';
  ASSERT (v_intent->>'merchant_receives_minor')::bigint = 9750000, 'intent net';
  PERFORM public.stable_settle_payment_intent(
    (v_intent->>'id')::uuid, v_u1, 'qa-intent-pay-1');

  -- Every journal balances per asset.
  SELECT COUNT(*) INTO v_sum FROM (
    SELECT journal_id FROM public.stable_ledger_entries
    GROUP BY journal_id, asset HAVING SUM(amount_minor) <> 0
  ) bad;
  ASSERT v_sum = 0, 'unbalanced journals exist';

  -- PoR snapshot is aggregate-only and shows USDC headroom.
  v_r := public.stable_capture_por_snapshot();
  ASSERT jsonb_array_length(v_r->'assets') = 5, 'por assets';

  RAISE NOTICE 'stablecoin ledger proofs: ALL PASS (rolling back)';
END $$;

ROLLBACK;
