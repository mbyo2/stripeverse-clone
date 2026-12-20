-- 20261292 — Send safety on EVERY money-out rail (world-release fix
-- wave B; audit 01-security P0-3 / 03-bitcoin D2).
--
-- Before this migration the withdrawal allowlist (24h cooling-off)
-- and the authenticator step-up were enforced only by a BEFORE
-- INSERT trigger on btc_withdrawals (20261260). Lightning/LNURL
-- sends, USDT withdrawals, PayPal payouts and bank payouts bypassed
-- both controls entirely, although Security Settings / Transparency
-- copy promises them without a rail carve-out.
--
-- Design (minimal, fail-closed, trigger-backstopped like 20261260):
--   * One shared SECURITY DEFINER enforcer,
--     _bmg_enforce_send_safety(user, rail, destination, amount_units),
--     called by BEFORE INSERT triggers on lightning_payments
--     (outbound only), usdt_withdrawals, paypal_withdrawals and
--     bank_withdrawals — and by the existing btc_withdrawals trigger,
--     whose function now delegates to it. Triggers fire inside the
--     reserving transaction, so a refused send reserves nothing and
--     an idempotent replay (no new row) never re-gates.
--   * authorize_send / get_send_safety_status gain p_rail (default
--     'btc', so existing callers are unchanged). Amounts are in the
--     rail's native unit: sats (btc/lightning/lnurl), micro-USDT
--     (usdt), cents of the payout currency (paypal), ngwee (bank).
--     send_authorizations.amount_sats stores that unit; the new rail
--     column scopes each authorization to one rail.
--   * Step-up thresholds per rail live on security_policy. Defaults
--     are all ≈ the existing 100,000-sat threshold at launch prices
--     ($100 / K2,700); the operator tunes them, no FX math in code.
--   * Destination semantics (what the allowlist lists and what an
--     authorization binds to):
--       btc       the on-chain address (unchanged)
--       lightning 'ln:' || payment_hash — a raw bolt11 invoice has
--                 no stable payee identifier, so an allowlist user
--                 effectively cannot pay raw invoices (fail-closed,
--                 matching the "only listed destinations" promise);
--                 step-up still binds to the exact invoice+amount.
--       lnurl     the Lightning address / LNURL input as entered
--                 (case-insensitive) — stable and listable. Carried
--                 on the row via lightning_payments.send_destination,
--                 set by btc_reserve_lightning_send's new parameter.
--       usdt      the destination address
--       paypal    the recipient email (case-insensitive)
--       bank      'bank:' || bank_account_id (the client only ever
--                 sees the account masked; the id is stable/listable)
--
-- House rules: additive columns; explicit REVOKEs after every
-- DROP+CREATE (default privileges grant EXECUTE to anon/authenticated
-- — verify proacl after deploy, silent-REVOKE lesson); cross-table
-- checks inside SECURITY DEFINER functions only; no new tables, so
-- no new table GRANTs. Deploy BEFORE the updated lightning-service
-- (it passes p_send_destination) and client; the triggers alone
-- already close the bypass for ungated callers.

-- ── Policy: per-rail step-up thresholds ──────────────────────────
ALTER TABLE public.security_policy
  ADD COLUMN IF NOT EXISTS step_up_threshold_usdt_micro bigint NOT NULL DEFAULT 100000000,
  ADD COLUMN IF NOT EXISTS step_up_threshold_fiat_cents bigint NOT NULL DEFAULT 10000,
  ADD COLUMN IF NOT EXISTS step_up_threshold_zmw_ngwee bigint NOT NULL DEFAULT 270000;

-- ── Authorizations are scoped to a rail ──────────────────────────
ALTER TABLE public.send_authorizations
  ADD COLUMN IF NOT EXISTS rail text NOT NULL DEFAULT 'btc';
CREATE INDEX IF NOT EXISTS idx_send_authorizations_rail_lookup
  ON public.send_authorizations (user_id, rail, destination, amount_sats, consumed_at);
COMMENT ON COLUMN public.send_authorizations.amount_sats IS
  'Amount in the rail native unit: sats (btc/lightning/lnurl), micro-USDT (usdt), cents (paypal), ngwee (bank).';
COMMENT ON COLUMN public.send_authorizations.rail IS
  'btc | lightning | lnurl | usdt | paypal | bank';

-- ── Lightning rows carry their safety destination ────────────────
ALTER TABLE public.lightning_payments
  ADD COLUMN IF NOT EXISTS send_destination text;
