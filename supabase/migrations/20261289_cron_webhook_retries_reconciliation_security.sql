-- 20261289: schedule the three orphaned cron functions
-- (swarm B, 2026-12-15; backend audit D-07).
--
-- process-webhook-retries, scheduled-reconciliation and
-- security-maintenance were deployed and cron-secret gated, but no
-- pg_cron job ever called them: failed merchant webhooks never
-- retried, wallet reconciliation never ran on a schedule, and
-- security maintenance only ran when an admin invoked it by hand.
--
-- Same proven pattern as 20261286 (scheduled-payments): a
-- DB-generated token per job in private.cron_tokens, sent by
-- pg_cron as x-cron-secret, verified in-function via
-- verify_cron_token (requireCronCaller). Tokens never leave the DB.
-- The three functions were converted from requireCronSecret to
-- requireCronCaller in the same change; CRON_SECRET still works
-- for manual runs. Deploy those three functions with this
-- migration, then verify each job's first tick returns 200 in the
-- function logs (a 401 means the deploy did not land).
--
-- Verify after applying (expect 3 rows, active):
--   SELECT jobname, schedule, active FROM cron.job
--    WHERE jobname IN ('webhook-retries-runner',
--      'scheduled-reconciliation-runner',
--      'security-maintenance-runner');

INSERT INTO private.cron_tokens (name, token) VALUES
  ('webhook-retries', encode(extensions.gen_random_bytes(32), 'hex')),
  ('scheduled-reconciliation', encode(extensions.gen_random_bytes(32), 'hex')),
  ('security-maintenance', encode(extensions.gen_random_bytes(32), 'hex'))
ON CONFLICT (name) DO NOTHING;

DO $$
DECLARE
  j text;
BEGIN
  FOREACH j IN ARRAY ARRAY['webhook-retries-runner',
                           'scheduled-reconciliation-runner',
                           'security-maintenance-runner']
  LOOP
    IF EXISTS (SELECT 1 FROM cron.job WHERE jobname = j) THEN
      PERFORM cron.unschedule(j);
    END IF;
  END LOOP;
END $$;

SELECT cron.schedule(
  'webhook-retries-runner',
  '*/10 * * * *',
  $$
  SELECT net.http_post(
    url := 'https://hhxwwozpvgktuqutfkhc.supabase.co/functions/v1/process-webhook-retries',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-cron-secret',
        (SELECT token FROM private.cron_tokens
          WHERE name = 'webhook-retries')
    ),
    body := '{}'::jsonb
  );
  $$
);

SELECT cron.schedule(
  'scheduled-reconciliation-runner',
  '30 2 * * *',
  $$
  SELECT net.http_post(
    url := 'https://hhxwwozpvgktuqutfkhc.supabase.co/functions/v1/scheduled-reconciliation',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-cron-secret',
        (SELECT token FROM private.cron_tokens
          WHERE name = 'scheduled-reconciliation')
    ),
    body := '{}'::jsonb
  );
  $$
);

SELECT cron.schedule(
  'security-maintenance-runner',
  '45 3 * * *',
  $$
  SELECT net.http_post(
    url := 'https://hhxwwozpvgktuqutfkhc.supabase.co/functions/v1/security-maintenance',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-cron-secret',
        (SELECT token FROM private.cron_tokens
          WHERE name = 'security-maintenance')
    ),
    body := '{}'::jsonb
  );
  $$
);
