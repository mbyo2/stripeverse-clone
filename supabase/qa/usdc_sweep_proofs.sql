-- usdc_sweep_proofs.sql — post-apply proofs for
-- 20261299_usdc_watcher_sweep.sql (USDC EVM loop + offline-sign queue).
--
-- HOW TO RUN: after applying 20261299 to paymentgetway, run each
-- block in the Supabase SQL editor (one Run per block). Substitute:
--   QA_USER  = a disposable QA auth.users id (KYC-verified, unfrozen)
--   QA_ADMIN = a disposable QA super_admin auth.users id
-- Every mutating block rolls itself back; nothing persists. Purge
-- QA users to zero afterwards as usual.
--
-- NOT RUN by stream B (no deploy in that task): these are the
-- binding live proofs for whoever applies the migration. Static
-- pins live in tests/stablecoin/usdcSweep.test.ts.

-- P1. Flags OFF + USDC pools seeded unconfigured.
-- EXPECT: both flags false; 5 USDC pools, configured=false.
SELECT usdc_deposits_enabled, usdc_withdrawals_enabled
FROM public.stable_config WHERE id = 1;
SELECT asset, chain, configured, observed_minor
FROM public.stable_asset_pools WHERE asset = 'USDC' ORDER BY chain;

-- P2. Function ACLs: anon/authenticated must NOT execute money RPCs.
-- EXPECT: every row false (REVOKE can silently no-op — this is the
-- check that matters, not the DDL).
SELECT fn,
  has_function_privilege('anon', fn, 'EXECUTE') AS anon_exec,
  has_function_privilege('authenticated', fn, 'EXECUTE') AS auth_exec,
  has_function_privilege('service_role', fn, 'EXECUTE') AS svc_exec
FROM unnest(ARRAY[
  'public.usdt_record_deposit(uuid,text,text,text,integer,text,numeric,bigint,integer,integer,bigint,text,text)',
  'public.usdt_credit_deposit(uuid)',
  'public.usdt_reserve_withdrawal(uuid,text,text,bigint,text,text)',
  'public.stable_sweep_create(uuid,text,text,text,text,text,bigint,uuid,integer,text,text,text)',
  'public.stable_sweep_approve(uuid,uuid,numeric)',
  'public.stable_sweep_attach_unsigned(uuid,uuid,jsonb,text,text,text,bigint,bigint,numeric,timestamptz)',
  'public.stable_sweep_record_broadcast(uuid,uuid,text)',
  'public.stable_sweep_settle(uuid,uuid,jsonb,numeric)',
  'public.stable_sweep_abandon(uuid,uuid,text,text)',
  'public.stable_admin_set_pool(uuid,text,text,text,text,bigint,bigint,bigint)',
  'public.stable_usdc_overview()'
]) AS fn;

-- P3. USDC-Tron record is refused; BSC decimals mismatch is refused.
-- EXPECT: two NOTICEs 'refused as expected', no rows written.
DO $$
BEGIN
  BEGIN
    PERFORM public.usdt_record_deposit(
      'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'tron',
      'TAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      repeat('ab', 32), 0, 'TBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB',
      1000000, 1000000, 19, 19, 1, NULL, 'USDC');
    RAISE EXCEPTION 'P3 FAIL: USDC-Tron deposit was recorded';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM LIKE 'P3 FAIL%' THEN RAISE; END IF;
    RAISE NOTICE 'P3a refused as expected: %', SQLERRM;
  END;
  BEGIN
    -- 1.5 USDC on BSC is 1.5e18 base units; claiming 1.5e6 micro
    -- against 1.5e6 base units must refuse (18dp registry).
    PERFORM public.usdt_record_deposit(
      'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'bsc',
      '0x1111111111111111111111111111111111111111',
      '0x' || repeat('cd', 32), 0,
      '0x2222222222222222222222222222222222222222',
      1500000, 1500000, 15, 15, 1, NULL, 'USDC');
    RAISE EXCEPTION 'P3 FAIL: BSC decimals mismatch was recorded';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM LIKE 'P3 FAIL%' THEN RAISE; END IF;
    RAISE NOTICE 'P3b refused as expected: %', SQLERRM;
  END;
END $$;