COMMENT ON COLUMN public.lightning_payments.send_destination IS
  'Send-safety destination for outbound rows: ln:<payment_hash> for raw invoices, the Lightning address/LNURL input for lnurl_pay. NULL = derive ln:<payment_hash>.';

-- ── Threshold helper (no client EXECUTE) ─────────────────────────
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
           WHEN 'paypal' THEN sp.step_up_threshold_fiat_cents
           WHEN 'bank' THEN sp.step_up_threshold_zmw_ngwee
           ELSE sp.step_up_threshold_sats
         END
    INTO v_threshold
    FROM public.security_policy sp WHERE sp.id = 1;
  -- Fail closed with the compiled defaults if the policy row is gone.
  RETURN coalesce(v_threshold, CASE p_rail
    WHEN 'usdt' THEN 100000000
    WHEN 'paypal' THEN 10000
    WHEN 'bank' THEN 270000
    ELSE 100000
  END);
END;
$$;
REVOKE ALL ON FUNCTION public._bmg_step_up_threshold(text) FROM PUBLIC, anon, authenticated;

-- ── Shared enforcer (no client EXECUTE) ──────────────────────────
-- Raises with plain-language copy on refusal; consumes the matching
-- single-use authorization when step-up applies. Identical rules to
-- the 20261260 btc_withdrawals trigger, generalised by rail.
CREATE OR REPLACE FUNCTION public._bmg_enforce_send_safety(
  p_user_id uuid,
  p_rail text,
  p_destination text,
  p_amount_units bigint
)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_enabled boolean := false;
  v_active_from timestamptz;
  v_threshold bigint;
  v_totp boolean := false;
  v_auth_id uuid;
  v_dest text := btrim(coalesce(p_destination, ''));
  v_ci boolean := p_rail IN ('lnurl', 'paypal');
BEGIN
  IF v_dest = '' THEN
    RAISE EXCEPTION 'This withdrawal has no destination to safety-check.';
  END IF;

  SELECT uss.allowlist_enabled INTO v_enabled
    FROM public.user_security_settings uss WHERE uss.user_id = p_user_id;
  IF coalesce(v_enabled, false) THEN
    SELECT wa.active_from INTO v_active_from
      FROM public.withdrawal_allowlist wa
     WHERE wa.user_id = p_user_id
       AND (wa.address = v_dest OR (v_ci AND lower(wa.address) = lower(v_dest)))
     ORDER BY wa.active_from ASC
     LIMIT 1;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'This destination is not on your withdrawal allowlist. Add it in Security Settings first.';
    END IF;
    IF v_active_from > now() THEN
      RAISE EXCEPTION 'This destination is still in its safety waiting period and unlocks at %.', v_active_from;
    END IF;
  END IF;

  v_threshold := public._bmg_step_up_threshold(p_rail);
  SELECT coalesce(tfa.enabled, false) INTO v_totp
    FROM public.two_factor_auth tfa WHERE tfa.user_id = p_user_id;
  IF coalesce(v_totp, false) AND coalesce(p_amount_units, 0) >= v_threshold THEN
    SELECT sa.id INTO v_auth_id
      FROM public.send_authorizations sa
     WHERE sa.user_id = p_user_id
       AND sa.rail = p_rail
       AND (sa.destination = v_dest OR (v_ci AND lower(sa.destination) = lower(v_dest)))
       AND sa.amount_sats = p_amount_units
       AND sa.consumed_at IS NULL
       AND sa.expires_at > now()
     ORDER BY sa.created_at
     LIMIT 1
       FOR UPDATE SKIP LOCKED;
    IF v_auth_id IS NULL THEN
      RAISE EXCEPTION 'This withdrawal needs a one-time authenticator confirmation first. Confirm it in the app, then try again.';
    END IF;
    UPDATE public.send_authorizations SET consumed_at = now() WHERE id = v_auth_id;
  END IF;
END;
$$;
REVOKE ALL ON FUNCTION public._bmg_enforce_send_safety(uuid, text, text, bigint)
  FROM PUBLIC, anon, authenticated;

-- ── Trigger functions per rail ───────────────────────────────────
-- btc_withdrawals: same trigger, body now delegates to the enforcer.
CREATE OR REPLACE FUNCTION public.enforce_send_safety()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  PERFORM public._bmg_enforce_send_safety(NEW.user_id, 'btc', NEW.to_address, NEW.amount_sats);
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.enforce_send_safety() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS trg_enforce_send_safety ON public.btc_withdrawals;
CREATE TRIGGER trg_enforce_send_safety
  BEFORE INSERT ON public.btc_withdrawals
  FOR EACH ROW EXECUTE FUNCTION public.enforce_send_safety();

