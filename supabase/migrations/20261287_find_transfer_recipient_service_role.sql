-- 20261287: find_transfer_recipient service-role path
-- (integration M QA, 2026-12-15). The scheduled-payments runner
-- resolves recipients as service_role, but the RPC raised
-- 'Not authenticated' whenever auth.uid() was NULL — so even with
-- cron auth fixed (20261286) every scheduled run failed at
-- recipient resolution and no money could move. Authenticated
-- users unchanged; anon still has no EXECUTE. Body otherwise
-- byte-identical to the live definition.

CREATE OR REPLACE FUNCTION public.find_transfer_recipient(p_query text)
 RETURNS TABLE(user_id uuid, display_name text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_query text := btrim(coalesce(p_query, ''));
  v_digits text;
  v_canon text;
BEGIN
  -- Service-role callers (the scheduled-payments cron runner) have
  -- no auth.uid(); they are already past the cron-token gate.
  IF auth.uid() IS NULL
     AND coalesce(auth.role(), '') <> 'service_role' THEN
    RAISE EXCEPTION 'Not authenticated';
  END IF;
  IF v_query = '' THEN
    RETURN;
  END IF;

  -- Email path: exact, case-insensitive.
  IF position('@' IN v_query) > 0 THEN
    RETURN QUERY
    SELECT u.id,
           NULLIF(btrim(concat_ws(' ', p.first_name, p.last_name)), '')
    FROM auth.users u
    LEFT JOIN public.profiles p ON p.id = u.id
    WHERE lower(u.email) = lower(v_query)
    LIMIT 1;
    RETURN;
  END IF;

  -- Phone path.
  v_digits := regexp_replace(v_query, '\D', '', 'g');
  IF length(v_digits) < 7 THEN
    RETURN;
  END IF;

  -- Canonical Zambian form of the query (NULL when not Zambian-shaped).
  v_canon :=
    CASE
      WHEN v_digits ~ '^260\d{9}$' THEN v_digits
      WHEN v_digits ~ '^0\d{9}$' THEN '260' || substr(v_digits, 2)
      WHEN v_digits ~ '^[79]\d{8}$' THEN '260' || v_digits
      ELSE NULL
    END;

  RETURN QUERY
  SELECT p.id,
         NULLIF(btrim(concat_ws(' ', p.first_name, p.last_name)), '')
  FROM public.profiles p
  WHERE regexp_replace(coalesce(p.phone, ''), '\D', '', 'g') = v_digits
     OR (
       v_canon IS NOT NULL
       AND (
         CASE
           WHEN regexp_replace(coalesce(p.phone, ''), '\D', '', 'g') ~ '^260\d{9}$'
             THEN regexp_replace(coalesce(p.phone, ''), '\D', '', 'g')
           WHEN regexp_replace(coalesce(p.phone, ''), '\D', '', 'g') ~ '^0\d{9}$'
             THEN '260' || substr(regexp_replace(coalesce(p.phone, ''), '\D', '', 'g'), 2)
           WHEN regexp_replace(coalesce(p.phone, ''), '\D', '', 'g') ~ '^[79]\d{8}$'
             THEN '260' || regexp_replace(coalesce(p.phone, ''), '\D', '', 'g')
           ELSE NULL
         END
       ) = v_canon
     )
  LIMIT 1;
  RETURN;
END;
$function$;
