-- 20261260_benchmark_security_honest_hardening.sql
-- Benchmark security hardening (CEO benchmark mission, 2026-12-03):
-- closes the account-level safety gaps code alone can close, modelled
-- on the public Binance/Coinbase playbook:
--   1. Withdrawal address allowlist with a cooling-off period for
--      newly added addresses (Coinbase allowlist carries a 48h hold;
--      ours defaults to 24h, policy-tunable). Opt-in per user.
--      Enforced TWICE: in the authorize_send RPC the app calls, and
--      by a BEFORE INSERT trigger on btc_withdrawals, so the rule
--      holds even if a send is attempted outside the app UI.
--   2. Step-up confirmation: sends at/above a sats threshold from
--      accounts with an authenticator enrolled require a fresh TOTP
--      code, verified server-side in authorize_send; the withdrawal
--      trigger refuses the insert unless a live, unconsumed
--      authorization exists for that exact destination + amount.
--   3. Personal anti-phishing code (owner-only table; never readable
--      by other users — deliberately NOT a profiles column, because
--      profiles are visible to other accounts for P2P).
--   4. record_security_event RPC: actor is always auth.uid(); the
--      event-type list is closed and notification copy is generated
--      server-side, so clients cannot forge events or notifications
--      for other users.
--   5. platform_backing_snapshot: anon-callable aggregate-only
--      backing disclosure (treasury float vs total custodial BTC
--      liabilities) for the public transparency page. No per-user
--      data ever leaves this function.
--
-- House rules honoured: additive only; explicit scoped GRANTs in
-- this file (never TO public); cross-table checks live inside
-- SECURITY DEFINER helpers; actor always derived from auth.uid().

