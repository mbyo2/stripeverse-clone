-- 20261280: retire the daily-subscription-billing cron
-- (defect wave J, 2026-12-15; backend audit D-03).
--
-- Subscriptions were removed entirely (CEO decision 2026-10-26),
-- but the pg_cron job 'daily-subscription-billing' (scheduled by
-- 20260308164607) still runs daily against process-recurring-
-- billing for plans that do not exist. Unschedule it. The
-- subscribers/subscription_usage tables and their rows stay as
-- history; nothing is deleted.
--
-- Verify after applying (expect 0 rows):
--   SELECT jobname, schedule, active FROM cron.job
--    WHERE jobname = 'daily-subscription-billing';

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'daily-subscription-billing') THEN
    PERFORM cron.unschedule('daily-subscription-billing');
  END IF;
END $$;
