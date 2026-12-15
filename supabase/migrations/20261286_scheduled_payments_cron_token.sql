-- 20261286: scheduled-payments runner cron auth (integration M QA,
-- 2026-12-15). The pg_cron job sent no x-cron-secret header while
-- the function required CRON_SECRET, so every */5 tick 401'd and
-- no scheduled payment could ever run (pre-existing; the anti-fake
-- runner from wave L inherits the same guard). Mirror the proven
-- momo-reconcile pattern: a DB-generated token in
-- private.cron_tokens, sent by pg_cron, verified in-function via
-- verify_cron_token (requireCronCaller). Token never leaves the DB.

INSERT INTO private.cron_tokens (name, token)
VALUES ('scheduled-payments',
        encode(extensions.gen_random_bytes(32), 'hex'))
ON CONFLICT (name) DO NOTHING;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM cron.job
             WHERE jobname = 'scheduled-payments-runner') THEN
    PERFORM cron.unschedule('scheduled-payments-runner');
  END IF;
END $$;

SELECT cron.schedule(
  'scheduled-payments-runner',
  '*/5 * * * *',
  $$
  SELECT net.http_post(
    url := 'https://hhxwwozpvgktuqutfkhc.supabase.co/functions/v1/process-scheduled-payments',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-cron-secret',
        (SELECT token FROM private.cron_tokens
          WHERE name = 'scheduled-payments')
    ),
    body := '{}'::jsonb
  );
  $$
);
