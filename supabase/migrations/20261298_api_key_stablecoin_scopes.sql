-- 20261298: widen api_keys scope allowlist with stablecoin scopes.
--
-- Stream F (20261294-97 integration) added stablecoins:read/deposit/
-- withdraw/convert to the edge allowlist (connector-config.ts) but
-- the DB trigger enforce_api_key_scope_allowlist (20261269/20261271)
-- still refused them: live QA proof 2026-12-20, generate-api-key
-- with stablecoins:read -> 500 internal_error (trigger 42501 mapped
-- by the generic catch), default scopes mint fine.
--
-- Security property preserved: stablecoin money scopes are explicit
-- opt-in (never in DEFAULT_KEY_SCOPES, never pre-checked in UI); a
-- withdraw-scoped key only QUEUES a reserve-first withdrawal for
-- super-admin approval + CEO hot-wallet signing, and every call
-- re-checks the custodial gate (409 while flags off / XPUB absent).
-- Everything not listed is still refused with 42501.

CREATE OR REPLACE FUNCTION public.enforce_api_key_scope_allowlist()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
BEGIN
  IF TG_OP = 'INSERT'
     OR (TG_OP = 'UPDATE' AND NEW.scopes IS DISTINCT FROM OLD.scopes) THEN
    IF NEW.scopes IS NOT NULL AND NOT (NEW.scopes <@ ARRAY[
      'config:read',
      'wallets:read', 'transactions:read',
      'payment_links:read', 'payment_links:write',
      'transfers:write', 'bitcoin:read',
      'invoices:create', 'invoices:read',
      'webhooks:manage', 'webhooks:read', 'webhooks:write',
      'mobile_money:create', 'mobile_money:read',
      'stablecoins:read', 'stablecoins:deposit',
      'stablecoins:withdraw', 'stablecoins:convert'
    ]) THEN
      RAISE EXCEPTION 'scope_not_available: API keys can never change settlement details or manage other keys; money scopes must be requested explicitly.'
        USING ERRCODE = '42501';
    END IF;
  END IF;
  RETURN NEW;
END;
$function$;
