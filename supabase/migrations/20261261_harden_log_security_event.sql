-- 20261261_harden_log_security_event.sql
-- Follow-up to 20261260 (same mission): the legacy log_security_event
-- RPC inserted rows with a CALLER-SUPPLIED p_user_id and no actor
-- check — any signed-in user could forge security/audit events
-- against any other user (audit-log poisoning; the same defect class
-- as the 2026-11-28 role-escalation fix). The signature is unchanged
-- (AuthContext calls it during sign-in), but the actor is now bound
-- to the session: when a JWT is present, p_user_id must equal
-- auth.uid() or the call is refused. The pre-session sign-in path
-- (no JWT yet) keeps working, as before.
CREATE OR REPLACE FUNCTION public.log_security_event(
  p_user_id uuid,
  p_event_type text,
  p_event_data jsonb DEFAULT '{}'::jsonb,
  p_ip_address inet DEFAULT NULL,
  p_user_agent text DEFAULT NULL,
  p_risk_score integer DEFAULT NULL
)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid uuid := auth.uid();
BEGIN
  IF v_uid IS NOT NULL AND p_user_id IS DISTINCT FROM v_uid THEN
    RAISE EXCEPTION 'Security events can only be recorded for your own account';
  END IF;
  INSERT INTO public.security_events (
    user_id, event_type, event_data, ip_address, user_agent, risk_score
  ) VALUES (
    coalesce(v_uid, p_user_id),
    p_event_type,
    CASE WHEN pg_column_size(coalesce(p_event_data, '{}'::jsonb)) > 2048
         THEN '{}'::jsonb ELSE coalesce(p_event_data, '{}'::jsonb) END,
    p_ip_address,
    left(p_user_agent, 512),
    least(greatest(coalesce(p_risk_score, 0), 0), 10)
  );
END;
$$;
