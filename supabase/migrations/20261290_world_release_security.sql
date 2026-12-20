-- 20261290_world_release_security.sql
-- World-release fix wave A (2026-12-20 audit streams 1+2, P0/P1):
--
--  1. KYC self-approval INSERT hole: the own-row INSERT policy on
--     kyc_verifications pinned only user_id, so a signed-in user could
--     insert verified_at=now(), level='full' and skip human review.
--     The UPDATE policy (20261210) was already shaped; INSERT now
--     mirrors it (KYB status-pinned insert pattern, cluster6), plus a
--     BEFORE INSERT trigger as defence-in-depth against policy drift
--     / permissive-OR surprises.
--  2. Merchant self-approval INSERT hole: same shape on
--     merchant_accounts (status / mobile_money_enabled caller-chosen;
--     protect_merchant_privileged_columns guards UPDATE only). Insert
--     is now pinned to status='pending', mobile_money_enabled=false,
--     no planted api_key/webhook_secret, plus a BEFORE INSERT trigger.
--  3. two_factor_auth is RPC/service-only: the TOTP secret and backup
--     codes were owner-readable and owner-updatable via PostgREST.
--     All client table privileges and own-row policies are removed;
--     clients read get_2fa_status() and disable via disable_2fa()
--     (current TOTP required). Enrol/rotate writes go through the
--     generate-totp-secret / verify-totp edge functions (service
--     role) into pending_* columns, promoted only on a valid code,
--     so an abandoned rotation never disables the live factor.
--  4. check_advanced_rate_limit is internal-only: it was anon-
--     callable SECURITY DEFINER, so anyone could burn the global
--     webhook/API buckets and victims' verify-totp buckets. EXECUTE
--     is revoked from PUBLIC/anon/authenticated; service_role (edge
--     functions) keeps it. The browser no longer calls it (the old
--     client identifier was random per attempt and never tripped;
--     GoTrue's own auth limits govern sign-in/sign-up).
--  5. authorize_send TOTP attempt limiting: 5 failed step-up codes
--     per 15 minutes per user (totp_attempt_ledger), checked before
--     code comparison; disable_2fa shares the ledger. A dedicated
--     ledger is used instead of check_advanced_rate_limit because
--     that function's over-limit branch calls log_security_event
--     with a NULL user, which 20261261 rejects for authenticated
--     callers (it would raise instead of returning "locked").
--
-- House rules: explicit scoped GRANTs, never TO public; no inline
-- cross-table EXISTS in profiles policies (none touched here);
-- SECURITY DEFINER helpers pin search_path=public; actor always
-- auth.uid(). CREATE OR REPLACE preserves function ACLs, and every
-- REVOKE below is re-asserted explicitly afterwards.
--
-- VERIFY after applying (a REVOKE can be a silent no-op when the
-- grantor differs — proven 2026-10-30 — check privileges, not
-- statement success):
--   SELECT has_table_privilege('anon','public.two_factor_auth','SELECT'),
--          has_table_privilege('authenticated','public.two_factor_auth','SELECT'),
--          has_table_privilege('authenticated','public.two_factor_auth','UPDATE'),
--          has_table_privilege('service_role','public.two_factor_auth','SELECT');
--   -- expect: false, false, false, true
--   SELECT has_function_privilege('anon',
--            'public.check_advanced_rate_limit(text,text,integer,integer,inet)','EXECUTE'),
--          has_function_privilege('authenticated',
--            'public.check_advanced_rate_limit(text,text,integer,integer,inet)','EXECUTE'),
--          has_function_privilege('service_role',
--            'public.check_advanced_rate_limit(text,text,integer,integer,inet)','EXECUTE');
--   -- expect: false, false, true
--   SELECT policyname, cmd, roles, with_check FROM pg_policies
--    WHERE tablename IN ('kyc_verifications','merchant_accounts','two_factor_auth')
--    ORDER BY tablename, cmd, policyname;
--   -- expect: no two_factor_auth policies; KYC/merchant INSERT checks pinned.
-- Then QA-probe with a plain QA user JWT: KYC insert with verified_at
-- set must land unverified or fail; merchant insert status='active'
-- must land 'pending'; two_factor_auth REST read must 401/42501;
-- anon check_advanced_rate_limit RPC must 401/42501. Purge QA to zero.

-- ── 1. KYC insert pin ─────────────────────────────────────────────
DROP POLICY IF EXISTS "Users can insert their own KYC" ON public.kyc_verifications;
CREATE POLICY "Users can insert their own KYC"
  ON public.kyc_verifications
  FOR INSERT
  TO authenticated
  WITH CHECK (
    (SELECT auth.uid()) = user_id
    AND verified_at IS NULL
    AND level IN ('none', 'basic', 'full')
  );

CREATE OR REPLACE FUNCTION public.pin_kyc_insert_unverified()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  -- Service-role writes (auth.uid() NULL) and admin-tier inserts are
  -- untouched; a plain user's insert can never arrive verified,
  -- whatever policy shape admitted it.
  IF auth.uid() IS NOT NULL
     AND NOT public.has_role(auth.uid(), 'admin'::app_role)
     AND NOT public.has_role(auth.uid(), 'super_admin'::app_role) THEN
    NEW.verified_at := NULL;
    IF NEW.level IS NULL OR NEW.level NOT IN ('none', 'basic', 'full') THEN
      NEW.level := 'none';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.pin_kyc_insert_unverified() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_pin_kyc_insert_unverified ON public.kyc_verifications;
CREATE TRIGGER trg_pin_kyc_insert_unverified
  BEFORE INSERT ON public.kyc_verifications
  FOR EACH ROW EXECUTE FUNCTION public.pin_kyc_insert_unverified();

-- ── 2. Merchant insert pin ────────────────────────────────────────
DROP POLICY IF EXISTS "Users can create their own merchant account" ON public.merchant_accounts;
CREATE POLICY "Users can create their own merchant account"
  ON public.merchant_accounts
  FOR INSERT
  TO authenticated
  WITH CHECK (
    (SELECT auth.uid()) = user_id
    AND status = 'pending'
    AND mobile_money_enabled = false
    AND api_key IS NULL
    AND webhook_secret IS NULL
  );

CREATE OR REPLACE FUNCTION public.pin_merchant_insert_pending()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  -- Mirror of protect_merchant_privileged_columns (BEFORE UPDATE):
  -- non-super authenticated inserts always start pending, mobile
  -- money off, with no planted credentials. Service-role inserts
  -- (auth.uid() NULL) and super_admin are untouched.
  IF auth.uid() IS NOT NULL
     AND NOT public.has_role(auth.uid(), 'super_admin'::app_role) THEN
    NEW.status := 'pending';
    NEW.mobile_money_enabled := false;
    NEW.api_key := NULL;
    NEW.api_key_masked := NULL;
    NEW.webhook_secret := NULL;
    NEW.webhook_secret_masked := NULL;
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.pin_merchant_insert_pending() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_pin_merchant_insert_pending ON public.merchant_accounts;
CREATE TRIGGER trg_pin_merchant_insert_pending
  BEFORE INSERT ON public.merchant_accounts
  FOR EACH ROW EXECUTE FUNCTION public.pin_merchant_insert_pending();

-- ── 3. TOTP attempt ledger (shared by authorize_send/disable_2fa) ─
CREATE TABLE IF NOT EXISTS public.totp_attempt_ledger (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  purpose text NOT NULL,
  success boolean NOT NULL,
  attempted_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_totp_attempt_ledger_lookup
  ON public.totp_attempt_ledger (user_id, purpose, attempted_at);
ALTER TABLE public.totp_attempt_ledger ENABLE ROW LEVEL SECURITY;
-- No client policies, no client grants: definer functions only.
REVOKE ALL ON TABLE public.totp_attempt_ledger FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.totp_attempt_ledger TO service_role;

CREATE OR REPLACE FUNCTION public._bmg_totp_recent_failures(p_uid uuid, p_purpose text)
RETURNS integer
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_count integer;
BEGIN
  SELECT count(*) INTO v_count
    FROM public.totp_attempt_ledger
   WHERE user_id = p_uid
     AND purpose = p_purpose
     AND success = false
     AND attempted_at >= now() - interval '15 minutes';
  RETURN coalesce(v_count, 0);
END;
$$;

CREATE OR REPLACE FUNCTION public._bmg_record_totp_attempt(p_uid uuid, p_purpose text, p_success boolean)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  INSERT INTO public.totp_attempt_ledger (user_id, purpose, success)
  VALUES (p_uid, p_purpose, p_success);
END;
$$;

REVOKE ALL ON FUNCTION public._bmg_totp_recent_failures(uuid, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._bmg_record_totp_attempt(uuid, text, boolean) FROM PUBLIC, anon, authenticated;

-- ── 4. two_factor_auth: RPC/service-only ──────────────────────────
ALTER TABLE public.two_factor_auth
  ADD COLUMN IF NOT EXISTS pending_secret text,
  ADD COLUMN IF NOT EXISTS pending_backup_codes jsonb;

DROP POLICY IF EXISTS "Users can insert their own 2FA settings" ON public.two_factor_auth;
DROP POLICY IF EXISTS "Users can read their own 2FA settings" ON public.two_factor_auth;
DROP POLICY IF EXISTS "Users can update their own 2FA settings" ON public.two_factor_auth;
DROP POLICY IF EXISTS "Users can view their own 2FA settings" ON public.two_factor_auth;

REVOKE ALL ON TABLE public.two_factor_auth FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.two_factor_auth TO service_role;

CREATE OR REPLACE FUNCTION public.get_2fa_status()
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_enabled boolean := false;
  v_pending boolean := false;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Not signed in';
  END IF;
  SELECT coalesce(enabled, false), pending_secret IS NOT NULL
    INTO v_enabled, v_pending
    FROM public.two_factor_auth
   WHERE user_id = v_uid;
  RETURN jsonb_build_object(
    'enabled', coalesce(v_enabled, false),
    'pending_setup', coalesce(v_pending, false)
  );
END;
$$;
REVOKE ALL ON FUNCTION public.get_2fa_status() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_2fa_status() TO authenticated;

CREATE OR REPLACE FUNCTION public.disable_2fa(p_totp_code text)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_secret text;
  v_enabled boolean := false;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Not signed in';
  END IF;
  SELECT secret, coalesce(enabled, false) INTO v_secret, v_enabled
    FROM public.two_factor_auth
   WHERE user_id = v_uid;
  IF NOT coalesce(v_enabled, false) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'NOT_ENABLED',
      'message', 'Two-factor authentication is not enabled on this account.');
  END IF;
  IF public._bmg_totp_recent_failures(v_uid, 'disable_2fa') >= 5 THEN
    RETURN jsonb_build_object('ok', false, 'code', 'STEP_UP_LOCKED',
      'message', 'Too many incorrect codes. Wait 15 minutes and try again.');
  END IF;
  IF p_totp_code IS NULL
     OR EXISTS (SELECT 1 FROM public.used_totp_tokens
                 WHERE user_id = v_uid AND token = p_totp_code)
     OR v_secret IS NULL
     OR NOT public._bmg_totp_matches(v_secret, p_totp_code) THEN
    PERFORM public._bmg_record_totp_attempt(v_uid, 'disable_2fa', false);
    RETURN jsonb_build_object('ok', false, 'code', 'STEP_UP_INVALID',
      'message', 'That authenticator code did not match. Check the code and try again.');
  END IF;
  PERFORM public._bmg_record_totp_attempt(v_uid, 'disable_2fa', true);
  INSERT INTO public.used_totp_tokens (user_id, token) VALUES (v_uid, p_totp_code);
  UPDATE public.two_factor_auth
     SET enabled = false,
         secret = NULL,
         backup_codes = NULL,
         pending_secret = NULL,
         pending_backup_codes = NULL,
         updated_at = now()
   WHERE user_id = v_uid;
  -- Via record_security_event so the owner notification fires too.
  PERFORM public.record_security_event('two_factor_disabled', '{}'::jsonb);
  RETURN jsonb_build_object('ok', true);
END;
$$;
REVOKE ALL ON FUNCTION public.disable_2fa(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.disable_2fa(text) TO authenticated;

-- ── 5. check_advanced_rate_limit: internal (service_role) only ────
REVOKE ALL ON FUNCTION public.check_advanced_rate_limit(text, text, integer, integer, inet)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.check_advanced_rate_limit(text, text, integer, integer, inet)
  TO service_role;

-- ── 6. authorize_send: TOTP attempt limiting (body = 20261260) ────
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
    -- Attempt limit, checked BEFORE code comparison: 5 failed codes
    -- in 15 minutes locks step-up (mirrors verify-totp's 5/15).
    IF public._bmg_totp_recent_failures(v_uid, 'authorize_send') >= 5 THEN
      RETURN jsonb_build_object('ok', false, 'code', 'STEP_UP_LOCKED',
        'message', 'Too many incorrect codes. Wait 15 minutes and try again.');
    END IF;
    IF EXISTS (SELECT 1 FROM public.used_totp_tokens
               WHERE user_id = v_uid AND token = p_totp_code) THEN
      PERFORM public._bmg_record_totp_attempt(v_uid, 'authorize_send', false);
      RETURN jsonb_build_object('ok', false, 'code', 'STEP_UP_INVALID',
        'message', 'That authenticator code has already been used. Wait for a fresh code and try again.');
    END IF;
    SELECT secret INTO v_secret FROM public.two_factor_auth
      WHERE user_id = v_uid AND enabled = true;
    IF v_secret IS NULL OR NOT public._bmg_totp_matches(v_secret, p_totp_code) THEN
      PERFORM public._bmg_record_totp_attempt(v_uid, 'authorize_send', false);
      INSERT INTO public.security_events (user_id, event_type, event_data)
      VALUES (v_uid, 'send_step_up_failed',
              jsonb_build_object('destination', v_dest, 'amount_sats', p_amount_sats));
      RETURN jsonb_build_object('ok', false, 'code', 'STEP_UP_INVALID',
        'message', 'That authenticator code did not match. Check the code and try again.');
    END IF;
    PERFORM public._bmg_record_totp_attempt(v_uid, 'authorize_send', true);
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
REVOKE ALL ON FUNCTION public.authorize_send(text, bigint, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.authorize_send(text, bigint, text) TO authenticated;