CREATE OR REPLACE FUNCTION public.enforce_send_safety_lightning()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_dest text := coalesce(NEW.send_destination, 'ln:' || coalesce(NEW.payment_hash, ''));
  v_rail text := CASE WHEN v_dest LIKE 'ln:%' THEN 'lightning' ELSE 'lnurl' END;
BEGIN
  PERFORM public._bmg_enforce_send_safety(NEW.user_id, v_rail, v_dest, NEW.amount_sats);
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.enforce_send_safety_lightning() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS trg_enforce_send_safety_lightning ON public.lightning_payments;
CREATE TRIGGER trg_enforce_send_safety_lightning
  BEFORE INSERT ON public.lightning_payments
  FOR EACH ROW WHEN (NEW.direction = 'outbound')
  EXECUTE FUNCTION public.enforce_send_safety_lightning();

CREATE OR REPLACE FUNCTION public.enforce_send_safety_usdt()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  PERFORM public._bmg_enforce_send_safety(NEW.user_id, 'usdt', NEW.to_address, NEW.amount_micro);
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.enforce_send_safety_usdt() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS trg_enforce_send_safety_usdt ON public.usdt_withdrawals;
CREATE TRIGGER trg_enforce_send_safety_usdt
  BEFORE INSERT ON public.usdt_withdrawals
  FOR EACH ROW EXECUTE FUNCTION public.enforce_send_safety_usdt();

CREATE OR REPLACE FUNCTION public.enforce_send_safety_paypal()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  PERFORM public._bmg_enforce_send_safety(
    NEW.user_id, 'paypal', NEW.recipient_email, round(NEW.amount * 100)::bigint);
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.enforce_send_safety_paypal() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS trg_enforce_send_safety_paypal ON public.paypal_withdrawals;
CREATE TRIGGER trg_enforce_send_safety_paypal
  BEFORE INSERT ON public.paypal_withdrawals
  FOR EACH ROW EXECUTE FUNCTION public.enforce_send_safety_paypal();

CREATE OR REPLACE FUNCTION public.enforce_send_safety_bank()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  PERFORM public._bmg_enforce_send_safety(
    NEW.user_id, 'bank',
    'bank:' || coalesce(NEW.bank_account_id::text, ''),
    round(NEW.amount * 100)::bigint);
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.enforce_send_safety_bank() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS trg_enforce_send_safety_bank ON public.bank_withdrawals;
CREATE TRIGGER trg_enforce_send_safety_bank
  BEFORE INSERT ON public.bank_withdrawals
  FOR EACH ROW EXECUTE FUNCTION public.enforce_send_safety_bank();

-- ── authorize_send / status: rail-aware (default 'btc') ──────────
-- DROP + CREATE: adding a defaulted parameter via CREATE OR REPLACE
-- would leave two overloads and make named-arg calls ambiguous.
DROP FUNCTION IF EXISTS public.get_send_safety_status(text, bigint);
CREATE FUNCTION public.get_send_safety_status(
  p_destination text,
  p_amount_sats bigint,
  p_rail text DEFAULT 'btc'
)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_enabled boolean := false;
  v_row public.withdrawal_allowlist%ROWTYPE;
  v_threshold bigint;
  v_totp boolean := false;
  v_address_status text := 'not_required';
  v_ci boolean := p_rail IN ('lnurl', 'paypal');
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Not signed in';
  END IF;
  SELECT uss.allowlist_enabled INTO v_enabled
    FROM public.user_security_settings uss WHERE uss.user_id = v_uid;
  v_enabled := coalesce(v_enabled, false);
  IF v_enabled THEN
    SELECT wa.* INTO v_row FROM public.withdrawal_allowlist wa
      WHERE wa.user_id = v_uid
        AND (wa.address = btrim(coalesce(p_destination, ''))
             OR (v_ci AND lower(wa.address) = lower(btrim(coalesce(p_destination, '')))))
      ORDER BY wa.active_from ASC
      LIMIT 1;
    IF NOT FOUND THEN
      v_address_status := 'not_listed';
    ELSIF v_row.active_from > now() THEN
      v_address_status := 'cooling_off';
    ELSE
      v_address_status := 'ok';
    END IF;
  END IF;
  v_threshold := public._bmg_step_up_threshold(coalesce(p_rail, 'btc'));
  SELECT coalesce(tfa.enabled, false) INTO v_totp
    FROM public.two_factor_auth tfa WHERE tfa.user_id = v_uid;
  RETURN jsonb_build_object(
    'allowlist_enabled', v_enabled,
    'address_status', v_address_status,
    'active_from', CASE WHEN v_row.id IS NULL THEN NULL ELSE v_row.active_from END,
    'totp_enrolled', coalesce(v_totp, false),
    'threshold_sats', v_threshold,
    'step_up_required', coalesce(v_totp, false)
      AND coalesce(p_amount_sats, 0) >= v_threshold
  );
