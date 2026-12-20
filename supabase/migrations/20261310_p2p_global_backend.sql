-- =====================================================================
-- 20261310_p2p_global_backend.sql  (Stream C, 2026-12-20)
-- Binance-like GLOBAL P2P backend, additive over the live ZMW/BTC core.
--
-- Live-first facts this was written against (introspected 2026-12-20,
-- paymentgetway): p2p_ads/p2p_orders fiat_currency CHECK = 'ZMW' only,
-- asset CHECK BTC|USDT, payment methods type mobile_money|bank only,
-- escrow lock trio BTC-only (p2p_wallets), stable_p2p_lock/settle
-- exist (20261295) but unwired, p2p_enabled=true, p2p_fee_percent=0.5,
-- 0 ads / 0 orders / 0 payment methods live, stable_config all false.
--
-- TRUTHFULNESS RULE: registry rows are DATA. A country/currency/rail
-- is enabled=true only where the rail is real for user-to-user fiat
-- payment today (Zambia MTN/Airtel/Zamtel/bank — the existing live
-- marketplace). Every global rail ships enabled=false; a super_admin
-- enables one only after legal/ops sign-off (p2p_global_set_registry,
-- audited). No ads, orders, ratings or liquidity are seeded. USDT/USDC
-- ads/orders additionally refuse until stable_config.p2p_stable_enabled
-- (custody XPUB + float gate from the stablecoin swarm) — enabling a
-- rail never enables stablecoin custody.
--
-- Money path: BTC escrow reuses p2p_wallets available/balance semantics
-- (lock: available-=amt; release: seller balance-=amt, buyer net,
-- fee to earliest-admin operator wallet, T+1 withdrawal hold;
-- refund: available+=amt). USDT/USDC escrow reuses stable_p2p_lock /
-- stable_p2p_settle (double-entry journals); partial stable release
-- splits the hold with mirrored journals. Exactly-once: order row
-- FOR UPDATE + status machine + fingerprinted idempotency keys;
-- double-settle raises. All RPCs service_role EXECUTE only (triple
-- revoke); clients read via RLS, never write.
-- =====================================================================

