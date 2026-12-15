-- Bill-pay readiness (2026-12-15): provider columns + RLS tightening.
-- Lenco bill-pay permission is NOT yet granted for our Zambia key
-- (errorCode 13); this migration only prepares the ledger. No money
-- path is enabled by it. Design: docs/bill-pay-design.md.

ALTER TABLE public.bill_payments
  ADD COLUMN IF NOT EXISTS provider TEXT,
  ADD COLUMN IF NOT EXISTS provider_product_id TEXT,
  ADD COLUMN IF NOT EXISTS provider_reference TEXT,
  ADD COLUMN IF NOT EXISTS customer_name TEXT,
  ADD COLUMN IF NOT EXISTS token TEXT,
  ADD COLUMN IF NOT EXISTS commission NUMERIC,
  ADD COLUMN IF NOT EXISTS failure_reason TEXT,
  ADD COLUMN IF NOT EXISTS refunded_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS idempotency_key TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS bill_payments_idempotency_key_uidx
  ON public.bill_payments (idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS bill_payments_provider_reference_uidx
  ON public.bill_payments (provider, provider_reference)
  WHERE provider_reference IS NOT NULL;

-- Status vocabulary: pending -> successful | failed -> refunded.
-- Legacy rows may carry 'completed'; normalise before the CHECK.
UPDATE public.bill_payments SET status = 'successful' WHERE status = 'completed';

ALTER TABLE public.bill_payments
  DROP CONSTRAINT IF EXISTS bill_payments_status_check;
ALTER TABLE public.bill_payments
  ADD CONSTRAINT bill_payments_status_check
  CHECK (status IN ('pending', 'successful', 'failed', 'refunded'));

-- RLS: users read their own history only. The legacy FOR ALL policy
-- let a user INSERT their own 'completed' rows — writes are now
-- service-role only (edge function), which bypasses RLS.
DROP POLICY IF EXISTS "Users can manage their bill payments" ON public.bill_payments;
DROP POLICY IF EXISTS "Users can view their own bill payments" ON public.bill_payments;
CREATE POLICY "Users can view their own bill payments"
  ON public.bill_payments FOR SELECT
  USING (auth.uid() = user_id);

-- Scoped grants (2026-10-30 Supabase cutover rule): authenticated
-- SELECT only (RLS is the row gate); no anon; writes via service_role.
REVOKE ALL PRIVILEGES ON TABLE public.bill_payments FROM anon;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE, TRIGGER, REFERENCES
  ON TABLE public.bill_payments FROM authenticated;
GRANT SELECT ON TABLE public.bill_payments TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.bill_payments TO service_role;