END;
$$;
REVOKE ALL ON FUNCTION public.get_send_safety_status(text, bigint, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_send_safety_status(text, bigint, text) TO authenticated;

DROP FUNCTION IF EXISTS public.authorize_send(text, bigint, text);
CREATE FUNCTION public.authorize_send(
  p_destination text,
  p_amount_sats bigint,
  p_totp_code text DEFAULT NULL,
  p_rail text DEFAULT 'btc'
)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_dest text := btrim(coalesce(p_destination, ''));
  v_rail text := coalesce(nullif(btrim(coalesce(p_rail, '')), ''), 'btc');
  v_status jsonb;
  v_secret text;
  v_auth_id uuid;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Not signed in';
  END IF;
  IF v_rail NOT IN ('btc', 'lightning', 'lnurl', 'usdt', 'paypal', 'bank') THEN
    RETURN jsonb_build_object('ok', false, 'code', 'INVALID_REQUEST',
      'message', 'Unknown withdrawal type.');
  END IF;
  IF v_dest = '' OR coalesce(p_amount_sats, 0) <= 0 THEN
    RETURN jsonb_build_object('ok', false, 'code', 'INVALID_REQUEST',
      'message', 'Enter a destination and an amount first.');
  END IF;

  v_status := public.get_send_safety_status(v_dest, p_amount_sats, v_rail);

  IF (v_status ->> 'address_status') = 'not_listed' THEN
    RETURN jsonb_build_object('ok', false, 'code', 'ADDRESS_NOT_ALLOWLISTED',
      'message', 'Your withdrawal allowlist is on, and this destination is not on it. Add it in Security Settings — new destinations unlock after the safety waiting period.');
  END IF;
  IF (v_status ->> 'address_status') = 'cooling_off' THEN
    RETURN jsonb_build_object('ok', false, 'code', 'ADDRESS_COOLING_OFF',
      'message', 'This destination is still in its safety waiting period. New allowlist destinations unlock 24 hours after they are added.',
      'active_from', v_status ->> 'active_from');
  END IF;

  IF (v_status ->> 'step_up_required')::boolean THEN
    IF p_totp_code IS NULL OR btrim(p_totp_code) = '' THEN
      RETURN jsonb_build_object('ok', false, 'code', 'STEP_UP_REQUIRED',
        'message', 'This amount needs your authenticator code to continue.');
    END IF;
    IF EXISTS (SELECT 1 FROM public.used_totp_tokens utt
               WHERE utt.user_id = v_uid AND utt.token = p_totp_code) THEN
      RETURN jsonb_build_object('ok', false, 'code', 'STEP_UP_INVALID',
        'message', 'That authenticator code has already been used. Wait for a fresh code and try again.');
    END IF;
    SELECT tfa.secret INTO v_secret FROM public.two_factor_auth tfa
      WHERE tfa.user_id = v_uid AND tfa.enabled = true;
    IF v_secret IS NULL OR NOT public._bmg_totp_matches(v_secret, p_totp_code) THEN
      RETURN jsonb_build_object('ok', false, 'code', 'STEP_UP_INVALID',
        'message', 'That authenticator code did not match. Check the code and try again.');
    END IF;
    INSERT INTO public.used_totp_tokens (user_id, token) VALUES (v_uid, p_totp_code);
    INSERT INTO public.send_authorizations (user_id, destination, amount_sats, rail, expires_at)
    VALUES (v_uid, v_dest, p_amount_sats, v_rail, now() + interval '5 minutes')
    RETURNING id INTO v_auth_id;
    INSERT INTO public.security_events (user_id, event_type, event_data)
    VALUES (v_uid, 'send_step_up_verified',
            jsonb_build_object('destination', v_dest, 'amount_sats', p_amount_sats, 'rail', v_rail));
    RETURN jsonb_build_object('ok', true, 'step_up_verified', true,
                              'authorization_id', v_auth_id);
  END IF;

  RETURN jsonb_build_object('ok', true, 'step_up_verified', false);
END;
$$;
REVOKE ALL ON FUNCTION public.authorize_send(text, bigint, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.authorize_send(text, bigint, text, text) TO authenticated;

-- ── btc_reserve_lightning_send: carry send_destination ───────────
-- Restated verbatim from 20261252 (the latest definition) plus the
-- p_send_destination parameter; DROP + CREATE because the signature
-- changes, ACLs re-asserted explicitly (service_role only).
DROP FUNCTION IF EXISTS public.btc_reserve_lightning_send(UUID, TEXT, TEXT, BIGINT, TEXT, BIGINT);
CREATE FUNCTION public.btc_reserve_lightning_send(
  p_user_id UUID,
  p_bolt11 TEXT,
  p_payment_hash TEXT,
  p_amount_sats BIGINT,
  p_idempotency_key TEXT,
  p_max_daily_sats BIGINT DEFAULT NULL,
  p_send_destination TEXT DEFAULT NULL
)
RETURNS TABLE(payment_id UUID, status TEXT, amount_sats BIGINT, replayed BOOLEAN)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_existing public.lightning_payments%ROWTYPE;
  v_sent_today BIGINT;
  v_id UUID;
BEGIN
  IF p_amount_sats IS NULL OR p_amount_sats <= 0 THEN
    RAISE EXCEPTION 'Amount must be positive';
  END IF;
  IF p_idempotency_key IS NULL OR length(trim(p_idempotency_key)) = 0 THEN
    RAISE EXCEPTION 'An idempotency key is required';
  END IF;
  IF p_payment_hash IS NULL OR length(trim(p_payment_hash)) = 0 THEN
    RAISE EXCEPTION 'A payment hash is required';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('btc_ln_send:' || p_user_id::text));

  SELECT lp.* INTO v_existing
  FROM public.lightning_payments lp
  WHERE lp.idempotency_key = p_idempotency_key;
  IF v_existing.id IS NOT NULL THEN
    IF v_existing.user_id <> p_user_id THEN
      RAISE EXCEPTION 'Idempotency key already used';
    END IF;
    payment_id := v_existing.id; status := v_existing.status;
    amount_sats := v_existing.amount_sats; replayed := TRUE;
    RETURN NEXT;
    RETURN;
  END IF;

  SELECT lp.* INTO v_existing
  FROM public.lightning_payments lp
  WHERE lp.user_id = p_user_id
    AND lp.direction = 'outbound'
    AND lp.payment_hash = p_payment_hash
    AND lp.status IN ('processing', 'paid', 'awaiting_rebalance')
  ORDER BY lp.created_at ASC
  LIMIT 1;
  IF v_existing.id IS NOT NULL THEN
    payment_id := v_existing.id; status := v_existing.status;
    amount_sats := v_existing.amount_sats; replayed := TRUE;
    RETURN NEXT;
    RETURN;
  END IF;

  IF p_max_daily_sats IS NOT NULL THEN
    SELECT COALESCE(sum(lp.amount_sats), 0) INTO v_sent_today
    FROM public.lightning_payments lp
    WHERE lp.user_id = p_user_id
      AND lp.direction = 'outbound'
      AND lp.status IN ('processing', 'paid', 'awaiting_rebalance')
      AND lp.created_at >= now() - interval '24 hours';
    IF v_sent_today + p_amount_sats > p_max_daily_sats THEN
      RAISE EXCEPTION 'Daily Lightning payment limit exceeded';
    END IF;
  END IF;

  PERFORM public.btc_adjust_crypto_wallet(p_user_id, 0, -p_amount_sats);

  INSERT INTO public.lightning_payments
    (user_id, direction, amount_sats, bolt11, payment_hash, status, idempotency_key, send_destination)
  VALUES
    (p_user_id, 'outbound', p_amount_sats, p_bolt11, p_payment_hash,
     'processing', p_idempotency_key, p_send_destination)
  RETURNING id INTO v_id;

  payment_id := v_id; status := 'processing';
  amount_sats := p_amount_sats; replayed := FALSE;
  RETURN NEXT;
END;
$$;
REVOKE ALL ON FUNCTION public.btc_reserve_lightning_send(UUID, TEXT, TEXT, BIGINT, TEXT, BIGINT, TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.btc_reserve_lightning_send(UUID, TEXT, TEXT, BIGINT, TEXT, BIGINT, TEXT) FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public.btc_reserve_lightning_send(UUID, TEXT, TEXT, BIGINT, TEXT, BIGINT, TEXT) TO service_role;
