-- 20261280: exchange_rates anon SELECT — display FX conversion
-- (CEO, 2026-12-15: "pages showing 0.5 ZMW others 0.5 USD,
-- changing currency FX not working").
--
-- The currency selector now CONVERTS balances for display from the
-- exchange_rates table (CurrencyContext, read-only). Authenticated
-- users already hold SELECT (20261256) and the "Public can view
-- exchange rates" policy (USING true) already exists live — but the
-- 20261256 privilege sweep revoked ALL anon privileges on the
-- table, so before login (landing/header selector) the rate read
-- fails with 42501 and public pages cannot convert.
--
-- Exchange rates are public market data — the same figures the
-- upstream provider publishes without a key — so a SELECT-only anon
-- grant exposes nothing private. Writes stay super_admin-only via
-- the existing "Admins can manage exchange rates" policy
-- (20261275); this migration grants no INSERT/UPDATE/DELETE.

GRANT SELECT ON TABLE public.exchange_rates TO anon;
GRANT SELECT ON TABLE public.exchange_rates TO authenticated;

-- Ensure the public-read policy exists AND covers anon. Live
-- introspection (integration I, 2026-12-15) showed the existing
-- policy is TO authenticated only, so the anon GRANT above alone
-- would still return zero rows pre-login; widen it to public
-- (anon + authenticated). SELECT-only, USING (true): exchange
-- rates are public market data, writes stay super_admin-only.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'exchange_rates'
      AND policyname = 'Public can view exchange rates'
  ) THEN
    CREATE POLICY "Public can view exchange rates"
      ON public.exchange_rates
      FOR SELECT
      TO public
      USING (true);
  END IF;
END $$;

ALTER POLICY "Public can view exchange rates"
  ON public.exchange_rates
  TO public;