-- ── 1. Registry: countries / currencies / payment rails ─────────────
CREATE TABLE IF NOT EXISTS public.p2p_countries (
  iso2 TEXT PRIMARY KEY CHECK (iso2 ~ '^[A-Z]{2}$'),
  name TEXT NOT NULL,
  default_currency TEXT NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT false,
  sanctions_blocked BOOLEAN NOT NULL DEFAULT false,
  min_kyc_tier TEXT NOT NULL DEFAULT 'T1' CHECK (min_kyc_tier IN ('T1','T2','T3')),
  notes TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS public.p2p_currencies (
  code TEXT PRIMARY KEY CHECK (code ~ '^[A-Z]{3}$'),
  name TEXT NOT NULL,
  decimals INTEGER NOT NULL DEFAULT 2 CHECK (decimals BETWEEN 0 AND 4),
  enabled BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS public.p2p_payment_rails (
  code TEXT PRIMARY KEY CHECK (code ~ '^[a-z0-9_]+$'),
  country_iso2 TEXT NOT NULL REFERENCES public.p2p_countries(iso2),
  currency_code TEXT NOT NULL REFERENCES public.p2p_currencies(code),
  display_name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN
    ('mobile_money','bank','instant_bank','wallet','card','cash')),
  enabled BOOLEAN NOT NULL DEFAULT false,
  -- Reversible rails (PayPal/card) can charge back after release:
  -- orders on them carry a fraud/chargeback hold window.
  reversible BOOLEAN NOT NULL DEFAULT false,
  chargeback_hold_hours INTEGER NOT NULL DEFAULT 24
    CHECK (chargeback_hold_hours BETWEEN 0 AND 2160),
  typical_settle_minutes INTEGER NOT NULL DEFAULT 30
    CHECK (typical_settle_minutes BETWEEN 1 AND 10080),
  requires_name_match BOOLEAN NOT NULL DEFAULT true,
  account_hint TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS public.p2p_fee_schedule (
  asset TEXT NOT NULL CHECK (asset IN ('BTC','USDT','USDC')),
  currency_code TEXT NOT NULL REFERENCES public.p2p_currencies(code),
  fee_bps INTEGER NOT NULL DEFAULT 50 CHECK (fee_bps BETWEEN 0 AND 500),
  enabled BOOLEAN NOT NULL DEFAULT false,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (asset, currency_code)
);
CREATE TABLE IF NOT EXISTS public.p2p_kyc_limit_schedule (
  tier TEXT NOT NULL CHECK (tier IN ('T1','T2','T3')),
  currency_code TEXT NOT NULL REFERENCES public.p2p_currencies(code),
  daily_cap NUMERIC NOT NULL CHECK (daily_cap >= 0),
  max_order NUMERIC NOT NULL CHECK (max_order >= 0),
  max_open_orders INTEGER NOT NULL DEFAULT 5 CHECK (max_open_orders BETWEEN 1 AND 50),
  max_orders_per_day INTEGER NOT NULL DEFAULT 20 CHECK (max_orders_per_day BETWEEN 1 AND 200),
  max_orders_per_hour INTEGER NOT NULL DEFAULT 10 CHECK (max_orders_per_hour BETWEEN 1 AND 100),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tier, currency_code)
);

INSERT INTO public.p2p_currencies (code,name,decimals,enabled) VALUES
  ('ZMW','Zambian kwacha',2,true),
  ('USD','US dollar',2,false),('EUR','Euro',2,false),('GBP','Pound sterling',2,false),
  ('KES','Kenyan shilling',2,false),('NGN','Nigerian naira',2,false),
  ('ZAR','South African rand',2,false),('GHS','Ghanaian cedi',2,false),
  ('AED','UAE dirham',2,false),('INR','Indian rupee',2,false),
  ('BRL','Brazilian real',2,false),('MXN','Mexican peso',2,false),
  ('TRY','Turkish lira',2,false),('EGP','Egyptian pound',2,false)
ON CONFLICT (code) DO NOTHING;

INSERT INTO public.p2p_countries (iso2,name,default_currency,enabled,notes) VALUES
  ('ZM','Zambia','ZMW',true,'Live marketplace; user-to-user fiat, platform escrows crypto only'),
  ('KE','Kenya','KES',false,'Data only — enable after legal/ops sign-off'),
  ('NG','Nigeria','NGN',false,'Data only'),('ZA','South Africa','ZAR',false,'Data only'),
  ('GH','Ghana','GHS',false,'Data only'),('GB','United Kingdom','GBP',false,'Data only'),
  ('DE','Germany','EUR',false,'SEPA area data only'),('FR','France','EUR',false,'SEPA area data only'),
  ('US','United States','USD',false,'Data only — state licensing review required'),
  ('AE','United Arab Emirates','AED',false,'Data only'),('IN','India','INR',false,'Data only'),
  ('BR','Brazil','BRL',false,'Data only'),('MX','Mexico','MXN',false,'Data only'),
  ('TR','Türkiye','TRY',false,'Data only'),('EG','Egypt','EGP',false,'Data only')
ON CONFLICT (iso2) DO NOTHING;

-- Zambia rails enabled (real today); every global rail disabled.
INSERT INTO public.p2p_payment_rails
  (code,country_iso2,currency_code,display_name,kind,enabled,reversible,chargeback_hold_hours,typical_settle_minutes,account_hint) VALUES
  ('zm_mtn_momo','ZM','ZMW','MTN Mobile Money','mobile_money',true,false,24,15,'MTN number'),
  ('zm_airtel_money','ZM','ZMW','Airtel Money','mobile_money',true,false,24,15,'Airtel number'),
  ('zm_zamtel_money','ZM','ZMW','Zamtel Kwacha','mobile_money',true,false,24,30,'Zamtel number'),
  ('zm_bank_transfer','ZM','ZMW','Bank transfer (Zambia)','bank',true,false,24,120,'Account number + bank'),
  ('ke_mpesa','KE','KES','M-Pesa','mobile_money',false,false,24,15,'M-Pesa number'),
  ('ng_bank_transfer','NG','NGN','Bank transfer (Nigeria)','instant_bank',false,false,24,30,'Account number + bank'),
  ('za_eft','ZA','ZAR','EFT (South Africa)','bank',false,false,24,240,'Account number + branch'),
  ('gh_momo','GH','GHS','Mobile Money (Ghana)','mobile_money',false,false,24,15,'MoMo number'),
  ('eu_sepa','DE','EUR','SEPA transfer','bank',false,false,72,1440,'IBAN'),
  ('eu_sepa_instant','FR','EUR','SEPA Instant','instant_bank',false,false,72,10,'IBAN'),
  ('gb_faster_payments','GB','GBP','Faster Payments','instant_bank',false,false,72,10,'Sort code + account'),
  ('us_ach','US','USD','ACH','bank',false,true,720,4320,'Routing + account'),
  ('us_wire','US','USD','Domestic wire','bank',false,false,72,240,'Routing + account'),
  ('intl_paypal','US','USD','PayPal','wallet',false,true,720,30,'PayPal email — chargeback risk'),
  ('intl_wise','GB','GBP','Wise','wallet',false,true,336,60,'Wise email/tag'),
  ('intl_revolut','GB','GBP','Revolut','wallet',false,true,336,15,'Revtag'),
  ('ae_bank_transfer','AE','AED','Bank transfer (UAE)','bank',false,false,72,240,'IBAN'),
  ('in_upi','IN','INR','UPI','instant_bank',false,false,24,10,'UPI ID'),
  ('br_pix','BR','BRL','Pix','instant_bank',false,false,24,10,'Pix key'),
  ('mx_spei','MX','MXN','SPEI','instant_bank',false,false,24,30,'CLABE'),
  ('tr_bank_transfer','TR','TRY','Bank transfer (Türkiye)','instant_bank',false,false,24,30,'IBAN'),
  ('eg_wallet','EG','EGP','Mobile wallet (Egypt)','mobile_money',false,false,24,30,'Wallet number')
ON CONFLICT (code) DO NOTHING;

-- Fee: existing live truth is 0.5% (platform_settings.p2p_fee_percent).
INSERT INTO public.p2p_fee_schedule (asset,currency_code,fee_bps,enabled) VALUES
  ('BTC','ZMW',50,true),('USDT','ZMW',50,true),('USDC','ZMW',50,true)
ON CONFLICT (asset,currency_code) DO NOTHING;
INSERT INTO public.p2p_fee_schedule (asset,currency_code,fee_bps,enabled)
SELECT a.asset, c.code, 50, false
FROM (VALUES ('BTC'),('USDT'),('USDC')) AS a(asset)
CROSS JOIN public.p2p_currencies c WHERE c.code <> 'ZMW'
ON CONFLICT (asset,currency_code) DO NOTHING;

-- KYC limits: ZMW rows mirror live p2p_effective_limits exactly.
INSERT INTO public.p2p_kyc_limit_schedule
  (tier,currency_code,daily_cap,max_order) VALUES
  ('T1','ZMW',2000,1000),('T2','ZMW',50000,10000),('T3','ZMW',250000,100000),
  ('T1','USD',100,50),('T2','USD',2000,500),('T3','USD',10000,5000),
  ('T1','EUR',100,50),('T2','EUR',2000,500),('T3','EUR',10000,5000),
  ('T1','GBP',100,50),('T2','GBP',2000,500),('T3','GBP',10000,5000)
ON CONFLICT (tier,currency_code) DO NOTHING;

-- ── 2. Merchant tiers, ratings, appeals, fraud holds, partials ──────
CREATE TABLE IF NOT EXISTS public.p2p_merchant_profiles (
  user_id UUID PRIMARY KEY,
  merchant_tier TEXT NOT NULL DEFAULT 'standard'
    CHECK (merchant_tier IN ('standard','verified','pro','block')),
  status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active','suspended','revoked')),
  tier_reason TEXT,
  tier_set_by UUID,
  tier_set_at TIMESTAMPTZ,
  orders_completed INTEGER NOT NULL DEFAULT 0 CHECK (orders_completed >= 0),
  orders_cancelled INTEGER NOT NULL DEFAULT 0 CHECK (orders_cancelled >= 0),
  orders_expired INTEGER NOT NULL DEFAULT 0 CHECK (orders_expired >= 0),
  disputes_lost INTEGER NOT NULL DEFAULT 0 CHECK (disputes_lost >= 0),
  rating_sum INTEGER NOT NULL DEFAULT 0 CHECK (rating_sum >= 0),
  rating_count INTEGER NOT NULL DEFAULT 0 CHECK (rating_count >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS public.p2p_ratings (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID NOT NULL REFERENCES public.p2p_orders(id),
  rater_id UUID NOT NULL,
  ratee_id UUID NOT NULL CHECK (ratee_id <> rater_id),
  stars INTEGER NOT NULL CHECK (stars BETWEEN 1 AND 5),
  tags TEXT[] NOT NULL DEFAULT '{}',
  comment TEXT CHECK (comment IS NULL OR length(comment) <= 500),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (order_id, rater_id)
);
CREATE TABLE IF NOT EXISTS public.p2p_dispute_appeals (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  dispute_id UUID NOT NULL UNIQUE REFERENCES public.p2p_disputes(id),
  order_id UUID NOT NULL REFERENCES public.p2p_orders(id),
  appellant_id UUID NOT NULL,
  grounds TEXT NOT NULL CHECK (length(grounds) BETWEEN 10 AND 4000),
  status TEXT NOT NULL DEFAULT 'open'
    CHECK (status IN ('open','upheld','overturned','withdrawn')),
  hold_id UUID,
  original_status TEXT,
  decided_by UUID,
  decided_at TIMESTAMPTZ,
  decision_notes TEXT,
  idempotency_key TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS public.p2p_fraud_holds (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL,
  order_id UUID REFERENCES public.p2p_orders(id),
  asset TEXT NOT NULL CHECK (asset IN ('BTC','USDT','USDC')),
  amount_minor BIGINT NOT NULL CHECK (amount_minor > 0),
  reason TEXT NOT NULL CHECK (reason IN
    ('chargeback','fraud_review','appeal','payment_reversal','admin')),
  status TEXT NOT NULL DEFAULT 'held'
    CHECK (status IN ('held','released','forfeited')),
  placed_by UUID,
  beneficiary_id UUID,
  idempotency_key TEXT NOT NULL,
  expires_at TIMESTAMPTZ,
  resolved_at TIMESTAMPTZ,
  resolved_by UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (user_id, idempotency_key)
);
CREATE TABLE IF NOT EXISTS public.p2p_partial_releases (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID NOT NULL REFERENCES public.p2p_orders(id),
  released_minor BIGINT NOT NULL CHECK (released_minor > 0),
  fee_minor BIGINT NOT NULL DEFAULT 0 CHECK (fee_minor >= 0),
  remaining_after_minor BIGINT NOT NULL CHECK (remaining_after_minor >= 0),
  idempotency_key TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (order_id, idempotency_key)
);
CREATE TABLE IF NOT EXISTS public.p2p_idempotency_keys (
  actor_id UUID NOT NULL,
  action TEXT NOT NULL,
  idempotency_key TEXT NOT NULL CHECK (length(idempotency_key) BETWEEN 8 AND 100),
  fingerprint TEXT NOT NULL,
  result JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (actor_id, action, idempotency_key)
);
CREATE INDEX IF NOT EXISTS idx_p2p_ratings_ratee ON public.p2p_ratings(ratee_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_p2p_fraud_holds_user ON public.p2p_fraud_holds(user_id, status);
CREATE INDEX IF NOT EXISTS idx_p2p_rails_country ON public.p2p_payment_rails(country_iso2, enabled);

-- ── 3. Widen live tables (additive; legacy columns stay populated) ──
ALTER TABLE public.p2p_ads
  ADD COLUMN IF NOT EXISTS country_code TEXT NOT NULL DEFAULT 'ZM',
  ADD COLUMN IF NOT EXISTS remaining_amount_minor BIGINT,
  ADD COLUMN IF NOT EXISTS payment_rail_codes TEXT[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS auto_reply TEXT CHECK (auto_reply IS NULL OR length(auto_reply) <= 1000),
  ADD COLUMN IF NOT EXISTS merchant_only BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS min_completion_bps INTEGER NOT NULL DEFAULT 0
    CHECK (min_completion_bps BETWEEN 0 AND 10000);
UPDATE public.p2p_ads SET remaining_amount_minor = total_amount_minor
 WHERE remaining_amount_minor IS NULL;
ALTER TABLE public.p2p_orders
  ADD COLUMN IF NOT EXISTS country_code TEXT NOT NULL DEFAULT 'ZM',
  ADD COLUMN IF NOT EXISTS fiat_amount NUMERIC,
  ADD COLUMN IF NOT EXISTS price_fiat NUMERIC,
  ADD COLUMN IF NOT EXISTS fee_bps INTEGER NOT NULL DEFAULT 50 CHECK (fee_bps BETWEEN 0 AND 500),
  ADD COLUMN IF NOT EXISTS payment_rail_code TEXT,
  ADD COLUMN IF NOT EXISTS stable_hold_id UUID,
  ADD COLUMN IF NOT EXISTS escrow_remaining_minor BIGINT,
  ADD COLUMN IF NOT EXISTS released_minor BIGINT NOT NULL DEFAULT 0 CHECK (released_minor >= 0),
  ADD COLUMN IF NOT EXISTS chargeback_hold_until TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS idempotency_fingerprint TEXT;
UPDATE public.p2p_orders SET fiat_amount = fiat_amount_zmw,
  price_fiat = price_zmw, escrow_remaining_minor = crypto_amount_minor
 WHERE fiat_amount IS NULL;
ALTER TABLE public.p2p_payment_methods
  ADD COLUMN IF NOT EXISTS country_code TEXT NOT NULL DEFAULT 'ZM',
  ADD COLUMN IF NOT EXISTS currency_code TEXT NOT NULL DEFAULT 'ZMW',
  ADD COLUMN IF NOT EXISTS rail_code TEXT,
  ADD COLUMN IF NOT EXISTS details JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE public.p2p_disputes
  ADD COLUMN IF NOT EXISTS appeal_deadline_at TIMESTAMPTZ;

-- Widen CHECKs by name (live names introspected; IF EXISTS guards).
DO $$
DECLARE r RECORD;
BEGIN
  FOR r IN SELECT conname, conrelid::regclass::text AS tbl
           FROM pg_constraint
           WHERE connamespace = 'public'::regnamespace AND contype = 'c'
             AND conname IN ('p2p_ads_asset_check','p2p_ads_fiat_currency_check',
               'p2p_ads_price_type_check','p2p_orders_asset_check',
               'p2p_orders_fiat_currency_check','p2p_orders_status_check',
               'p2p_escrow_holds_asset_check','p2p_withdrawal_holds_asset_check',
               'p2p_payment_methods_type_check','p2p_disputes_status_check')
  LOOP
    EXECUTE format('ALTER TABLE public.%I DROP CONSTRAINT %I', r.tbl, r.conname);
  END LOOP;
END $$;
ALTER TABLE public.p2p_ads ADD CONSTRAINT p2p_ads_asset_check
  CHECK (asset IN ('BTC','USDT','USDC'));
ALTER TABLE public.p2p_ads ADD CONSTRAINT p2p_ads_fiat_currency_check
  CHECK (fiat_currency ~ '^[A-Z]{3}$');
ALTER TABLE public.p2p_ads ADD CONSTRAINT p2p_ads_price_type_check
  CHECK (price_type IN ('fixed','margin','floating'));
ALTER TABLE public.p2p_orders ADD CONSTRAINT p2p_orders_asset_check
  CHECK (asset IN ('BTC','USDT','USDC'));
ALTER TABLE public.p2p_orders ADD CONSTRAINT p2p_orders_fiat_currency_check
  CHECK (fiat_currency ~ '^[A-Z]{3}$');
ALTER TABLE public.p2p_orders ADD CONSTRAINT p2p_orders_status_check
  CHECK (status IN ('escrow_locked','paid_marked','partially_released',
    'disputed','completed','refunded','cancelled_unpaid','expired_unpaid'));
ALTER TABLE public.p2p_escrow_holds ADD CONSTRAINT p2p_escrow_holds_asset_check
  CHECK (asset IN ('BTC','USDT','USDC'));
ALTER TABLE public.p2p_withdrawal_holds ADD CONSTRAINT p2p_withdrawal_holds_asset_check
  CHECK (asset IN ('BTC','USDT','USDC'));
ALTER TABLE public.p2p_payment_methods ADD CONSTRAINT p2p_payment_methods_type_check
  CHECK (type IN ('mobile_money','bank','instant_bank','wallet','card','cash'));
ALTER TABLE public.p2p_disputes ADD CONSTRAINT p2p_disputes_status_check
  CHECK (status IN ('open','appealed','ruled_release','ruled_refund',
    'negotiated_release','negotiated_refund'));

-- ── 4. RLS + scoped grants (no client writes anywhere) ──────────────
ALTER TABLE public.p2p_countries ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.p2p_currencies ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.p2p_payment_rails ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.p2p_fee_schedule ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.p2p_kyc_limit_schedule ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.p2p_merchant_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.p2p_ratings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.p2p_dispute_appeals ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.p2p_fraud_holds ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.p2p_partial_releases ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.p2p_idempotency_keys ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Registry countries are readable" ON public.p2p_countries;
CREATE POLICY "Registry countries are readable" ON public.p2p_countries
  FOR SELECT TO anon, authenticated USING (true);
DROP POLICY IF EXISTS "Registry currencies are readable" ON public.p2p_currencies;
CREATE POLICY "Registry currencies are readable" ON public.p2p_currencies
  FOR SELECT TO anon, authenticated USING (true);
DROP POLICY IF EXISTS "Registry rails are readable" ON public.p2p_payment_rails;
CREATE POLICY "Registry rails are readable" ON public.p2p_payment_rails
  FOR SELECT TO anon, authenticated USING (true);
DROP POLICY IF EXISTS "Fee schedule is readable" ON public.p2p_fee_schedule;
CREATE POLICY "Fee schedule is readable" ON public.p2p_fee_schedule
  FOR SELECT TO anon, authenticated USING (true);
DROP POLICY IF EXISTS "KYC schedule is readable" ON public.p2p_kyc_limit_schedule;
CREATE POLICY "KYC schedule is readable" ON public.p2p_kyc_limit_schedule
  FOR SELECT TO authenticated USING (true);
-- Merchant profile = aggregate counters only (no PII): public browse.
DROP POLICY IF EXISTS "Merchant aggregates are readable" ON public.p2p_merchant_profiles;
CREATE POLICY "Merchant aggregates are readable" ON public.p2p_merchant_profiles
  FOR SELECT TO anon, authenticated USING (true);
DROP POLICY IF EXISTS "Ratings are readable" ON public.p2p_ratings;
CREATE POLICY "Ratings are readable" ON public.p2p_ratings
  FOR SELECT TO authenticated USING (true);
DROP POLICY IF EXISTS "Appeal parties can view appeals" ON public.p2p_dispute_appeals;
CREATE POLICY "Appeal parties can view appeals" ON public.p2p_dispute_appeals
  FOR SELECT TO authenticated USING (
    appellant_id = (SELECT auth.uid())
    OR EXISTS (SELECT 1 FROM public.p2p_orders o
               WHERE o.id = p2p_dispute_appeals.order_id
                 AND (SELECT auth.uid()) IN (o.advertiser_id, o.taker_id))
    OR public.p2p_is_admin((SELECT auth.uid())));
DROP POLICY IF EXISTS "Users can view their own fraud holds" ON public.p2p_fraud_holds;
CREATE POLICY "Users can view their own fraud holds" ON public.p2p_fraud_holds
  FOR SELECT TO authenticated USING (
    user_id = (SELECT auth.uid()) OR public.p2p_is_admin((SELECT auth.uid())));
DROP POLICY IF EXISTS "Order parties can view partial releases" ON public.p2p_partial_releases;
CREATE POLICY "Order parties can view partial releases" ON public.p2p_partial_releases
  FOR SELECT TO authenticated USING (
    EXISTS (SELECT 1 FROM public.p2p_orders o
            WHERE o.id = p2p_partial_releases.order_id
              AND (SELECT auth.uid()) IN (o.advertiser_id, o.taker_id))
    OR public.p2p_is_admin((SELECT auth.uid())));
-- p2p_idempotency_keys: no client policy at all (service-role only).

REVOKE ALL ON public.p2p_countries, public.p2p_currencies,
  public.p2p_payment_rails, public.p2p_fee_schedule,
  public.p2p_kyc_limit_schedule, public.p2p_merchant_profiles,
  public.p2p_ratings, public.p2p_dispute_appeals, public.p2p_fraud_holds,
  public.p2p_partial_releases, public.p2p_idempotency_keys
  FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.p2p_countries, public.p2p_currencies,
  public.p2p_payment_rails, public.p2p_fee_schedule,
  public.p2p_merchant_profiles TO anon, authenticated;
GRANT SELECT ON public.p2p_kyc_limit_schedule, public.p2p_ratings,
  public.p2p_dispute_appeals, public.p2p_fraud_holds,
  public.p2p_partial_releases TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.p2p_countries,
  public.p2p_currencies, public.p2p_payment_rails, public.p2p_fee_schedule,
  public.p2p_kyc_limit_schedule, public.p2p_merchant_profiles,
  public.p2p_ratings, public.p2p_dispute_appeals, public.p2p_fraud_holds,
  public.p2p_partial_releases, public.p2p_idempotency_keys TO service_role;

-- Public merchant stats: completion = completed / (completed +
-- cancelled + expired); NULL (not 0, not 100) until a terminal order.
CREATE OR REPLACE VIEW public.p2p_merchant_stats
WITH (security_invoker = true) AS
SELECT m.user_id, m.merchant_tier, m.status,
  m.orders_completed, m.orders_cancelled, m.orders_expired,
  m.disputes_lost, m.rating_count,
  CASE WHEN m.rating_count > 0
       THEN round(m.rating_sum::numeric / m.rating_count, 2) END AS avg_stars,
  CASE WHEN (m.orders_completed + m.orders_cancelled + m.orders_expired) > 0
       THEN round(10000::numeric * m.orders_completed
         / (m.orders_completed + m.orders_cancelled + m.orders_expired))::integer
       END AS completion_bps
FROM public.p2p_merchant_profiles m;
REVOKE ALL ON public.p2p_merchant_stats FROM PUBLIC;
GRANT SELECT ON public.p2p_merchant_stats TO anon, authenticated, service_role;

-- ── 5. Helpers: idempotency, merchant ensure, limits/velocity ──────
CREATE OR REPLACE FUNCTION public.p2p_global_idem_claim(
  p_actor_id uuid, p_action text, p_key text, p_fingerprint text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_row public.p2p_idempotency_keys%ROWTYPE;
BEGIN
  IF p_key IS NULL OR length(p_key) < 8 OR length(p_key) > 100 THEN
    RAISE EXCEPTION 'idempotency_key_required: an 8-100 character idempotency key is required';
  END IF;
  INSERT INTO public.p2p_idempotency_keys (actor_id, action, idempotency_key, fingerprint)
  VALUES (p_actor_id, p_action, p_key, p_fingerprint)
  ON CONFLICT (actor_id, action, idempotency_key) DO NOTHING
  RETURNING * INTO v_row;
  IF v_row.actor_id IS NOT NULL THEN RETURN NULL; END IF; -- fresh claim
  SELECT * INTO v_row FROM public.p2p_idempotency_keys
  WHERE actor_id = p_actor_id AND action = p_action AND idempotency_key = p_key
  FOR UPDATE;
  IF v_row.fingerprint <> p_fingerprint THEN
    RAISE EXCEPTION 'idempotency_conflict: idempotency key already used with different parameters';
  END IF;
  IF v_row.result IS NULL THEN
    RAISE EXCEPTION 'idempotency_in_progress: this request is already being processed';
  END IF;
  RETURN v_row.result || jsonb_build_object('idempotent_replay', true);
END $$;

CREATE OR REPLACE FUNCTION public.p2p_global_idem_store(
  p_actor_id uuid, p_action text, p_key text, p_result jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  UPDATE public.p2p_idempotency_keys SET result = p_result
  WHERE actor_id = p_actor_id AND action = p_action AND idempotency_key = p_key;
  RETURN p_result;
END $$;

CREATE OR REPLACE FUNCTION public.p2p_global_ensure_merchant(p_user_id uuid)
RETURNS public.p2p_merchant_profiles
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_row public.p2p_merchant_profiles%ROWTYPE;
BEGIN
  INSERT INTO public.p2p_merchant_profiles (user_id) VALUES (p_user_id)
  ON CONFLICT (user_id) DO NOTHING;
  SELECT * INTO v_row FROM public.p2p_merchant_profiles
  WHERE user_id = p_user_id FOR UPDATE;
  RETURN v_row;
END $$;

-- Tier + schedule + velocity usage for one currency. Currency/country
-- disabled or no schedule row => can_trade=false (honest refusal).
CREATE OR REPLACE FUNCTION public.p2p_global_limits(
  p_user_id uuid, p_currency_code text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_tier text; v_cur public.p2p_currencies%ROWTYPE;
  v_sched public.p2p_kyc_limit_schedule%ROWTYPE;
  v_enabled boolean := false; v_frozen boolean := false;
  v_open integer := 0; v_today integer := 0; v_hour integer := 0;
  v_used numeric := 0; v_reasons text[] := ARRAY[]::text[];
BEGIN
  v_tier := public.p2p_kyc_tier(p_user_id);
  SELECT * INTO v_cur FROM public.p2p_currencies WHERE code = upper(p_currency_code);
  SELECT COALESCE(s.p2p_enabled, false) INTO v_enabled
  FROM public.platform_settings s WHERE s.id;
  SELECT COALESCE(p.is_frozen, false) INTO v_frozen
  FROM public.profiles p WHERE p.id = p_user_id;
  IF v_cur.code IS NULL OR NOT v_cur.enabled THEN
    v_reasons := array_append(v_reasons, 'currency_not_enabled');
  END IF;
  IF NOT COALESCE(v_enabled, false) THEN
    v_reasons := array_append(v_reasons, 'marketplace_paused');
  END IF;
  IF COALESCE(v_frozen, false) THEN
    v_reasons := array_append(v_reasons, 'account_frozen');
  END IF;
  SELECT * INTO v_sched FROM public.p2p_kyc_limit_schedule
  WHERE tier = v_tier AND currency_code = upper(p_currency_code);
  IF v_sched.tier IS NULL THEN
    v_reasons := array_append(v_reasons, 'kyc_required');
  END IF;
  SELECT
    count(*) FILTER (WHERE o.status IN ('escrow_locked','paid_marked','partially_released','disputed')),
    count(*) FILTER (WHERE o.created_at >= date_trunc('day', now())),
    count(*) FILTER (WHERE o.created_at >= now() - interval '1 hour'),
    COALESCE(sum(o.fiat_amount) FILTER (
      WHERE o.fiat_currency = upper(p_currency_code)
        AND o.created_at >= date_trunc('day', now())
        AND o.status IN ('escrow_locked','paid_marked','partially_released','disputed','completed')), 0)
  INTO v_open, v_today, v_hour, v_used
  FROM public.p2p_orders o
  WHERE p_user_id IN (o.advertiser_id, o.taker_id);
  IF v_sched.tier IS NOT NULL THEN
    IF v_open >= v_sched.max_open_orders THEN
      v_reasons := array_append(v_reasons, 'too_many_open_orders');
    END IF;
    IF v_today >= v_sched.max_orders_per_day THEN
      v_reasons := array_append(v_reasons, 'daily_order_cap_reached');
    END IF;
    IF v_hour >= v_sched.max_orders_per_hour THEN
      v_reasons := array_append(v_reasons, 'hourly_velocity_cap_reached');
    END IF;
  END IF;
  RETURN jsonb_build_object(
    'tier', v_tier, 'currency', upper(p_currency_code),
    'can_trade', cardinality(v_reasons) = 0, 'reasons', to_jsonb(v_reasons),
    'daily_cap', v_sched.daily_cap, 'max_order', v_sched.max_order,
    'daily_used', v_used, 'open_orders', v_open,
    'orders_today', v_today, 'orders_last_hour', v_hour,
    'max_open_orders', v_sched.max_open_orders);
END $$;

-- ── 6. Payment method on an enabled rail ────────────────────────────
CREATE OR REPLACE FUNCTION public.p2p_global_create_payment_method(
  p_user_id uuid, p_rail_code text, p_account_number text,
  p_account_name text, p_bank_name text DEFAULT NULL,
  p_details jsonb DEFAULT '{}'::jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_rail public.p2p_payment_rails%ROWTYPE;
  v_country public.p2p_countries%ROWTYPE;
  v_row public.p2p_payment_methods%ROWTYPE;
BEGIN
  SELECT * INTO v_rail FROM public.p2p_payment_rails WHERE code = p_rail_code;
  IF v_rail.code IS NULL THEN
    RAISE EXCEPTION 'rail_not_found: unknown payment method';
  END IF;
  SELECT * INTO v_country FROM public.p2p_countries WHERE iso2 = v_rail.country_iso2;
  IF NOT v_rail.enabled OR NOT v_country.enabled OR v_country.sanctions_blocked THEN
    RAISE EXCEPTION 'rail_not_enabled: % is not available yet', v_rail.display_name;
  END IF;
  IF length(trim(COALESCE(p_account_number,''))) < 4
     OR length(trim(COALESCE(p_account_name,''))) < 2 THEN
    RAISE EXCEPTION 'invalid_payment_method: account number and account name are required';
  END IF;
  -- verified_name_match stays false: we never claim a name check we
  -- did not run. Counterparties see the attested name + rail hint.
  INSERT INTO public.p2p_payment_methods
    (user_id, type, account_number, account_number_norm, account_name,
     bank_name, status, verified_name_match, country_code, currency_code,
     rail_code, details)
  VALUES (p_user_id, v_rail.kind, trim(p_account_number),
    public.p2p_normalise_account_number(p_account_number),
    trim(p_account_name), p_bank_name, 'active', false,
    v_rail.country_iso2, v_rail.currency_code, v_rail.code,
    COALESCE(p_details, '{}'::jsonb))
  RETURNING * INTO v_row;
  RETURN to_jsonb(v_row);
END $$;

-- ── 7. Create ad (buy/sell BTC/USDT/USDC, fixed or floating) ───────
CREATE OR REPLACE FUNCTION public.p2p_global_create_ad(
  p_owner_id uuid, p_side text, p_asset text, p_country_code text,
  p_currency_code text, p_price_type text, p_fixed_price numeric,
  p_margin_percent numeric, p_total_amount_minor bigint,
  p_min_order_fiat numeric, p_max_order_fiat numeric,
  p_payment_rail_codes text[], p_payment_window_minutes integer,
  p_terms text, p_min_counterparty_tier text DEFAULT 'T1',
  p_min_counterparty_trades integer DEFAULT 0,
  p_auto_reply text DEFAULT NULL, p_merchant_only boolean DEFAULT false)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_country public.p2p_countries%ROWTYPE;
  v_limits jsonb; v_merchant public.p2p_merchant_profiles%ROWTYPE;
  v_avail bigint; v_row public.p2p_ads%ROWTYPE; v_stable boolean;
BEGIN
  IF p_side NOT IN ('sell_crypto','buy_crypto')
     OR p_asset NOT IN ('BTC','USDT','USDC')
     OR p_price_type NOT IN ('fixed','floating','margin') THEN
    RAISE EXCEPTION 'invalid_ad: invalid side, asset or price type';
  END IF;
  SELECT * INTO v_country FROM public.p2p_countries WHERE iso2 = upper(p_country_code);
  IF v_country.iso2 IS NULL OR NOT v_country.enabled OR v_country.sanctions_blocked THEN
    RAISE EXCEPTION 'country_not_enabled: P2P is not available in that country yet';
  END IF;
  v_limits := public.p2p_global_limits(p_owner_id, p_currency_code);
  IF NOT (v_limits->>'can_trade')::boolean THEN
    RAISE EXCEPTION 'cannot_trade: %', v_limits->'reasons';
  END IF;
  -- Advertisers: T2+ (existing CEO policy, 20261211).
  IF public.p2p_tier_rank(v_limits->>'tier') < public.p2p_tier_rank('T2') THEN
    RAISE EXCEPTION 'kyc_required: fully verified (T2) identity is required to post ads';
  END IF;
  v_merchant := public.p2p_global_ensure_merchant(p_owner_id);
  IF v_merchant.status <> 'active' THEN
    RAISE EXCEPTION 'merchant_suspended: your merchant profile is %', v_merchant.status;
  END IF;
  IF p_asset IN ('USDT','USDC') THEN
    SELECT COALESCE(c.p2p_stable_enabled, false) INTO v_stable
    FROM public.stable_config c WHERE c.id = 1;
    IF NOT COALESCE(v_stable, false) THEN
      RAISE EXCEPTION 'not_enabled: % P2P is not enabled yet', p_asset;
    END IF;
  END IF;
  IF p_total_amount_minor <= 0 OR p_min_order_fiat <= 0
     OR p_max_order_fiat < p_min_order_fiat
     OR p_payment_window_minutes NOT IN (15,30,45,60,120)
     OR length(COALESCE(p_terms,'')) > 2000 THEN
    RAISE EXCEPTION 'invalid_ad: check amounts, limits and payment window';
  END IF;
  IF p_price_type = 'fixed' AND COALESCE(p_fixed_price,0) <= 0 THEN
    RAISE EXCEPTION 'invalid_ad: a fixed price is required for fixed ads';
  END IF;
  IF p_price_type IN ('floating','margin')
     AND (p_margin_percent IS NULL OR p_margin_percent < -50 OR p_margin_percent > 50) THEN
    RAISE EXCEPTION 'invalid_ad: floating margin must be between -50 and 50 percent';
  END IF;
  IF p_max_order_fiat > (v_limits->>'max_order')::numeric THEN
    RAISE EXCEPTION 'limit_exceeded: max order exceeds your tier limit';
  END IF;
  IF p_payment_rail_codes IS NULL OR cardinality(p_payment_rail_codes) = 0
     OR EXISTS (SELECT 1 FROM unnest(p_payment_rail_codes) AS rc(code)
                LEFT JOIN public.p2p_payment_rails r ON r.code = rc.code
                WHERE r.code IS NULL OR NOT r.enabled
                   OR r.country_iso2 <> upper(p_country_code)
                   OR r.currency_code <> upper(p_currency_code)) THEN
    RAISE EXCEPTION 'rail_not_enabled: every payment method must be enabled for that country and currency';
  END IF;
  -- Sell ads must be backed by real available balance at post time
  -- (re-checked atomically at order lock; no fake liquidity).
  IF p_side = 'sell_crypto' THEN
    IF p_asset = 'BTC' THEN
      SELECT COALESCE(w.available_sats,0) INTO v_avail FROM public.p2p_wallets w
      WHERE w.user_id = p_owner_id AND w.asset = 'BTC';
    ELSIF p_asset = 'USDT' THEN
      SELECT COALESCE(a.balance_micro - a.reserved_micro,0) INTO v_avail
      FROM public.usdt_accounts a WHERE a.user_id = p_owner_id;
    ELSE
      SELECT COALESCE(a.balance_minor - a.reserved_minor,0) INTO v_avail
      FROM public.stable_accounts a
      WHERE a.user_id = p_owner_id AND a.asset = 'USDC';
    END IF;
    IF COALESCE(v_avail,0) < p_total_amount_minor THEN
      RAISE EXCEPTION 'insufficient_balance: sell ads must be backed by your available P2P balance';
    END IF;
  END IF;
  PERFORM public.p2p_ensure_profile(p_owner_id);
  INSERT INTO public.p2p_ads
    (owner_id, side, asset, fiat_currency, price_type, fixed_price_zmw,
     margin_percent, total_amount_minor, remaining_amount_minor,
     min_order_zmw, max_order_zmw, payment_method_types,
     payment_window_minutes, settle_delay_minutes, terms,
     min_counterparty_tier, min_counterparty_trades, status,
     country_code, payment_rail_codes, auto_reply, merchant_only)
  VALUES (p_owner_id, p_side, p_asset, upper(p_currency_code),
    CASE WHEN p_price_type='floating' THEN 'floating' ELSE p_price_type END,
    p_fixed_price, p_margin_percent, p_total_amount_minor,
    p_total_amount_minor, p_min_order_fiat, p_max_order_fiat,
    (SELECT array_agg(DISTINCT r.kind) FROM public.p2p_payment_rails r
     WHERE r.code = ANY(p_payment_rail_codes)),
    p_payment_window_minutes, 0, p_terms,
    COALESCE(p_min_counterparty_tier,'T1'),
    COALESCE(p_min_counterparty_trades,0), 'active',
    upper(p_country_code), p_payment_rail_codes, p_auto_reply,
    COALESCE(p_merchant_only,false))
  RETURNING * INTO v_row;
  RETURN to_jsonb(v_row);
END $$;

-- ── 8. Create order: atomic escrow lock ─────────────────────────────
-- Price: fixed ads use fixed_price_zmw (generic fiat price column);
-- floating ads price = p_index_price * (1 + margin/100), index
-- supplied by the edge price-index (freshness enforced there and
-- snapshotted here). Crypto minor: BTC sats, USDT/USDC micro.
CREATE OR REPLACE FUNCTION public.p2p_global_create_order(
  p_taker_id uuid, p_ad_id uuid, p_fiat_amount numeric,
  p_crypto_amount_minor bigint, p_payment_method_id uuid,
  p_rail_code text, p_index_price numeric, p_idempotency_key text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_ad public.p2p_ads%ROWTYPE; v_existing public.p2p_orders%ROWTYPE;
  v_seller uuid; v_buyer uuid; v_price numeric; v_fiat numeric;
  v_crypto bigint; v_fee_bps integer; v_decimals integer;
  v_limits jsonb; v_rail public.p2p_payment_rails%ROWTYPE;
  v_method public.p2p_payment_methods%ROWTYPE;
  v_order public.p2p_orders%ROWTYPE; v_hold jsonb; v_fp text;
  v_pair_today integer;
BEGIN
  v_fp := md5(p_taker_id::text || '|' || p_ad_id::text || '|'
    || COALESCE(p_fiat_amount::text,'') || '|'
    || COALESCE(p_crypto_amount_minor::text,'') || '|'
    || COALESCE(p_rail_code,''));
  SELECT * INTO v_existing FROM public.p2p_orders
  WHERE idempotency_key = p_idempotency_key;
  IF FOUND THEN
    IF v_existing.taker_id <> p_taker_id
       OR v_existing.idempotency_fingerprint IS DISTINCT FROM v_fp THEN
      RAISE EXCEPTION 'idempotency_conflict: idempotency key already used with different parameters';
    END IF;
    RETURN to_jsonb(v_existing) || jsonb_build_object('idempotent_replay', true);
  END IF;
  SELECT * INTO v_ad FROM public.p2p_ads WHERE id = p_ad_id FOR UPDATE;
  IF v_ad.id IS NULL OR v_ad.status <> 'active' THEN
    RAISE EXCEPTION 'ad_not_available: this ad is not available';
  END IF;
  IF v_ad.owner_id = p_taker_id THEN
    RAISE EXCEPTION 'self_trade: you cannot trade with your own ad';
  END IF;
  IF EXISTS (SELECT 1 FROM public.p2p_blocks b
             WHERE (b.blocker_id = v_ad.owner_id AND b.blocked_id = p_taker_id)
                OR (b.blocker_id = p_taker_id AND b.blocked_id = v_ad.owner_id)) THEN
    RAISE EXCEPTION 'blocked: this counterparty is unavailable';
  END IF;
  SELECT * INTO v_rail FROM public.p2p_payment_rails WHERE code = p_rail_code;
  IF v_rail.code IS NULL OR NOT v_rail.enabled
     OR NOT (p_rail_code = ANY(v_ad.payment_rail_codes)) THEN
    RAISE EXCEPTION 'rail_not_enabled: that payment method is not accepted on this ad';
  END IF;
  v_limits := public.p2p_global_limits(p_taker_id, v_ad.fiat_currency);
  IF NOT (v_limits->>'can_trade')::boolean THEN
    RAISE EXCEPTION 'cannot_trade: %', v_limits->'reasons';
  END IF;
  IF public.p2p_tier_rank(v_limits->>'tier')
       < public.p2p_tier_rank(v_ad.min_counterparty_tier) THEN
    RAISE EXCEPTION 'kyc_required: this ad requires a higher verification tier';
  END IF;
  -- Same-pair velocity: max 5 orders/day with one counterparty.
  SELECT count(*) INTO v_pair_today FROM public.p2p_orders o
  WHERE o.created_at >= date_trunc('day', now())
    AND ((o.advertiser_id = v_ad.owner_id AND o.taker_id = p_taker_id)
      OR (o.advertiser_id = p_taker_id AND o.taker_id = v_ad.owner_id));
  IF v_pair_today >= 5 THEN
    RAISE EXCEPTION 'velocity_cap: daily limit with this counterparty reached';
  END IF;
  IF v_ad.side = 'sell_crypto' THEN
    v_seller := v_ad.owner_id; v_buyer := p_taker_id;
  ELSE
    v_seller := p_taker_id; v_buyer := v_ad.owner_id;
  END IF;
  -- Seller payment method must belong to the seller, on this rail.
  SELECT * INTO v_method FROM public.p2p_payment_methods
  WHERE id = p_payment_method_id;
  IF v_method.id IS NULL OR v_method.user_id <> v_seller
     OR v_method.status <> 'active'
     OR v_method.rail_code IS DISTINCT FROM p_rail_code THEN
    RAISE EXCEPTION 'invalid_payment_method: seller payment method does not match this rail';
  END IF;
  IF v_ad.price_type = 'fixed' THEN
    v_price := v_ad.fixed_price_zmw;
  ELSE
    IF COALESCE(p_index_price,0) <= 0 THEN
      RAISE EXCEPTION 'price_unavailable: live price is unavailable for this floating ad';
    END IF;
    v_price := p_index_price * (1 + COALESCE(v_ad.margin_percent,0) / 100);
  END IF;
  v_decimals := CASE WHEN v_ad.asset = 'BTC' THEN 8 ELSE 6 END;
  IF p_crypto_amount_minor IS NOT NULL AND p_crypto_amount_minor > 0 THEN
    v_crypto := p_crypto_amount_minor;
    v_fiat := round(v_crypto::numeric / power(10::numeric, v_decimals::numeric) * v_price, 2);
  ELSIF p_fiat_amount IS NOT NULL AND p_fiat_amount > 0 THEN
    v_fiat := p_fiat_amount;
    v_crypto := floor(v_fiat / v_price * power(10::numeric, v_decimals::numeric))::bigint;
  ELSE
    RAISE EXCEPTION 'invalid_amount: give a fiat amount or a crypto amount';
  END IF;
  IF v_crypto <= 0 OR v_fiat < v_ad.min_order_zmw OR v_fiat > v_ad.max_order_zmw THEN
    RAISE EXCEPTION 'invalid_amount: amount is outside this ad''s limits';
  END IF;
  IF v_fiat > (v_limits->>'max_order')::numeric
     OR (v_limits->>'daily_used')::numeric + v_fiat > (v_limits->>'daily_cap')::numeric THEN
    RAISE EXCEPTION 'limit_exceeded: amount exceeds your tier limit';
  END IF;
  IF COALESCE(v_ad.remaining_amount_minor, v_ad.total_amount_minor) < v_crypto THEN
    RAISE EXCEPTION 'ad_exhausted: this ad does not have that much left';
  END IF;
  SELECT f.fee_bps INTO v_fee_bps FROM public.p2p_fee_schedule f
  WHERE f.asset = v_ad.asset AND f.currency_code = v_ad.fiat_currency AND f.enabled;
  IF v_fee_bps IS NULL THEN
    RAISE EXCEPTION 'fee_not_configured: trading this pair is not enabled yet';
  END IF;
  PERFORM public.p2p_ensure_profile(p_taker_id);
  PERFORM public.p2p_global_ensure_merchant(v_ad.owner_id);
  PERFORM public.p2p_global_ensure_merchant(p_taker_id);
  UPDATE public.p2p_ads SET
    remaining_amount_minor = COALESCE(remaining_amount_minor,total_amount_minor) - v_crypto,
    status = CASE WHEN COALESCE(remaining_amount_minor,total_amount_minor) - v_crypto <= 0
                  THEN 'exhausted' ELSE status END,
    updated_at = now()
  WHERE id = v_ad.id;
  INSERT INTO public.p2p_orders
    (ad_id, advertiser_id, taker_id, crypto_seller_id, fiat_buyer_id,
     asset, fiat_currency, crypto_amount_minor, fiat_amount_zmw, price_zmw,
     index_snapshot, fee_minor, payment_method_snapshot,
     buyer_payment_method_id, settle_delay_minutes, status, expires_at,
     idempotency_key, country_code, fiat_amount, price_fiat, fee_bps,
     payment_rail_code, escrow_remaining_minor, idempotency_fingerprint)
  VALUES (v_ad.id, v_ad.owner_id, p_taker_id, v_seller, v_buyer,
    v_ad.asset, v_ad.fiat_currency, v_crypto, v_fiat, v_price,
    jsonb_build_object('index_price', p_index_price, 'price_type', v_ad.price_type,
      'margin_percent', v_ad.margin_percent, 'currency', v_ad.fiat_currency),
    floor(v_crypto::numeric * v_fee_bps / 10000)::bigint,
    jsonb_build_object('rail_code', v_rail.code, 'display_name', v_rail.display_name,
      'account_name', v_method.account_name, 'bank_name', v_method.bank_name,
      'account_number_masked', '****' || right(v_method.account_number, 4),
      'reversible', v_rail.reversible),
    p_payment_method_id, v_ad.settle_delay_minutes, 'escrow_locked',
    now() + make_interval(mins => v_ad.payment_window_minutes),
    p_idempotency_key, v_ad.country_code, v_fiat, v_price, v_fee_bps,
    p_rail_code, v_crypto, v_fp)
  RETURNING * INTO v_order;
  -- Atomic escrow lock (whole transaction rolls back on refusal).
  IF v_ad.asset = 'BTC' THEN
    PERFORM public.p2p_lock_crypto_btc(v_order.id, v_seller, v_buyer, v_crypto);
    INSERT INTO public.p2p_escrow_holds
      (order_id, seller_id, buyer_id, asset, amount_minor, fee_minor)
    VALUES (v_order.id, v_seller, v_buyer, 'BTC', v_crypto, v_order.fee_minor)
    ON CONFLICT (order_id) DO UPDATE SET fee_minor = EXCLUDED.fee_minor;
  ELSE
    v_hold := public.stable_p2p_lock(v_seller, v_buyer, v_ad.asset, v_crypto,
      'p2p_order:' || v_order.id::text, v_order.expires_at,
      'p2p-global-lock:' || v_order.id::text);
    UPDATE public.p2p_orders SET stable_hold_id = (v_hold->>'id')::uuid
    WHERE id = v_order.id RETURNING * INTO v_order;
  END IF;
  PERFORM public.p2p_write_audit(v_order.id, p_taker_id, 'user',
    'global_order_created', jsonb_build_object('asset', v_ad.asset,
      'currency', v_ad.fiat_currency, 'rail', p_rail_code, 'fee_bps', v_fee_bps));
  PERFORM public.p2p_system_message(v_order.id,
    'Escrow locked. Buyer: pay ' || v_fiat::text || ' ' || v_ad.fiat_currency
    || ' via ' || v_rail.display_name || ' within '
    || v_ad.payment_window_minutes::text || ' minutes, then mark paid. '
    || 'Never pay outside this order and never release before checking your own account.');
  RETURN to_jsonb(v_order) || jsonb_build_object('idempotent_replay', false);
END $$;

-- ── 9. Mark paid (generic currency; chargeback window snapshot) ────
CREATE OR REPLACE FUNCTION public.p2p_global_mark_paid(
  p_buyer_id uuid, p_order_id uuid, p_rail_reference text,
  p_amount_sent numeric, p_payer_name_attested text DEFAULT NULL,
  p_proof_file_hash text DEFAULT NULL, p_proof_storage_path text DEFAULT NULL,
  p_idempotency_key text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_order public.p2p_orders%ROWTYPE; v_rail public.p2p_payment_rails%ROWTYPE;
  v_replay jsonb;
BEGIN
  IF p_idempotency_key IS NOT NULL THEN
    v_replay := public.p2p_global_idem_claim(p_buyer_id, 'global_mark_paid',
      p_idempotency_key, md5(p_order_id::text || '|' || COALESCE(p_rail_reference,'')));
    IF v_replay IS NOT NULL THEN RETURN v_replay; END IF;
  END IF;
  SELECT * INTO v_order FROM public.p2p_orders WHERE id = p_order_id FOR UPDATE;
  IF v_order.id IS NULL OR v_order.fiat_buyer_id <> p_buyer_id THEN
    RAISE EXCEPTION 'order_not_found: order not found';
  END IF;
  IF v_order.status = 'paid_marked' THEN
    RETURN to_jsonb(v_order) || jsonb_build_object('idempotent_replay', true);
  END IF;
  IF v_order.status <> 'escrow_locked' THEN
    RAISE EXCEPTION 'invalid_state: this order cannot be marked paid (status %)', v_order.status;
  END IF;
  IF now() > v_order.expires_at THEN
    RAISE EXCEPTION 'order_expired: the payment window has closed';
  END IF;
  IF length(trim(COALESCE(p_rail_reference,''))) < 3
     OR COALESCE(p_amount_sent,0) <= 0 THEN
    RAISE EXCEPTION 'invalid_payment_claim: payment reference and amount are required';
  END IF;
  SELECT * INTO v_rail FROM public.p2p_payment_rails
  WHERE code = v_order.payment_rail_code;
  INSERT INTO public.p2p_payment_claims
    (order_id, payment_method_id, rail_reference, rail_reference_norm,
     amount_sent_zmw, payer_name_attested, proof_file_hash, proof_storage_path)
  VALUES (p_order_id, v_order.buyer_payment_method_id, trim(p_rail_reference),
    upper(regexp_replace(p_rail_reference, '[^A-Za-z0-9]', '', 'g')),
    p_amount_sent, p_payer_name_attested, p_proof_file_hash, p_proof_storage_path)
  ON CONFLICT (order_id) DO NOTHING;
  UPDATE public.p2p_orders SET status = 'paid_marked', paid_marked_at = now(),
    rail_reference = trim(p_rail_reference),
    seller_deadline_at = now() + interval '2 hours',
    chargeback_hold_until = CASE WHEN COALESCE(v_rail.reversible,false)
      THEN now() + make_interval(hours => v_rail.chargeback_hold_hours) END,
    updated_at = now()
  WHERE id = p_order_id RETURNING * INTO v_order;
  PERFORM public.p2p_write_audit(p_order_id, p_buyer_id, 'user',
    'global_marked_paid', jsonb_build_object('rail', v_order.payment_rail_code,
      'reversible', COALESCE(v_rail.reversible,false)));
  IF p_idempotency_key IS NOT NULL THEN
    RETURN public.p2p_global_idem_store(p_buyer_id, 'global_mark_paid',
      p_idempotency_key, to_jsonb(v_order));
  END IF;
  RETURN to_jsonb(v_order);
END $$;

-- Internal: settle `p_amount` of escrow to buyer (fee pro-rata).
-- Caller holds the order row lock and validated state/actor.
CREATE OR REPLACE FUNCTION public.p2p_global_settle_to_buyer(
  p_order_id uuid, p_amount bigint)
RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_order public.p2p_orders%ROWTYPE; v_fee bigint; v_net bigint;
  v_operator uuid; v_hold public.stable_escrow_holds%ROWTYPE;
BEGIN
  SELECT * INTO v_order FROM public.p2p_orders WHERE id = p_order_id;
  v_fee := floor(p_amount::numeric * v_order.fee_bps / 10000)::bigint;
  v_net := p_amount - v_fee;
  IF v_order.asset = 'BTC' THEN
    SELECT ur.user_id INTO v_operator FROM public.user_roles ur
    WHERE ur.role = 'admin' ORDER BY ur.created_at, ur.user_id LIMIT 1;
    IF v_operator IS NULL OR v_operator IN (v_order.crypto_seller_id, v_order.fiat_buyer_id) THEN
      v_fee := 0; v_net := p_amount;
    END IF;
    PERFORM public.p2p_adjust_p2p_wallet(v_order.crypto_seller_id, -p_amount, 0);
    PERFORM public.p2p_adjust_p2p_wallet(v_order.fiat_buyer_id, v_net, v_net);
    IF v_fee > 0 THEN
      PERFORM public.p2p_adjust_p2p_wallet(v_operator, v_fee, v_fee);
    END IF;
    -- T+1 withdrawal hold on the buyer's credit (existing §3.8 rule).
    INSERT INTO public.p2p_withdrawal_holds
      (user_id, order_id, asset, amount_minor, status, matures_at)
    VALUES (v_order.fiat_buyer_id, p_order_id, 'BTC', v_net, 'held',
      now() + make_interval(hours => COALESCE(
        (SELECT s.p2p_withdrawal_hold_hours FROM public.platform_settings s WHERE s.id), 24)));
  ELSIF p_amount >= COALESCE(v_order.escrow_remaining_minor, v_order.crypto_amount_minor) THEN
    PERFORM public.stable_p2p_settle(v_order.stable_hold_id, 'release',
      'p2p-global-release:' || p_order_id::text);
    v_fee := COALESCE((SELECT h.fee_minor FROM public.stable_escrow_holds h
                       WHERE h.id = v_order.stable_hold_id), v_fee);
  ELSE
    -- Partial stable release: split the hold, mirror settle journals.
    SELECT * INTO v_hold FROM public.stable_escrow_holds
    WHERE id = v_order.stable_hold_id FOR UPDATE;
    IF v_hold.id IS NULL OR v_hold.status <> 'locked'
       OR v_hold.amount_minor < p_amount THEN
      RAISE EXCEPTION 'hold_settled: escrow hold cannot cover this release';
    END IF;
    IF v_order.asset = 'USDT' THEN
      UPDATE public.usdt_accounts SET reserved_micro = reserved_micro - p_amount,
        balance_micro = balance_micro - p_amount, updated_at = now()
      WHERE user_id = v_order.crypto_seller_id;
      PERFORM public._usdt_ensure_account(v_order.fiat_buyer_id);
      UPDATE public.usdt_accounts SET balance_micro = balance_micro + v_net,
        updated_at = now() WHERE user_id = v_order.fiat_buyer_id;
      PERFORM public._usdt_post_journal('p2p_escrow_partial_release',
        'stable_escrow', v_hold.id::text,
        'stable-escrow-partial:' || v_hold.id::text || ':'
          || (v_hold.amount_minor - p_amount)::text,
        jsonb_build_array(
          jsonb_build_object('account_kind','user_reserved',
            'user_id',v_order.crypto_seller_id,'amount_micro',-p_amount,
            'balance_after_micro',NULL),
          jsonb_build_object('account_kind','user_available',
            'user_id',v_order.fiat_buyer_id,'amount_micro',v_net,
            'balance_after_micro',NULL))
        || CASE WHEN v_fee > 0 THEN jsonb_build_array(
          jsonb_build_object('account_kind','platform_revenue','user_id',NULL,
            'amount_micro',v_fee,'balance_after_micro',NULL))
          ELSE '[]'::jsonb END);
    ELSE
      UPDATE public.stable_accounts SET reserved_minor = reserved_minor - p_amount,
        balance_minor = balance_minor - p_amount, updated_at = now()
      WHERE user_id = v_order.crypto_seller_id AND asset = 'USDC';
      INSERT INTO public.stable_accounts (user_id, asset, balance_minor)
      VALUES (v_order.fiat_buyer_id, 'USDC', v_net)
      ON CONFLICT (user_id, asset) DO UPDATE SET
        balance_minor = public.stable_accounts.balance_minor + EXCLUDED.balance_minor,
        updated_at = now();
    END IF;
    PERFORM public._stable_post_journal('p2p_escrow_partial_release',
      'stable_escrow', v_hold.id::text,
      'stable-escrow:' || v_hold.id::text || ':partial:'
        || (v_hold.amount_minor - p_amount)::text, v_order.asset,
      jsonb_build_array(jsonb_build_object('account_kind','escrow',
        'user_id',NULL,'amount_minor',-p_amount))
      || jsonb_build_array(jsonb_build_object('account_kind','user_available',
        'user_id',v_order.fiat_buyer_id,'amount_minor',v_net))
      || CASE WHEN v_fee > 0 THEN jsonb_build_array(
        jsonb_build_object('account_kind','platform_revenue','user_id',NULL,
          'amount_minor',v_fee)) ELSE '[]'::jsonb END);
    UPDATE public.stable_escrow_holds
    SET amount_minor = amount_minor - p_amount,
        fee_minor = COALESCE(fee_minor,0) + v_fee
    WHERE id = v_hold.id;
  END IF;
  RETURN v_fee;
END $$;

-- Internal: refund remaining escrow to seller. Caller holds lock.
CREATE OR REPLACE FUNCTION public.p2p_global_refund_remaining(p_order_id uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_order public.p2p_orders%ROWTYPE; v_remaining bigint;
BEGIN
  SELECT * INTO v_order FROM public.p2p_orders WHERE id = p_order_id;
  v_remaining := COALESCE(v_order.escrow_remaining_minor, v_order.crypto_amount_minor);
  IF v_remaining <= 0 THEN RETURN; END IF;
  IF v_order.asset = 'BTC' THEN
    PERFORM public.p2p_adjust_p2p_wallet(v_order.crypto_seller_id, 0, v_remaining);
    UPDATE public.p2p_escrow_holds SET status = 'unlocked',
      settlement = 'cancel', settled_at = now()
    WHERE order_id = p_order_id AND status = 'locked';
  ELSE
    PERFORM public.stable_p2p_settle(v_order.stable_hold_id, 'refund',
      'p2p-global-refund:' || p_order_id::text);
  END IF;
  UPDATE public.p2p_ads SET
    remaining_amount_minor = COALESCE(remaining_amount_minor,total_amount_minor) + v_remaining,
    status = CASE WHEN status = 'exhausted' THEN 'active' ELSE status END,
    updated_at = now()
  WHERE id = v_order.ad_id;
END $$;

-- ── 10. Release (full or partial), seller only, anti double-settle ─
CREATE OR REPLACE FUNCTION public.p2p_global_release(
  p_seller_id uuid, p_order_id uuid, p_received_amount numeric,
  p_checked_own_account boolean, p_checked_full_amount boolean,
  p_checked_sender_name boolean, p_partial_minor bigint DEFAULT NULL,
  p_idempotency_key text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_order public.p2p_orders%ROWTYPE; v_amount bigint; v_fee bigint;
  v_remaining bigint; v_replay jsonb;
BEGIN
  IF p_idempotency_key IS NOT NULL THEN
    v_replay := public.p2p_global_idem_claim(p_seller_id, 'global_release',
      p_idempotency_key, md5(p_order_id::text || '|'
        || COALESCE(p_partial_minor::text,'full')));
    IF v_replay IS NOT NULL THEN RETURN v_replay; END IF;
  END IF;
  SELECT * INTO v_order FROM public.p2p_orders WHERE id = p_order_id FOR UPDATE;
  IF v_order.id IS NULL OR v_order.crypto_seller_id <> p_seller_id THEN
    RAISE EXCEPTION 'order_not_found: order not found';
  END IF;
  IF v_order.status NOT IN ('paid_marked','partially_released') THEN
    RAISE EXCEPTION 'invalid_state: escrow cannot be released from status %', v_order.status;
  END IF;
  IF NOT COALESCE(p_checked_own_account,false)
     OR NOT COALESCE(p_checked_full_amount,false)
     OR NOT COALESCE(p_checked_sender_name,false) THEN
    RAISE EXCEPTION 'checklist_required: confirm you checked your own account, the full amount and the sender name';
  END IF;
  IF COALESCE(p_received_amount,0) < v_order.fiat_amount THEN
    RAISE EXCEPTION 'amount_mismatch: received amount is less than the order amount — open a dispute instead of releasing';
  END IF;
  v_remaining := COALESCE(v_order.escrow_remaining_minor, v_order.crypto_amount_minor);
  v_amount := COALESCE(p_partial_minor, v_remaining);
  IF v_amount <= 0 OR v_amount > v_remaining THEN
    RAISE EXCEPTION 'invalid_amount: release amount exceeds escrow remaining';
  END IF;
  v_fee := public.p2p_global_settle_to_buyer(p_order_id, v_amount);
  IF v_amount < v_remaining THEN
    INSERT INTO public.p2p_partial_releases
      (order_id, released_minor, fee_minor, remaining_after_minor, idempotency_key)
    VALUES (p_order_id, v_amount, v_fee, v_remaining - v_amount,
      COALESCE(p_idempotency_key, 'partial:' || gen_random_uuid()::text));
  END IF;
  UPDATE public.p2p_orders SET
    escrow_remaining_minor = v_remaining - v_amount,
    released_minor = released_minor + v_amount,
    status = CASE WHEN v_amount >= v_remaining THEN 'completed'
                  ELSE 'partially_released' END,
    completed_at = CASE WHEN v_amount >= v_remaining THEN now() ELSE completed_at END,
    updated_at = now()
  WHERE id = p_order_id RETURNING * INTO v_order;
  IF v_order.status = 'completed' THEN
    UPDATE public.p2p_escrow_holds SET status = 'released',
      settlement = 'confirm', settled_at = now(), fee_minor = v_fee
    WHERE order_id = p_order_id AND status = 'locked';
    PERFORM public.p2p_apply_completion(p_order_id);
    UPDATE public.p2p_merchant_profiles SET
      orders_completed = orders_completed + 1, updated_at = now()
    WHERE user_id IN (v_order.advertiser_id, v_order.taker_id);
  END IF;
  PERFORM public.p2p_write_audit(p_order_id, p_seller_id, 'user',
    'global_released', jsonb_build_object('amount_minor', v_amount,
      'fee_minor', v_fee, 'partial', v_amount < v_remaining));
  IF p_idempotency_key IS NOT NULL THEN
    RETURN public.p2p_global_idem_store(p_seller_id, 'global_release',
      p_idempotency_key, to_jsonb(v_order));
  END IF;
  RETURN to_jsonb(v_order);
END $$;

-- ── 11. Cancel unpaid / expire timers ───────────────────────────────
CREATE OR REPLACE FUNCTION public.p2p_global_cancel(
  p_caller_id uuid, p_order_id uuid, p_reason text DEFAULT NULL,
  p_idempotency_key text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_order public.p2p_orders%ROWTYPE; v_replay jsonb;
BEGIN
  IF p_idempotency_key IS NOT NULL THEN
    v_replay := public.p2p_global_idem_claim(p_caller_id, 'global_cancel',
      p_idempotency_key, md5(p_order_id::text));
    IF v_replay IS NOT NULL THEN RETURN v_replay; END IF;
  END IF;
  SELECT * INTO v_order FROM public.p2p_orders WHERE id = p_order_id FOR UPDATE;
  IF v_order.id IS NULL
     OR p_caller_id NOT IN (v_order.advertiser_id, v_order.taker_id) THEN
    RAISE EXCEPTION 'order_not_found: order not found';
  END IF;
  IF v_order.status IN ('cancelled_unpaid','expired_unpaid','refunded') THEN
    RETURN to_jsonb(v_order) || jsonb_build_object('idempotent_replay', true);
  END IF;
  -- Paid orders cannot be cancelled unilaterally: dispute instead.
  IF v_order.status <> 'escrow_locked' THEN
    RAISE EXCEPTION 'invalid_state: a paid order cannot be cancelled — open a dispute';
  END IF;
  PERFORM public.p2p_global_refund_remaining(p_order_id);
  UPDATE public.p2p_orders SET status = 'cancelled_unpaid',
    cancelled_at = now(), cancel_reason = p_reason,
    escrow_remaining_minor = 0, updated_at = now()
  WHERE id = p_order_id RETURNING * INTO v_order;
  UPDATE public.p2p_merchant_profiles SET
    orders_cancelled = orders_cancelled + 1, updated_at = now()
  WHERE user_id = v_order.fiat_buyer_id;
  PERFORM public.p2p_write_audit(p_order_id, p_caller_id, 'user',
    'global_cancelled', jsonb_build_object('reason', p_reason));
  IF p_idempotency_key IS NOT NULL THEN
    RETURN public.p2p_global_idem_store(p_caller_id, 'global_cancel',
      p_idempotency_key, to_jsonb(v_order));
  END IF;
  RETURN to_jsonb(v_order);
END $$;

-- Timer: unpaid past window => auto-cancel + refund. Paid but seller
-- silent past deadline => escalate flag (never auto-release: fiat
-- receipt is unverifiable by the platform).
CREATE OR REPLACE FUNCTION public.p2p_global_expire_orders()
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_order public.p2p_orders%ROWTYPE; v_count integer := 0;
BEGIN
  FOR v_order IN
    SELECT * FROM public.p2p_orders
    WHERE status = 'escrow_locked' AND expires_at < now()
      AND payment_rail_code IS NOT NULL
    FOR UPDATE SKIP LOCKED
  LOOP
    PERFORM public.p2p_global_refund_remaining(v_order.id);
    UPDATE public.p2p_orders SET status = 'expired_unpaid',
      cancelled_at = now(), cancel_reason = 'payment_window_expired',
      escrow_remaining_minor = 0, updated_at = now()
    WHERE id = v_order.id;
    UPDATE public.p2p_merchant_profiles SET
      orders_expired = orders_expired + 1, updated_at = now()
    WHERE user_id = v_order.fiat_buyer_id;
    PERFORM public.p2p_write_audit(v_order.id, NULL, 'cron',
      'global_expired_unpaid', '{}'::jsonb);
    v_count := v_count + 1;
  END LOOP;
  UPDATE public.p2p_orders SET appeal_flagged_at = now(), updated_at = now()
  WHERE status IN ('paid_marked','partially_released')
    AND seller_deadline_at IS NOT NULL AND seller_deadline_at < now()
    AND appeal_flagged_at IS NULL;
  RETURN v_count;
END $$;

-- ── 12. Chat, ratings ───────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.p2p_global_send_message(
  p_sender_id uuid, p_order_id uuid, p_body text,
  p_attachment_path text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_order public.p2p_orders%ROWTYPE; v_row public.p2p_order_messages%ROWTYPE;
BEGIN
  SELECT * INTO v_order FROM public.p2p_orders WHERE id = p_order_id;
  IF v_order.id IS NULL
     OR p_sender_id NOT IN (v_order.advertiser_id, v_order.taker_id) THEN
    RAISE EXCEPTION 'order_not_found: order not found';
  END IF;
  IF length(trim(COALESCE(p_body,''))) = 0 OR length(p_body) > 2000 THEN
    RAISE EXCEPTION 'invalid_message: message must be 1-2000 characters';
  END IF;
  -- scan_flags filled by the edge chat scanner; never trusted here.
  INSERT INTO public.p2p_order_messages
    (order_id, sender_id, sender_type, body, attachment_path)
  VALUES (p_order_id, p_sender_id, 'user', trim(p_body), p_attachment_path)
  RETURNING * INTO v_row;
  RETURN to_jsonb(v_row);
END $$;

CREATE OR REPLACE FUNCTION public.p2p_global_rate_order(
  p_rater_id uuid, p_order_id uuid, p_stars integer,
  p_tags text[] DEFAULT '{}', p_comment text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_order public.p2p_orders%ROWTYPE; v_ratee uuid;
  v_row public.p2p_ratings%ROWTYPE;
BEGIN
  SELECT * INTO v_order FROM public.p2p_orders WHERE id = p_order_id;
  IF v_order.id IS NULL
     OR p_rater_id NOT IN (v_order.advertiser_id, v_order.taker_id) THEN
    RAISE EXCEPTION 'order_not_found: order not found';
  END IF;
  IF v_order.status <> 'completed' THEN
    RAISE EXCEPTION 'invalid_state: only completed orders can be rated';
  END IF;
  IF p_stars NOT BETWEEN 1 AND 5 THEN
    RAISE EXCEPTION 'invalid_rating: stars must be 1-5';
  END IF;
  v_ratee := CASE WHEN p_rater_id = v_order.advertiser_id
                  THEN v_order.taker_id ELSE v_order.advertiser_id END;
  INSERT INTO public.p2p_ratings (order_id, rater_id, ratee_id, stars, tags, comment)
  VALUES (p_order_id, p_rater_id, v_ratee, p_stars,
    COALESCE(p_tags,'{}'), p_comment)
  ON CONFLICT (order_id, rater_id) DO NOTHING RETURNING * INTO v_row;
  IF v_row.id IS NULL THEN
    RAISE EXCEPTION 'already_rated: you already rated this order';
  END IF;
  PERFORM public.p2p_global_ensure_merchant(v_ratee);
  UPDATE public.p2p_merchant_profiles SET
    rating_sum = rating_sum + p_stars, rating_count = rating_count + 1,
    updated_at = now()
  WHERE user_id = v_ratee;
  RETURN to_jsonb(v_row);
END $$;

-- ── 13. Fraud / chargeback holds (real available-balance debit) ────
CREATE OR REPLACE FUNCTION public.p2p_global_place_fraud_hold(
  p_admin_id uuid, p_user_id uuid, p_order_id uuid, p_asset text,
  p_amount_minor bigint, p_reason text, p_hours integer,
  p_idempotency_key text, p_beneficiary_id uuid DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_row public.p2p_fraud_holds%ROWTYPE;
BEGIN
  IF NOT public.p2p_is_admin(p_admin_id) THEN
    RAISE EXCEPTION 'forbidden: admin role required';
  END IF;
  SELECT * INTO v_row FROM public.p2p_fraud_holds
  WHERE user_id = p_user_id AND idempotency_key = p_idempotency_key;
  IF FOUND THEN
    IF v_row.amount_minor <> p_amount_minor OR v_row.asset <> p_asset THEN
      RAISE EXCEPTION 'idempotency_conflict: idempotency key already used with different parameters';
    END IF;
    RETURN to_jsonb(v_row) || jsonb_build_object('idempotent_replay', true);
  END IF;
  IF p_asset = 'BTC' THEN
    PERFORM public.p2p_adjust_p2p_wallet(p_user_id, 0, -p_amount_minor);
  ELSIF p_asset = 'USDT' THEN
    UPDATE public.usdt_accounts SET reserved_micro = reserved_micro + p_amount_minor,
      updated_at = now()
    WHERE user_id = p_user_id
      AND balance_micro - reserved_micro >= p_amount_minor;
    IF NOT FOUND THEN RAISE EXCEPTION 'insufficient_balance: not enough available USDT to hold'; END IF;
  ELSIF p_asset = 'USDC' THEN
    UPDATE public.stable_accounts SET reserved_minor = reserved_minor + p_amount_minor,
      updated_at = now()
    WHERE user_id = p_user_id AND asset = 'USDC'
      AND balance_minor - reserved_minor >= p_amount_minor;
    IF NOT FOUND THEN RAISE EXCEPTION 'insufficient_balance: not enough available USDC to hold'; END IF;
  ELSE
    RAISE EXCEPTION 'invalid_asset: unknown asset';
  END IF;
  INSERT INTO public.p2p_fraud_holds
    (user_id, order_id, asset, amount_minor, reason, placed_by,
     beneficiary_id, idempotency_key, expires_at)
  VALUES (p_user_id, p_order_id, p_asset, p_amount_minor, p_reason,
    p_admin_id, p_beneficiary_id, p_idempotency_key,
    CASE WHEN p_hours > 0 THEN now() + make_interval(hours => p_hours) END)
  RETURNING * INTO v_row;
  IF p_asset IN ('USDT','USDC') THEN
    PERFORM public._stable_post_journal('p2p_fraud_hold_place','p2p_fraud_hold',
      v_row.id::text, 'p2p-fraud-hold:' || v_row.id::text || ':place', p_asset,
      jsonb_build_array(
        jsonb_build_object('account_kind','user_available','user_id',p_user_id,
          'amount_minor',-p_amount_minor),
        jsonb_build_object('account_kind','user_reserved','user_id',p_user_id,
          'amount_minor',p_amount_minor)));
  END IF;
  RETURN to_jsonb(v_row);
END $$;

CREATE OR REPLACE FUNCTION public.p2p_global_resolve_fraud_hold(
  p_admin_id uuid, p_hold_id uuid, p_outcome text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_hold public.p2p_fraud_holds%ROWTYPE;
BEGIN
  IF NOT public.p2p_is_admin(p_admin_id) THEN
    RAISE EXCEPTION 'forbidden: admin role required';
  END IF;
  IF p_outcome NOT IN ('released','forfeited') THEN
    RAISE EXCEPTION 'invalid_outcome: outcome must be released or forfeited';
  END IF;
  SELECT * INTO v_hold FROM public.p2p_fraud_holds WHERE id = p_hold_id FOR UPDATE;
  IF v_hold.id IS NULL THEN RAISE EXCEPTION 'hold_not_found: hold not found'; END IF;
  IF v_hold.status <> 'held' THEN
    RAISE EXCEPTION 'hold_settled: hold is already %', v_hold.status;
  END IF;
  IF p_outcome = 'forfeited' AND v_hold.beneficiary_id IS NULL THEN
    RAISE EXCEPTION 'beneficiary_required: forfeiting requires a beneficiary';
  END IF;
  IF v_hold.asset = 'BTC' THEN
    IF p_outcome = 'released' THEN
      PERFORM public.p2p_adjust_p2p_wallet(v_hold.user_id, 0, v_hold.amount_minor);
    ELSE
      PERFORM public.p2p_adjust_p2p_wallet(v_hold.user_id, -v_hold.amount_minor, 0);
      PERFORM public.p2p_adjust_p2p_wallet(v_hold.beneficiary_id,
        v_hold.amount_minor, v_hold.amount_minor);
    END IF;
  ELSIF v_hold.asset = 'USDT' THEN
    UPDATE public.usdt_accounts SET reserved_micro = reserved_micro - v_hold.amount_minor,
      balance_micro = balance_micro
        - CASE WHEN p_outcome='forfeited' THEN v_hold.amount_minor ELSE 0 END,
      updated_at = now() WHERE user_id = v_hold.user_id;
    IF p_outcome = 'forfeited' THEN
      PERFORM public._usdt_ensure_account(v_hold.beneficiary_id);
      UPDATE public.usdt_accounts SET balance_micro = balance_micro + v_hold.amount_minor,
        updated_at = now() WHERE user_id = v_hold.beneficiary_id;
    END IF;
  ELSE
    UPDATE public.stable_accounts SET reserved_minor = reserved_minor - v_hold.amount_minor,
      balance_minor = balance_minor
        - CASE WHEN p_outcome='forfeited' THEN v_hold.amount_minor ELSE 0 END,
      updated_at = now()
    WHERE user_id = v_hold.user_id AND asset = 'USDC';
    IF p_outcome = 'forfeited' THEN
      INSERT INTO public.stable_accounts (user_id, asset, balance_minor)
      VALUES (v_hold.beneficiary_id, 'USDC', v_hold.amount_minor)
      ON CONFLICT (user_id, asset) DO UPDATE SET
        balance_minor = public.stable_accounts.balance_minor + EXCLUDED.balance_minor,
        updated_at = now();
    END IF;
  END IF;
  IF v_hold.asset IN ('USDT','USDC') THEN
    PERFORM public._stable_post_journal('p2p_fraud_hold_' || p_outcome,
      'p2p_fraud_hold', v_hold.id::text,
      'p2p-fraud-hold:' || v_hold.id::text || ':' || p_outcome, v_hold.asset,
      jsonb_build_array(jsonb_build_object('account_kind','user_reserved',
        'user_id',v_hold.user_id,'amount_minor',-v_hold.amount_minor))
      || jsonb_build_array(jsonb_build_object('account_kind','user_available',
        'user_id',CASE WHEN p_outcome='forfeited' THEN v_hold.beneficiary_id
                       ELSE v_hold.user_id END,
        'amount_minor',v_hold.amount_minor)));
  END IF;
  UPDATE public.p2p_fraud_holds SET status = p_outcome,
    resolved_at = now(), resolved_by = p_admin_id
  WHERE id = p_hold_id RETURNING * INTO v_hold;
  RETURN to_jsonb(v_hold);
END $$;

-- ── 14. Dispute appeal (72h, one per dispute, hold-backed) ─────────
CREATE OR REPLACE FUNCTION public.p2p_global_open_appeal(
  p_caller_id uuid, p_dispute_id uuid, p_grounds text,
  p_idempotency_key text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_dispute public.p2p_disputes%ROWTYPE; v_order public.p2p_orders%ROWTYPE;
  v_row public.p2p_dispute_appeals%ROWTYPE; v_winner uuid; v_loser uuid;
  v_hold jsonb; v_amount bigint;
BEGIN
  SELECT * INTO v_dispute FROM public.p2p_disputes WHERE id = p_dispute_id FOR UPDATE;
  IF v_dispute.id IS NULL THEN RAISE EXCEPTION 'dispute_not_found: dispute not found'; END IF;
  SELECT * INTO v_order FROM public.p2p_orders WHERE id = v_dispute.order_id;
  IF p_caller_id NOT IN (v_order.advertiser_id, v_order.taker_id) THEN
    RAISE EXCEPTION 'forbidden: only order parties can appeal';
  END IF;
  SELECT * INTO v_row FROM public.p2p_dispute_appeals WHERE dispute_id = p_dispute_id;
  IF FOUND THEN
    IF v_row.idempotency_key = p_idempotency_key AND v_row.appellant_id = p_caller_id THEN
      RETURN to_jsonb(v_row) || jsonb_build_object('idempotent_replay', true);
    END IF;
    RAISE EXCEPTION 'appeal_exists: this dispute already has an appeal';
  END IF;
  IF v_dispute.status NOT IN ('ruled_release','ruled_refund',
                               'negotiated_release','negotiated_refund') THEN
    RAISE EXCEPTION 'invalid_state: only a decided dispute can be appealed';
  END IF;
  IF v_dispute.ruled_at IS NOT NULL
     AND now() > COALESCE(v_dispute.appeal_deadline_at,
                          v_dispute.ruled_at + interval '72 hours') THEN
    RAISE EXCEPTION 'appeal_window_closed: the 72-hour appeal window has closed';
  END IF;
  IF length(COALESCE(p_grounds,'')) < 10 THEN
    RAISE EXCEPTION 'invalid_appeal: state your grounds (at least 10 characters)';
  END IF;
  -- Hold the winner's proceeds where still available, so an overturn
  -- is executable. If already withdrawn, the appeal still opens and
  -- the shortfall is recorded honestly (hold_id NULL).
  IF v_dispute.status LIKE '%release' THEN
    v_winner := v_order.fiat_buyer_id; v_loser := v_order.crypto_seller_id;
  ELSE
    v_winner := v_order.crypto_seller_id; v_loser := v_order.fiat_buyer_id;
  END IF;
  v_amount := v_order.crypto_amount_minor - COALESCE(v_order.fee_minor,0);
  BEGIN
    v_hold := public.p2p_global_place_fraud_hold(
      (SELECT ur.user_id FROM public.user_roles ur WHERE ur.role='admin'
       ORDER BY ur.created_at, ur.user_id LIMIT 1),
      v_winner, v_order.id, v_order.asset, v_amount, 'appeal', 24*14,
      'appeal-hold:' || p_dispute_id::text, v_loser);
  EXCEPTION WHEN OTHERS THEN
    v_hold := NULL;
  END;
  INSERT INTO public.p2p_dispute_appeals
    (dispute_id, order_id, appellant_id, grounds, hold_id, original_status,
     idempotency_key)
  VALUES (p_dispute_id, v_order.id, p_caller_id, p_grounds,
    CASE WHEN v_hold IS NULL THEN NULL ELSE (v_hold->>'id')::uuid END,
    v_dispute.status, p_idempotency_key)
  RETURNING * INTO v_row;
  UPDATE public.p2p_disputes SET status = 'appealed', updated_at = now()
  WHERE id = p_dispute_id;
  PERFORM public.p2p_write_audit(v_order.id, p_caller_id, 'user',
    'global_appeal_opened', jsonb_build_object('dispute_id', p_dispute_id,
      'hold_placed', v_hold IS NOT NULL));
  RETURN to_jsonb(v_row);
END $$;

CREATE OR REPLACE FUNCTION public.p2p_global_decide_appeal(
  p_admin_id uuid, p_appeal_id uuid, p_outcome text, p_notes text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_appeal public.p2p_dispute_appeals%ROWTYPE;
  v_dispute public.p2p_disputes%ROWTYPE;
BEGIN
  IF NOT public.p2p_is_admin(p_admin_id) THEN
    RAISE EXCEPTION 'forbidden: admin role required';
  END IF;
  IF p_outcome NOT IN ('upheld','overturned') THEN
    RAISE EXCEPTION 'invalid_outcome: outcome must be upheld or overturned';
  END IF;
  SELECT * INTO v_appeal FROM public.p2p_dispute_appeals
  WHERE id = p_appeal_id FOR UPDATE;
  IF v_appeal.id IS NULL THEN RAISE EXCEPTION 'appeal_not_found: appeal not found'; END IF;
  IF v_appeal.status <> 'open' THEN
    RAISE EXCEPTION 'appeal_decided: appeal is already %', v_appeal.status;
  END IF;
  IF v_appeal.hold_id IS NOT NULL THEN
    PERFORM public.p2p_global_resolve_fraud_hold(p_admin_id, v_appeal.hold_id,
      CASE WHEN p_outcome='upheld' THEN 'released' ELSE 'forfeited' END);
  END IF;
  SELECT * INTO v_dispute FROM public.p2p_disputes WHERE id = v_appeal.dispute_id;
  -- Restore the original ruling, or flip release<->refund on overturn.
  UPDATE public.p2p_disputes SET
    status = CASE
      WHEN p_outcome = 'upheld' THEN COALESCE(v_appeal.original_status, 'ruled_release')
      WHEN v_appeal.original_status LIKE '%release' THEN 'ruled_refund'
      ELSE 'ruled_release' END,
    updated_at = now()
  WHERE id = v_appeal.dispute_id;
  UPDATE public.p2p_dispute_appeals SET status = p_outcome,
    decided_by = p_admin_id, decided_at = now(), decision_notes = p_notes,
    updated_at = now()
  WHERE id = p_appeal_id RETURNING * INTO v_appeal;
  RETURN to_jsonb(v_appeal);
END $$;

-- ── 15. Admin: registry toggles + merchant tiers (audited) ─────────
CREATE OR REPLACE FUNCTION public.p2p_global_set_registry(
  p_admin_id uuid, p_kind text, p_code text, p_enabled boolean,
  p_reason text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NOT public.has_role(p_admin_id, 'super_admin'::app_role) THEN
    RAISE EXCEPTION 'forbidden: super_admin role required to change the registry';
  END IF;
  IF length(COALESCE(p_reason,'')) < 5 THEN
    RAISE EXCEPTION 'reason_required: record why this registry change is safe and legal';
  END IF;
  IF p_kind = 'country' THEN
    UPDATE public.p2p_countries SET enabled = p_enabled, updated_at = now()
    WHERE iso2 = upper(p_code);
  ELSIF p_kind = 'currency' THEN
    UPDATE public.p2p_currencies SET enabled = p_enabled, updated_at = now()
    WHERE code = upper(p_code);
  ELSIF p_kind = 'rail' THEN
    UPDATE public.p2p_payment_rails SET enabled = p_enabled, updated_at = now()
    WHERE code = p_code;
  ELSE
    RAISE EXCEPTION 'invalid_kind: kind must be country, currency or rail';
  END IF;
  IF NOT FOUND THEN RAISE EXCEPTION 'not_found: registry entry not found'; END IF;
  PERFORM public.p2p_write_audit(NULL, p_admin_id, 'admin',
    'global_registry_change', jsonb_build_object('kind', p_kind,
      'code', p_code, 'enabled', p_enabled, 'reason', p_reason));
  RETURN jsonb_build_object('kind', p_kind, 'code', p_code, 'enabled', p_enabled);
END $$;

CREATE OR REPLACE FUNCTION public.p2p_global_set_merchant_tier(
  p_admin_id uuid, p_user_id uuid, p_tier text, p_status text,
  p_reason text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_row public.p2p_merchant_profiles%ROWTYPE;
BEGIN
  IF NOT public.p2p_is_admin(p_admin_id) THEN
    RAISE EXCEPTION 'forbidden: admin role required';
  END IF;
  PERFORM public.p2p_global_ensure_merchant(p_user_id);
  UPDATE public.p2p_merchant_profiles SET merchant_tier = p_tier,
    status = COALESCE(p_status, status), tier_reason = p_reason,
    tier_set_by = p_admin_id, tier_set_at = now(), updated_at = now()
  WHERE user_id = p_user_id RETURNING * INTO v_row;
  RETURN to_jsonb(v_row);
END $$;

-- ── 16. Function ACLs: service_role only, triple revoke ────────────
DO $$
DECLARE r RECORD;
BEGIN
  FOR r IN SELECT p.oid::regprocedure::text AS sig
           FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
           WHERE n.nspname = 'public' AND p.proname LIKE 'p2p_global_%'
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', r.sig);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM anon', r.sig);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM authenticated', r.sig);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', r.sig);
  END LOOP;
END $$;

-- Timer cron (existing legacy expiry cron untouched; this one only
-- touches global orders — payment_rail_code IS NOT NULL guard is in
-- the function via status/expires plus the audit trail).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'p2p-global-expire-orders') THEN
    PERFORM cron.unschedule('p2p-global-expire-orders');
  END IF;
END $$;
SELECT cron.schedule('p2p-global-expire-orders', '*/5 * * * *',
  $$SELECT public.p2p_global_expire_orders();$$);
