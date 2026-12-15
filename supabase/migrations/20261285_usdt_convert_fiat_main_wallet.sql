-- 20261285: fix usdt_execute_convert fiat legs (integration M QA,
-- 2026-12-15). The QA ledger proof caught 42P10 live: wallets has
-- no plain (user_id, currency) unique constraint — uniqueness is
-- the partial index wallets_main_currency_uq (account_id IS NULL),
-- sub-account wallets key on (account_id, currency). The fiat
-- credit now targets the main wallet via the partial index, and
-- the fiat debit is scoped to the main wallet so a convert can
-- never debit sub-account balances. CREATE OR REPLACE preserves
-- the service_role-only EXECUTE ACL from 20261284.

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
    WHERE w.user_id = p_user_id AND w.currency = p_from_asset AND w.account_id IS NULL FOR UPDATE;
    IF v_fiat IS NULL OR v_fiat < p_from_minor::numeric / 100 THEN
      RAISE EXCEPTION 'insufficient % balance', lower(p_from_asset);
    END IF;
    UPDATE public.wallets
    SET balance = balance - p_from_minor::numeric / 100, updated_at = now()
    WHERE user_id = p_user_id AND currency = p_from_asset AND account_id IS NULL;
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
    ON CONFLICT (user_id, currency) WHERE account_id IS NULL DO UPDATE SET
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