-- ── Policy singleton ─────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.security_policy (
  id int PRIMARY KEY CHECK (id = 1),
  step_up_threshold_sats bigint NOT NULL DEFAULT 100000,
  allowlist_cooling_hours int NOT NULL DEFAULT 24,
  updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO public.security_policy (id) VALUES (1) ON CONFLICT (id) DO NOTHING;
ALTER TABLE public.security_policy ENABLE ROW LEVEL SECURITY;
-- No client policies and no client grants: only definer functions read it.

-- ── Per-user security settings (owner-only) ──────────────────────
CREATE TABLE IF NOT EXISTS public.user_security_settings (
  user_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  anti_phishing_code text,
  allowlist_enabled boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.user_security_settings ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "users read own security settings" ON public.user_security_settings;
CREATE POLICY "users read own security settings"
  ON public.user_security_settings FOR SELECT TO authenticated
  USING (auth.uid() = user_id);
GRANT SELECT ON public.user_security_settings TO authenticated;

-- ── Withdrawal allowlist ─────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.withdrawal_allowlist (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  address text NOT NULL,
  label text,
  created_at timestamptz NOT NULL DEFAULT now(),
  active_from timestamptz NOT NULL,
  UNIQUE (user_id, address)
);
CREATE INDEX IF NOT EXISTS idx_withdrawal_allowlist_user
  ON public.withdrawal_allowlist (user_id);
ALTER TABLE public.withdrawal_allowlist ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "users read own allowlist" ON public.withdrawal_allowlist;
CREATE POLICY "users read own allowlist"
  ON public.withdrawal_allowlist FOR SELECT TO authenticated
  USING (auth.uid() = user_id);
GRANT SELECT ON public.withdrawal_allowlist TO authenticated;
-- No INSERT/UPDATE/DELETE grants: writes happen only through the
-- definer RPCs below, so a client can never backdate active_from
-- and skip the cooling-off period.

-- ── Send authorizations (step-up proof, short-lived) ─────────────
CREATE TABLE IF NOT EXISTS public.send_authorizations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  destination text NOT NULL,
  amount_sats bigint NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz
);
CREATE INDEX IF NOT EXISTS idx_send_authorizations_lookup
  ON public.send_authorizations (user_id, destination, amount_sats, consumed_at);
ALTER TABLE public.send_authorizations ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "users read own send authorizations" ON public.send_authorizations;
CREATE POLICY "users read own send authorizations"
  ON public.send_authorizations FOR SELECT TO authenticated
  USING (auth.uid() = user_id);
GRANT SELECT ON public.send_authorizations TO authenticated;

-- ── Internal helpers (no client EXECUTE) ─────────────────────────
CREATE OR REPLACE FUNCTION public._bmg_base32_decode(p_input text)
RETURNS bytea
LANGUAGE plpgsql IMMUTABLE
AS $$
DECLARE
  v_bits text := '';
  v_hex text := '';
  v_char text;
  v_val int;
  i int;
BEGIN
  FOR i IN 1 .. length(p_input) LOOP
    v_char := upper(substr(p_input, i, 1));
    CONTINUE WHEN v_char = '=';
    v_val := position(v_char in 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567') - 1;
    IF v_val < 0 THEN
      RAISE EXCEPTION 'invalid base32 character';
    END IF;
    v_bits := v_bits || lpad((v_val::bit(5))::text, 5, '0');
  END LOOP;
  i := 1;
  WHILE i + 7 <= length(v_bits) LOOP
    v_hex := v_hex || lpad(to_hex((substr(v_bits, i, 8)::bit(8))::int), 2, '0');
    i := i + 8;
  END LOOP;
  RETURN decode(v_hex, 'hex');
END;
$$;

CREATE OR REPLACE FUNCTION public._bmg_totp_matches(p_secret text, p_code text)
RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_key bytea;
  v_counter bigint;
  v_step int;
  v_hmac bytea;
  v_offset int;
  v_otp bigint;
BEGIN
  IF p_code IS NULL OR p_code !~ '^[0-9]{6}$' THEN
    RETURN false;
  END IF;
  BEGIN
    v_key := public._bmg_base32_decode(p_secret);
  EXCEPTION WHEN others THEN
    RETURN false;
  END;
  v_counter := floor(extract(epoch from now()) / 30)::bigint;
  FOREACH v_step IN ARRAY ARRAY[-1, 0, 1] LOOP
    v_hmac := extensions.hmac(
      decode(lpad(to_hex(v_counter + v_step), 16, '0'), 'hex'),
      v_key,
      'sha1'
    );
    v_offset := get_byte(v_hmac, 19) & 15;
    v_otp := ((get_byte(v_hmac, v_offset) & 127)::bigint << 24)
           | ((get_byte(v_hmac, v_offset + 1))::bigint << 16)
           | ((get_byte(v_hmac, v_offset + 2))::bigint << 8)
           | (get_byte(v_hmac, v_offset + 3))::bigint;
    IF (v_otp % 1000000)::int = p_code::int THEN
      RETURN true;
    END IF;
  END LOOP;
  RETURN false;
END;
$$;
REVOKE ALL ON FUNCTION public._bmg_base32_decode(text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._bmg_totp_matches(text, text) FROM PUBLIC, anon, authenticated;

-- ── Settings writers (actor = auth.uid(), events recorded) ───────
CREATE OR REPLACE FUNCTION public.set_anti_phishing_code(p_code text)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_code text := nullif(btrim(coalesce(p_code, '')), '');
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Not signed in';
  END IF;
  IF v_code IS NOT NULL AND (length(v_code) < 4 OR length(v_code) > 20
      OR v_code !~ '^[A-Za-z0-9 _-]+$') THEN
    RAISE EXCEPTION 'Your anti-phishing code must be 4-20 characters: letters, numbers, spaces, dashes or underscores.';
  END IF;
  INSERT INTO public.user_security_settings (user_id, anti_phishing_code, updated_at)
  VALUES (v_uid, v_code, now())
  ON CONFLICT (user_id) DO UPDATE
    SET anti_phishing_code = EXCLUDED.anti_phishing_code, updated_at = now();
  INSERT INTO public.security_events (user_id, event_type, event_data)
  VALUES (v_uid, 'anti_phishing_changed', jsonb_build_object('set', v_code IS NOT NULL));
  RETURN jsonb_build_object('ok', true, 'set', v_code IS NOT NULL);
END;
$$;

CREATE OR REPLACE FUNCTION public.set_allowlist_enabled(p_enabled boolean)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid uuid := auth.uid();
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Not signed in';
  END IF;
  INSERT INTO public.user_security_settings (user_id, allowlist_enabled, updated_at)
  VALUES (v_uid, coalesce(p_enabled, false), now())
  ON CONFLICT (user_id) DO UPDATE
    SET allowlist_enabled = EXCLUDED.allowlist_enabled, updated_at = now();
  INSERT INTO public.security_events (user_id, event_type, event_data)
  VALUES (v_uid,
          CASE WHEN p_enabled THEN 'allowlist_enabled' ELSE 'allowlist_disabled' END,
          '{}'::jsonb);
  RETURN jsonb_build_object('ok', true, 'enabled', coalesce(p_enabled, false));
END;
$$;

CREATE OR REPLACE FUNCTION public.allowlist_add_address(p_address text, p_label text DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_address text := btrim(coalesce(p_address, ''));
  v_hours int;
  v_row public.withdrawal_allowlist%ROWTYPE;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Not signed in';
  END IF;
  IF length(v_address) < 10 OR length(v_address) > 128 THEN
    RAISE EXCEPTION 'Enter a valid Bitcoin address.';
  END IF;
  SELECT allowlist_cooling_hours INTO v_hours FROM public.security_policy WHERE id = 1;
  -- Re-adding an existing address never resets its clock.
  INSERT INTO public.withdrawal_allowlist (user_id, address, label, active_from)
  VALUES (v_uid, v_address, nullif(btrim(coalesce(p_label, '')), ''),
          now() + make_interval(hours => coalesce(v_hours, 24)))
  ON CONFLICT (user_id, address) DO NOTHING;
  SELECT * INTO v_row FROM public.withdrawal_allowlist
    WHERE user_id = v_uid AND address = v_address;
  INSERT INTO public.security_events (user_id, event_type, event_data)
  VALUES (v_uid, 'allowlist_address_added',
          jsonb_build_object('address', v_address, 'active_from', v_row.active_from));
  RETURN jsonb_build_object('ok', true, 'address', v_row.address,
                            'active_from', v_row.active_from,
                            'cooling_off', v_row.active_from > now());
END;
$$;

CREATE OR REPLACE FUNCTION public.allowlist_remove_address(p_address text)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_deleted int;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Not signed in';
  END IF;
  DELETE FROM public.withdrawal_allowlist
    WHERE user_id = v_uid AND address = btrim(coalesce(p_address, ''));
  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  IF v_deleted > 0 THEN
    INSERT INTO public.security_events (user_id, event_type, event_data)
    VALUES (v_uid, 'allowlist_address_removed',
            jsonb_build_object('address', btrim(coalesce(p_address, ''))));
  END IF;
  RETURN jsonb_build_object('ok', true, 'removed', v_deleted > 0);
END;
$$;

REVOKE ALL ON FUNCTION public.set_anti_phishing_code(text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.set_allowlist_enabled(boolean) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.allowlist_add_address(text, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.allowlist_remove_address(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_anti_phishing_code(text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.set_allowlist_enabled(boolean) TO authenticated;
GRANT EXECUTE ON FUNCTION public.allowlist_add_address(text, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.allowlist_remove_address(text) TO authenticated;

-- ── Send safety: read-only status + authorizing gate ─────────────
CREATE OR REPLACE FUNCTION public.get_send_safety_status(p_destination text, p_amount_sats bigint)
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
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Not signed in';
  END IF;
  SELECT allowlist_enabled INTO v_enabled
    FROM public.user_security_settings WHERE user_id = v_uid;
  v_enabled := coalesce(v_enabled, false);
  IF v_enabled THEN
    SELECT * INTO v_row FROM public.withdrawal_allowlist
      WHERE user_id = v_uid AND address = btrim(coalesce(p_destination, ''));
    IF NOT FOUND THEN
      v_address_status := 'not_listed';
    ELSIF v_row.active_from > now() THEN
      v_address_status := 'cooling_off';
    ELSE
      v_address_status := 'ok';
    END IF;
  END IF;
  SELECT step_up_threshold_sats INTO v_threshold FROM public.security_policy WHERE id = 1;
  SELECT coalesce(enabled, false) INTO v_totp
    FROM public.two_factor_auth WHERE user_id = v_uid;
  RETURN jsonb_build_object(
    'allowlist_enabled', v_enabled,
    'address_status', v_address_status,
    'active_from', CASE WHEN v_row.id IS NULL THEN NULL ELSE v_row.active_from END,
    'totp_enrolled', coalesce(v_totp, false),
    'threshold_sats', v_threshold,
    'step_up_required', coalesce(v_totp, false)
      AND coalesce(p_amount_sats, 0) >= coalesce(v_threshold, 100000)
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.authorize_send(
  p_destination text,
  p_amount_sats bigint,
  p_totp_code text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_dest text := btrim(coalesce(p_destination, ''));
  v_status jsonb;
  v_threshold bigint;
  v_secret text;
  v_auth_id uuid;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Not signed in';
  END IF;
  IF v_dest = '' OR coalesce(p_amount_sats, 0) <= 0 THEN
    RETURN jsonb_build_object('ok', false, 'code', 'INVALID_REQUEST',
      'message', 'Enter a destination and an amount first.');
  END IF;

  v_status := public.get_send_safety_status(v_dest, p_amount_sats);

  IF (v_status ->> 'address_status') = 'not_listed' THEN
    RETURN jsonb_build_object('ok', false, 'code', 'ADDRESS_NOT_ALLOWLISTED',
      'message', 'Your withdrawal allowlist is on, and this address is not on it. Add it in Security Settings — new addresses unlock after the safety waiting period.');
  END IF;
  IF (v_status ->> 'address_status') = 'cooling_off' THEN
    RETURN jsonb_build_object('ok', false, 'code', 'ADDRESS_COOLING_OFF',
      'message', 'This address is still in its safety waiting period. New allowlist addresses unlock 24 hours after they are added.',
      'active_from', v_status ->> 'active_from');
  END IF;

  IF (v_status ->> 'step_up_required')::boolean THEN
    IF p_totp_code IS NULL OR btrim(p_totp_code) = '' THEN
      RETURN jsonb_build_object('ok', false, 'code', 'STEP_UP_REQUIRED',
        'message', 'This amount needs your authenticator code to continue.');
    END IF;
    IF EXISTS (SELECT 1 FROM public.used_totp_tokens
               WHERE user_id = v_uid AND token = p_totp_code) THEN
      RETURN jsonb_build_object('ok', false, 'code', 'STEP_UP_INVALID',
        'message', 'That authenticator code has already been used. Wait for a fresh code and try again.');
    END IF;
    SELECT secret INTO v_secret FROM public.two_factor_auth
      WHERE user_id = v_uid AND enabled = true;
    IF v_secret IS NULL OR NOT public._bmg_totp_matches(v_secret, p_totp_code) THEN
      RETURN jsonb_build_object('ok', false, 'code', 'STEP_UP_INVALID',
        'message', 'That authenticator code did not match. Check the code and try again.');
    END IF;
    INSERT INTO public.used_totp_tokens (user_id, token) VALUES (v_uid, p_totp_code);
    INSERT INTO public.send_authorizations (user_id, destination, amount_sats, expires_at)
    VALUES (v_uid, v_dest, p_amount_sats, now() + interval '5 minutes')
    RETURNING id INTO v_auth_id;
    INSERT INTO public.security_events (user_id, event_type, event_data)
    VALUES (v_uid, 'send_step_up_verified',
            jsonb_build_object('destination', v_dest, 'amount_sats', p_amount_sats));
    RETURN jsonb_build_object('ok', true, 'step_up_verified', true,
                              'authorization_id', v_auth_id);
  END IF;

  RETURN jsonb_build_object('ok', true, 'step_up_verified', false);
END;
$$;

REVOKE ALL ON FUNCTION public.get_send_safety_status(text, bigint) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.authorize_send(text, bigint, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_send_safety_status(text, bigint) TO authenticated;
GRANT EXECUTE ON FUNCTION public.authorize_send(text, bigint, text) TO authenticated;

-- ── Hard backstop: the withdrawal insert itself is gated ─────────
CREATE OR REPLACE FUNCTION public.enforce_send_safety()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_enabled boolean := false;
  v_active_from timestamptz;
  v_threshold bigint;
  v_totp boolean := false;
  v_auth_id uuid;
BEGIN
  SELECT allowlist_enabled INTO v_enabled
    FROM public.user_security_settings WHERE user_id = NEW.user_id;
  IF coalesce(v_enabled, false) THEN
    SELECT active_from INTO v_active_from FROM public.withdrawal_allowlist
      WHERE user_id = NEW.user_id AND address = NEW.to_address;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'This address is not on your withdrawal allowlist. Add it in Security Settings first.';
    END IF;
    IF v_active_from > now() THEN
      RAISE EXCEPTION 'This address is still in its safety waiting period and unlocks at %.', v_active_from;
    END IF;
  END IF;

  SELECT step_up_threshold_sats INTO v_threshold FROM public.security_policy WHERE id = 1;
  SELECT coalesce(enabled, false) INTO v_totp
    FROM public.two_factor_auth WHERE user_id = NEW.user_id;
  IF coalesce(v_totp, false) AND NEW.amount_sats >= coalesce(v_threshold, 100000) THEN
    SELECT id INTO v_auth_id FROM public.send_authorizations
      WHERE user_id = NEW.user_id
        AND destination = NEW.to_address
        AND amount_sats = NEW.amount_sats
        AND consumed_at IS NULL
        AND expires_at > now()
      ORDER BY created_at
      LIMIT 1;
    IF v_auth_id IS NULL THEN
      RAISE EXCEPTION 'This withdrawal needs a one-time authenticator confirmation first. Confirm it in the app, then try again.';
    END IF;
    UPDATE public.send_authorizations SET consumed_at = now() WHERE id = v_auth_id;
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.enforce_send_safety() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_enforce_send_safety ON public.btc_withdrawals;
CREATE TRIGGER trg_enforce_send_safety
  BEFORE INSERT ON public.btc_withdrawals
  FOR EACH ROW EXECUTE FUNCTION public.enforce_send_safety();

-- ── Security events + notifications (closed type list) ───────────
CREATE OR REPLACE FUNCTION public.record_security_event(
  p_event_type text,
  p_event_data jsonb DEFAULT '{}'::jsonb
)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_title text;
  v_message text;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Not signed in';
  END IF;
  CASE p_event_type
    WHEN 'login' THEN NULL;
    WHEN 'login_new_device' THEN
      v_title := 'New device sign-in';
      v_message := 'Your account was signed in on a new device. If this was not you, change your password and sign out other devices in Security Settings.';
    WHEN 'password_changed' THEN
      v_title := 'Password changed';
      v_message := 'Your account password was changed. If this was not you, contact support immediately.';
    WHEN 'two_factor_enabled' THEN
      v_title := 'Authenticator app turned on';
      v_message := 'Two-factor authentication was enabled on your account.';
    WHEN 'two_factor_disabled' THEN
      v_title := 'Authenticator app turned off';
      v_message := 'Two-factor authentication was disabled on your account. If this was not you, contact support immediately.';
    WHEN 'sessions_revoked' THEN
      v_title := 'Other devices signed out';
      v_message := 'All other devices were signed out of your account.';
    WHEN 'allowlist_enabled', 'allowlist_disabled',
         'allowlist_address_added', 'allowlist_address_removed',
         'anti_phishing_changed', 'send_step_up_verified' THEN NULL;
    ELSE
      RAISE EXCEPTION 'Unknown security event type';
  END CASE;
  INSERT INTO public.security_events (user_id, event_type, event_data)
  VALUES (v_uid, p_event_type,
          CASE WHEN pg_column_size(coalesce(p_event_data, '{}'::jsonb)) > 2048
               THEN '{}'::jsonb ELSE coalesce(p_event_data, '{}'::jsonb) END);
  IF v_title IS NOT NULL THEN
    INSERT INTO public.notifications (user_id, title, message, type)
    VALUES (v_uid, v_title, v_message, 'security');
  END IF;
  RETURN jsonb_build_object('ok', true);
END;
$$;
REVOKE ALL ON FUNCTION public.record_security_event(text, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_security_event(text, jsonb) TO authenticated;

-- ── Public backing snapshot (aggregates only) ────────────────────
CREATE OR REPLACE FUNCTION public.platform_backing_snapshot()
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_float bigint;
  v_liabilities bigint;
  v_wallets int;
BEGIN
  SELECT float_sats INTO v_float FROM public.btc_treasury WHERE id = 1;
  SELECT coalesce(sum(balance_sats), 0), count(*)
    INTO v_liabilities, v_wallets
    FROM public.crypto_wallets WHERE asset = 'BTC';
  RETURN jsonb_build_object(
    'treasury_float_sats', coalesce(v_float, 0),
    'total_user_btc_sats', coalesce(v_liabilities, 0),
    'custodial_wallets', coalesce(v_wallets, 0),
    'coverage_percent', CASE WHEN coalesce(v_liabilities, 0) > 0
      THEN round(coalesce(v_float, 0)::numeric * 100 / v_liabilities, 2)
      ELSE NULL END,
    'as_of', now()
  );
END;
$$;
REVOKE ALL ON FUNCTION public.platform_backing_snapshot() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.platform_backing_snapshot() TO anon, authenticated;
