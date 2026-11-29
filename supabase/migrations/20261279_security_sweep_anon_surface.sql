-- 20261279: security sweep 2026-11-29 — close live-proven anon exposures and
-- shrink the directly-callable RPC surface.
--
-- PROVEN LIVE BEFORE THIS MIGRATION (QA fixtures, 2026-11-29):
--  1. crypto_invoices: the policy "Anon can view payment-link invoices"
--     (USING payment_link_code IS NOT NULL) let a fully unauthenticated
--     caller enumerate EVERY payment-link invoice, including payer_email,
--     the BTC deposit address, amounts and the merchant's user_id.
--     Nothing in the product needs it: the client never queries
--     crypto_invoices directly (only the btc-payment / btc-watcher edge
--     functions touch it, with service_role), and every guest checkout
--     page goes through edge functions. Exposure proven with a marker
--     row read back over plain anon REST.
--  2. payment_links: the policy "Public can view active payment links"
--     let a fully unauthenticated caller enumerate EVERY active payment
--     link (link_code, amount, title, owner user_id) — payment links are
--     bearer instruments, so enumeration hands out every merchant's live
--     links. Proven live against a real production link. The guest pay
--     page (PublicCheckout) uses the payment-link-checkout edge function
--     exclusively; merchant link management is authenticated.
--  3. payment_requests: the UPDATE policy "Payer can mark request as
--     paid" let a designated payer flip a request's status with a direct
--     REST PATCH — a fake-paid deception vector. The client never issues
--     a direct update on payment_requests (reads + insert only); payment
--     settles through the invoice-checkout edge function (service_role).
--  4. RPC surface: sub-account management RPCs and merchant_is_approved
--     were EXECUTE-granted to anon. They gate on auth.uid() internally
--     (anon calls fail), but unauthenticated callability is needless
--     surface on money-adjacent functions. Five trigger-only functions
--     were likewise RPC-callable by anon/authenticated; triggers do not
--     need an EXECUTE grant to fire.
--
-- ASSESSED AND DELIBERATELY NOT CHANGED (live-proven safe):
--  * handle_new_user / assign_default_role: no email-based role grant
--    exists live or at repo head (the 'admin@example.com' placeholder
--    survives only in the superseded 2025 migration 20250922130725).
--  * profiles / merchant_accounts protected columns: BEFORE UPDATE
--    triggers protect_profiles_freeze and protect_merchant_cols already
--    revert is_frozen/frozen_*/status/api_key/webhook_secret for
--    non-privileged JWT callers — proven with QA self-unfreeze and
--    self-approve attempts, both reverted.
--  * Policies written without an explicit WITH CHECK: Postgres applies
--    the USING expression as the new-row check when WITH CHECK is
--    omitted — proven live (owner-reassignment PATCHes returned 42501).
--  * has_role keeps its anon EXECUTE grant: {public}-role policies that
--    call has_role must be able to evaluate for anon callers.

-- 1. crypto_invoices: remove the anon read path entirely.
DROP POLICY "Anon can view payment-link invoices" ON public.crypto_invoices;
REVOKE SELECT ON TABLE public.crypto_invoices FROM anon;

-- 2. payment_links: remove the anon enumeration path.
DROP POLICY "Public can view active payment links" ON public.payment_links;
REVOKE SELECT ON TABLE public.payment_links FROM anon;

-- 3. payment_requests: remove the unused direct "mark paid" update path.
DROP POLICY "Payer can mark request as paid" ON public.payment_requests;

-- 4a. Sub-account + merchant-status RPCs: authenticated callers only.
REVOKE EXECUTE ON FUNCTION public.create_sub_account(text, text) FROM anon;
REVOKE EXECUTE ON FUNCTION public.close_sub_account(uuid) FROM anon;
REVOKE EXECUTE ON FUNCTION public.rename_sub_account(uuid, text) FROM anon;
REVOKE EXECUTE ON FUNCTION public.set_sub_account_status(uuid, text) FROM anon;
REVOKE EXECUTE ON FUNCTION public.sub_account_cap(uuid) FROM anon;
REVOKE EXECUTE ON FUNCTION public.merchant_is_approved(uuid) FROM anon;

-- 4b. Trigger-only functions: not callable as RPCs by anyone. (The
-- EXECUTE privilege on these came through the PUBLIC default grant, so
-- the revoke must name PUBLIC — revoking the named roles alone was a
-- silent no-op, verified live with has_function_privilege.)
REVOKE EXECUTE ON FUNCTION public.enforce_api_key_scope_allowlist() FROM anon, authenticated, PUBLIC;
REVOKE EXECUTE ON FUNCTION public.enforce_mobile_money_country() FROM anon, authenticated, PUBLIC;
REVOKE EXECUTE ON FUNCTION public.protect_crypto_account_wallet_balance() FROM anon, authenticated, PUBLIC;
REVOKE EXECUTE ON FUNCTION public.protect_kyb_review_columns() FROM anon, authenticated, PUBLIC;
REVOKE EXECUTE ON FUNCTION public.seed_merchant_rate_card() FROM anon, authenticated, PUBLIC;
