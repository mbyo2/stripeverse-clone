-- Admin float inputs (workstream N, CEO 15 Dec 2026).
--
-- One honest record of the platform's own float per rail, entered by
-- the super_admin (treasury is governance-tier in the role split).
-- NO fake float: every rail seeds at zero / unconfigured, and gates
-- must treat unconfigured (or zero) as unavailable. Recording a
-- top-up here does NOT move money — it records float the CEO has
-- actually funded at the provider (Lenco debit account, BTC pool,
-- USDT hot wallets, aggregator wallet, PayPal). The audit log keeps
-- reason + reference + before/after for every change.
--
-- Writes happen ONLY through the RPCs below (super_admin session, or
-- service_role from an edge function). There are no client
-- INSERT/UPDATE/DELETE policies. Admins read; super_admin writes.

CREATE TABLE IF NOT EXISTS public.float_accounts (
  rail text PRIMARY KEY CHECK (rail IN (
    'lenco_zmw', 'btc_sats',
    'usdt_tron', 'usdt_ethereum', 'usdt_base',
    'usdt_polygon', 'usdt_arbitrum', 'usdt_bsc',
    'bill_aggregator_zmw', 'paypal_usd'
  )),
  currency text NOT NULL,
  -- Minor units: ngwee (ZMW), sats (BTC), micro-USDT, cents (USD).
  balance_minor bigint NOT NULL DEFAULT 0 CHECK (balance_minor >= 0),
  low_threshold_minor bigint NOT NULL DEFAULT 0 CHECK (low_threshold_minor >= 0),
  configured boolean NOT NULL DEFAULT false,
  updated_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.float_entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  rail text NOT NULL REFERENCES public.float_accounts(rail),
  entry_type text NOT NULL CHECK (entry_type IN ('top_up', 'adjustment', 'threshold_change')),
  delta_minor bigint NOT NULL DEFAULT 0,
  balance_before_minor bigint NOT NULL,
  balance_after_minor bigint NOT NULL,
  reason text NOT NULL CHECK (char_length(trim(reason)) >= 3),
  reference text,
  actor_id uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS float_entries_rail_created_idx
  ON public.float_entries (rail, created_at DESC);

-- Seed: zero / unconfigured. Never invent float.
INSERT INTO public.float_accounts (rail, currency) VALUES
  ('lenco_zmw', 'ZMW'),
  ('btc_sats', 'BTC'),
  ('usdt_tron', 'USDT'),
  ('usdt_ethereum', 'USDT'),
  ('usdt_base', 'USDT'),
  ('usdt_polygon', 'USDT'),
  ('usdt_arbitrum', 'USDT'),
  ('usdt_bsc', 'USDT'),
  ('bill_aggregator_zmw', 'ZMW'),
  ('paypal_usd', 'USD')
ON CONFLICT (rail) DO NOTHING;

ALTER TABLE public.float_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.float_entries ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Admins read float accounts" ON public.float_accounts;
CREATE POLICY "Admins read float accounts"
  ON public.float_accounts FOR SELECT
  USING (public.has_role(auth.uid(), 'admin'::app_role)
      OR public.has_role(auth.uid(), 'super_admin'::app_role));

DROP POLICY IF EXISTS "Admins read float entries" ON public.float_entries;
CREATE POLICY "Admins read float entries"
  ON public.float_entries FOR SELECT
  USING (public.has_role(auth.uid(), 'admin'::app_role)
      OR public.has_role(auth.uid(), 'super_admin'::app_role));

-- Scoped grants (2026-10-30 rule): no anon, no blanket public.
REVOKE ALL ON public.float_accounts FROM PUBLIC, anon;
REVOKE ALL ON public.float_entries FROM PUBLIC, anon;
-- Default privileges grant authenticated full DML incl. TRUNCATE
-- (which bypasses RLS) on new tables; strip everything but SELECT.
REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER
  ON public.float_accounts FROM authenticated;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER
  ON public.float_entries FROM authenticated;
GRANT SELECT ON public.float_accounts TO authenticated;
GRANT SELECT ON public.float_entries TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.float_accounts TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.float_entries TO service_role;

-- Low-float alert: notify every super_admin (type 'alert' is in the
-- notifications CHECK list). Internal helper, not client-callable.
CREATE OR REPLACE FUNCTION public.float_notify_low(p_rail text, p_balance bigint, p_threshold bigint)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  INSERT INTO public.notifications (user_id, title, message, type)
  SELECT ur.user_id,
         'Low float: ' || p_rail,
         'Float for ' || p_rail || ' is ' || p_balance::text
           || ' minor units, at or below the low-float threshold of '
           || p_threshold::text || '. Top up before this rail refuses payments.',
         'alert'
  FROM public.user_roles ur
  WHERE ur.role = 'super_admin'::app_role;
END;
$$;
REVOKE ALL ON FUNCTION public.float_notify_low(text, bigint, bigint) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.float_notify_low(text, bigint, bigint) TO service_role;

-- Record a top-up (positive delta) or adjustment (either sign).
-- Super_admin session or service_role (auth.uid() IS NULL) only.
CREATE OR REPLACE FUNCTION public.admin_record_float(
  p_rail text,
  p_delta_minor bigint,
  p_reason text,
  p_reference text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_actor uuid := auth.uid();
  v_before bigint;
  v_after bigint;
  v_threshold bigint;
  v_type text;
BEGIN
  IF v_actor IS NOT NULL AND NOT public.has_role(v_actor, 'super_admin'::app_role) THEN
    RAISE EXCEPTION 'Only the super admin can record float';
  END IF;
  IF p_delta_minor IS NULL OR p_delta_minor = 0 THEN
    RAISE EXCEPTION 'Float change must be a non-zero amount';
  END IF;
  IF p_reason IS NULL OR char_length(trim(p_reason)) < 3 THEN
    RAISE EXCEPTION 'A reason is required for every float change';
  END IF;

  SELECT fa.balance_minor, fa.low_threshold_minor
    INTO v_before, v_threshold
  FROM public.float_accounts fa
  WHERE fa.rail = p_rail
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Unknown float rail: %', p_rail;
  END IF;

  v_after := v_before + p_delta_minor;
  IF v_after < 0 THEN
    RAISE EXCEPTION 'Float cannot go below zero';
  END IF;
  v_type := CASE WHEN p_delta_minor > 0 THEN 'top_up' ELSE 'adjustment' END;

  UPDATE public.float_accounts fa
  SET balance_minor = v_after, configured = true,
      updated_by = v_actor, updated_at = now()
  WHERE fa.rail = p_rail;

  INSERT INTO public.float_entries
    (rail, entry_type, delta_minor, balance_before_minor, balance_after_minor, reason, reference, actor_id)
  VALUES
    (p_rail, v_type, p_delta_minor, v_before, v_after, trim(p_reason),
     NULLIF(trim(COALESCE(p_reference, '')), ''), v_actor);

  IF v_threshold > 0 AND v_after <= v_threshold THEN
    PERFORM public.float_notify_low(p_rail, v_after, v_threshold);
  END IF;

  RETURN jsonb_build_object(
    'rail', p_rail, 'balance_before_minor', v_before,
    'balance_after_minor', v_after, 'low', (v_threshold > 0 AND v_after <= v_threshold));
END;
$$;
REVOKE ALL ON FUNCTION public.admin_record_float(text, bigint, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_record_float(text, bigint, text, text) TO authenticated, service_role;

-- Set (or clear, with 0) the low-float threshold for a rail.
CREATE OR REPLACE FUNCTION public.admin_set_float_threshold(
  p_rail text,
  p_threshold_minor bigint,
  p_reason text
)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_actor uuid := auth.uid();
  v_balance bigint;
BEGIN
  IF v_actor IS NOT NULL AND NOT public.has_role(v_actor, 'super_admin'::app_role) THEN
    RAISE EXCEPTION 'Only the super admin can set float thresholds';
  END IF;
  IF p_threshold_minor IS NULL OR p_threshold_minor < 0 THEN
    RAISE EXCEPTION 'Threshold must be zero or more';
  END IF;
  IF p_reason IS NULL OR char_length(trim(p_reason)) < 3 THEN
    RAISE EXCEPTION 'A reason is required';
  END IF;

  SELECT fa.balance_minor INTO v_balance
  FROM public.float_accounts fa WHERE fa.rail = p_rail FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Unknown float rail: %', p_rail;
  END IF;

  UPDATE public.float_accounts fa
  SET low_threshold_minor = p_threshold_minor,
      updated_by = v_actor, updated_at = now()
  WHERE fa.rail = p_rail;

  INSERT INTO public.float_entries
    (rail, entry_type, delta_minor, balance_before_minor, balance_after_minor, reason, actor_id)
  VALUES
    (p_rail, 'threshold_change', 0, v_balance, v_balance, trim(p_reason), v_actor);

  IF p_threshold_minor > 0 AND v_balance <= p_threshold_minor THEN
    PERFORM public.float_notify_low(p_rail, v_balance, p_threshold_minor);
  END IF;

  RETURN jsonb_build_object('rail', p_rail, 'low_threshold_minor', p_threshold_minor,
    'balance_minor', v_balance,
    'low', (p_threshold_minor > 0 AND v_balance <= p_threshold_minor));
END;
$$;
REVOKE ALL ON FUNCTION public.admin_set_float_threshold(text, bigint, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_set_float_threshold(text, bigint, text) TO authenticated, service_role;

-- Read-only gate check for money paths (BTC send, USDT withdraw/
-- convert, bill pay, MoMo payout). Unconfigured or insufficient
-- float answers sufficient=false — callers must refuse honestly.
-- Admin/super_admin session or service_role only; never end users.
CREATE OR REPLACE FUNCTION public.float_check(p_rail text, p_amount_minor bigint DEFAULT 0)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_actor uuid := auth.uid();
  v_row public.float_accounts%ROWTYPE;
BEGIN
  IF v_actor IS NOT NULL
     AND NOT public.has_role(v_actor, 'admin'::app_role)
     AND NOT public.has_role(v_actor, 'super_admin'::app_role) THEN
    RAISE EXCEPTION 'Float status is admin-only';
  END IF;
  SELECT * INTO v_row FROM public.float_accounts fa WHERE fa.rail = p_rail;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('rail', p_rail, 'configured', false,
      'balance_minor', 0, 'sufficient', false, 'low', false,
      'code', 'float_not_configured');
  END IF;
  RETURN jsonb_build_object(
    'rail', v_row.rail,
    'configured', v_row.configured,
    'balance_minor', v_row.balance_minor,
    'low_threshold_minor', v_row.low_threshold_minor,
    'low', (v_row.low_threshold_minor > 0 AND v_row.balance_minor <= v_row.low_threshold_minor),
    'sufficient', (v_row.configured AND v_row.balance_minor > 0
                   AND v_row.balance_minor >= COALESCE(p_amount_minor, 0)),
    'code', CASE
      WHEN NOT v_row.configured OR v_row.balance_minor = 0 THEN 'float_not_configured'
      WHEN v_row.balance_minor < COALESCE(p_amount_minor, 0) THEN 'float_insufficient'
      ELSE 'ok' END);
END;
$$;
REVOKE ALL ON FUNCTION public.float_check(text, bigint) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.float_check(text, bigint) TO authenticated, service_role;