-- P4. Legacy unverified sweep paths are retired.
-- EXPECT: NOTICE 'refused as expected'.
DO $$
BEGIN
  BEGIN
    PERFORM public.stablecoin_plan_sweep(
      'base', 'USDC',
      '0x1111111111111111111111111111111111111111',
      '0x3333333333333333333333333333333333333333',
      1000000, 0.001, 'qa-legacy-plan-0001', NULL);
    RAISE EXCEPTION 'P4 FAIL: legacy plan_sweep still works';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM LIKE 'P4 FAIL%' THEN RAISE; END IF;
    RAISE NOTICE 'P4 refused as expected: %', SQLERRM;
  END;
END $$;

-- P5. Full queue flow in one self-rolling-back block. Prerequisites:
-- QA_ADMIN is super_admin; QA_USER has an EVM deposit address row on
-- base. Sets USDC base hot/cold + fresh gas float, then:
-- create -> approve -> attach (fingerprint computed in SQL) ->
-- broadcast -> settle; asserts each status; rolls back.
-- EXPECT: NOTICE 'P5 queue flow ok (rolled back)'.
DO $$
DECLARE
  v_admin uuid := 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'; -- QA_ADMIN
  v_from text;
  v_sweep uuid;
  v_canonical text := 'bmaglass-unsigned-v1|USDC|base|8453|qa-proof';
  v_fp text := encode(
    extensions.digest(convert_to(v_canonical, 'UTF8'), 'sha256'), 'hex');
  v_status text;
BEGIN
  BEGIN
    SELECT a.address INTO v_from FROM public.usdt_deposit_addresses a
    WHERE a.chain = 'base' AND a.family = 'evm' LIMIT 1;
    IF v_from IS NULL THEN
      RAISE EXCEPTION 'P5 SKIP: no EVM deposit address fixture';
    END IF;
    PERFORM public.stable_admin_set_pool(v_admin, 'USDC', 'base',
      '0x3333333333333333333333333333333333333333',
      '0x4444444444444444444444444444444444444444', 100000, NULL, NULL);
    UPDATE public.stablecoin_gas_float
    SET observed_native = 1, reserved_native = 0, observed_at = now()
    WHERE chain = 'base';
    SELECT (public.stable_sweep_create(v_admin, 'deposit_to_hot',
      'USDC', 'base', v_from,
      '0x3333333333333333333333333333333333333333', 25000000,
      NULL, NULL, NULL, 'qa-usdc-sweep-0001', 'proof')->>'id')::uuid
      INTO v_sweep;
    PERFORM public.stable_sweep_approve(v_admin, v_sweep, 0.001);
    PERFORM public.stable_sweep_attach_unsigned(v_admin, v_sweep,
      jsonb_build_object('asset', 'USDC', 'chainId', 'base',
        'fromAddress', v_from,
        'toAddress', '0x3333333333333333333333333333333333333333',
        'amountMicro', '25000000'),
      v_canonical, v_fp, '0x' || repeat('ef', 32),
      0, 65000, 2000000000, now() + interval '1 day');
    PERFORM public.stable_sweep_record_broadcast(
      v_admin, v_sweep, '0x' || repeat('12', 32));
    PERFORM public.stable_sweep_settle(v_admin, v_sweep,
      jsonb_build_object('matched', true, 'reason', 'qa proof'), 0.0009);
    SELECT s.status INTO v_status FROM public.stablecoin_sweeps s
    WHERE s.id = v_sweep;
    IF v_status <> 'confirmed' THEN
      RAISE EXCEPTION 'P5 FAIL: final status %', v_status;
    END IF;
    RAISE EXCEPTION 'P5_ROLLBACK';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM = 'P5_ROLLBACK' THEN
      RAISE NOTICE 'P5 queue flow ok (rolled back)';
    ELSE
      RAISE;
    END IF;
  END;
END $$;

-- P6. Watcher cursor PK is (chain, asset); queue tables RLS on.
-- EXPECT: pkey columns chain,asset; relrowsecurity true x3.
SELECT a.attname FROM pg_index i
JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
WHERE i.indrelid = 'public.usdt_watcher_state'::regclass AND i.indisprimary;
SELECT relname, relrowsecurity FROM pg_class
WHERE relname IN ('stablecoin_sweeps','stablecoin_gas_float',
                  'usdt_watcher_state');
