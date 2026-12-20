-- 20261293: developer webhook retry queue + environment segregation
-- (world-release fix wave D, 2026-12-20).
--
-- payment_link.paid (and every developer event) was at-most-once
-- behind an exactly-once claim: one attempt, no retry, a merchant
-- endpoint down for 10 seconds lost the event forever. The
-- dispatcher now ENQUEUES the delivery row (status 'pending')
-- before the first send; failures become 'retrying' with
-- next_retry_at and process-webhook-retries drains them with
-- exponential backoff (max 5 attempts, then 'failed').
--
-- environment stamps which key-environment the delivery belongs to
-- so GET /webhook-deliveries can segregate sandbox from production
-- (a sandbox key must never see live delivery URLs/status).
-- Backfilled from the endpoint row where one still exists.
--
-- No new table, so no new GRANTs (2026-10-30 grant rule): column
-- adds inherit the table's existing privileges; RLS unchanged
-- (owner SELECT only, service-role writes).

ALTER TABLE public.developer_webhook_deliveries
  ADD COLUMN IF NOT EXISTS environment TEXT
    CHECK (environment IS NULL OR environment IN ('test', 'live')),
  ADD COLUMN IF NOT EXISTS next_retry_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS last_attempt_at TIMESTAMPTZ;

UPDATE public.developer_webhook_deliveries d
SET environment = w.environment
FROM public.developer_webhooks w
WHERE d.webhook_id = w.id AND d.environment IS NULL;

CREATE INDEX IF NOT EXISTS idx_dev_wh_deliveries_retry_due
  ON public.developer_webhook_deliveries (next_retry_at)
  WHERE status IN ('pending', 'retrying');

CREATE INDEX IF NOT EXISTS idx_dev_wh_deliveries_user_env
  ON public.developer_webhook_deliveries (user_id, environment, created_at DESC);

-- Empty events list = subscribed to nothing. Rows created by the old
-- unknown-events bug may carry '{}' while their owners believe they
-- subscribed to something; they now receive nothing (never "all").
-- Owners re-register with explicit event names. No data is rewritten
-- here — silently inventing a subscription would be worse.
COMMENT ON COLUMN public.developer_webhooks.events IS
  'Explicit event names only. Empty array = subscribed to no events (never all events).';
