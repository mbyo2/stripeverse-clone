-- 20261283: scoped grants on the four security tables
-- (defect wave J, 2026-12-15; backend audit D-04).
--
-- Live introspection (2026-12-15) found security_policy,
-- send_authorizations, user_security_settings and
-- withdrawal_allowlist carrying full anon + authenticated grants
-- including TRUNCATE (which bypasses RLS; PostgREST does not
-- expose it, so this is defence-in-depth, not a live exploit).
-- security_policy additionally has zero policies.
--
-- Client need, from the code:
--   * user_security_settings / withdrawal_allowlist: the security
--     settings cards SELECT their own rows (RLS owner policies);
--     every write goes through SECURITY DEFINER RPCs
--     (set_anti_phishing_code, set_allowlist_enabled,
--     allowlist_add_address, allowlist_remove_address).
--   * security_policy / send_authorizations: no client path at
--     all — server-side only.
-- So: anon gets nothing anywhere; authenticated keeps SELECT on
-- the two card tables only; service_role keeps full access.
--
-- VERIFY after applying — a REVOKE can be a silent no-op when the
-- grantor differs (proven 2026-10-30), so check privileges, not
-- statement success. Expect: anon all false; authenticated only
-- SELECT true on user_security_settings + withdrawal_allowlist;
-- service_role all true.
--
--   SELECT t.tbl, r.role, p.priv,
--          has_table_privilege(r.role, 'public.' || t.tbl, p.priv) AS granted
--     FROM (VALUES ('security_policy'), ('send_authorizations'),
--                  ('user_security_settings'), ('withdrawal_allowlist')) AS t(tbl)
--     CROSS JOIN (VALUES ('anon'), ('authenticated'), ('service_role')) AS r(role)
--     CROSS JOIN (VALUES ('SELECT'), ('INSERT'), ('UPDATE'),
--                        ('DELETE'), ('TRUNCATE')) AS p(priv)
--    ORDER BY t.tbl, r.role, p.priv;

REVOKE ALL ON TABLE public.security_policy FROM anon, authenticated, PUBLIC;
REVOKE ALL ON TABLE public.send_authorizations FROM anon, authenticated, PUBLIC;
REVOKE ALL ON TABLE public.user_security_settings FROM anon, authenticated, PUBLIC;
REVOKE ALL ON TABLE public.withdrawal_allowlist FROM anon, authenticated, PUBLIC;

GRANT SELECT ON TABLE public.user_security_settings TO authenticated;
GRANT SELECT ON TABLE public.withdrawal_allowlist TO authenticated;

GRANT ALL ON TABLE public.security_policy TO service_role;
GRANT ALL ON TABLE public.send_authorizations TO service_role;
GRANT ALL ON TABLE public.user_security_settings TO service_role;
GRANT ALL ON TABLE public.withdrawal_allowlist TO service_role;
