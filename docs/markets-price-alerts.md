# Markets, watchlist and price alerts — what shipped, and the server-side design

Workstream C of the Binance-beating programme (CEO order, 15 Dec 2026).
Shipped in this branch: the public `/markets` page — live prices, 24h
change, sparklines, candlestick/line charts (1H/1D/1W/1M), a
device-local watchlist, and device-local price alerts that fire while
the Markets page is open. This document records the data source and
the design for the part that is deliberately **not** built yet:
server-side alerts (fire while the app is closed) and account sync.
Nothing in the UI claims those exist.

## Data source (free, no key, real prices only)

- **Coinbase Exchange public market data** —
  `https://api.exchange.coinbase.com`
  - `GET /products/{PRODUCT}/stats` — 24h open/high/low/last/volume.
    24h change = `(last − open) / open`.
  - `GET /products/{PRODUCT}/candles?granularity=&start=&end=` —
    `[time, low, high, open, close, volume]` rows, newest first,
    max 300 per request. Timeframes: 1H = 60s buckets, 1D = 900s,
    1W = 3600s, 1M = 21600s.
  - Products: BTC-USD, ETH-USD, USDT-USD, SOL-USD, XRP-USD, ADA-USD,
    DOGE-USD, LTC-USD, LINK-USD, AVAX-USD.
- Why this source: the app already trusts Coinbase for its BTC/USD
  spot (`api.coinbase.com/v2/prices/BTC-USD/spot` in
  `SelfCustodyWallet` and `supabase/functions/_shared/price-index.ts`);
  the Exchange API adds stats + candles unauthenticated, with CORS
  `access-control-allow-origin: *` (verified live 2026-12-15, all ten
  products returning 200). CoinGecko's free no-key tier was rejected:
  tight rate limits and no reliable candle history without a key.
  Kraken public tickers were the fallback; one source keeps CSP and
  failure modes simple.
- **CSP:** `https://api.exchange.coinbase.com` is named in
  `connect-src` in `vercel.json`. Keep code and CSP in sync — a test
  pins both.
- **Rate discipline:** stats refresh every 30s, sparklines every 5min,
  candles every 60s, all fetched with a concurrency cap of 4
  (`mapWithConcurrency` in `src/lib/markets.ts`) so a refresh is never
  a 10-request burst against a per-IP public limit.
- **Honesty rules:** malformed/missing figures parse to `null` and the
  row shows "Unavailable"; a failed refresh over old data is labelled
  with the time the shown prices are from; 24h volume is labelled
  approximate (last price × coin volume). Coins other than BTC are
  market information only — BMaGlass Pay's wallet is Bitcoin, and
  USDT is a price row, not a product (stablecoins stay ditched).

## What is device-local today

- Watchlist: `localStorage` key `bmaglass.markets.watchlist.v1`
  (array of symbols). Works for guests, no account needed.
- Alerts: `localStorage` key `bmaglass.markets.priceAlerts.v1`
  (`{id, symbol, direction, targetPrice, createdAt, triggeredAt,
  triggeredPrice}`). Checked against each 30s stats refresh while
  `/markets` is open; firing shows an in-page toast and, with the
  user's permission, a browser `Notification`. A fired alert never
  re-fires until re-armed. The panel says plainly that alerts do not
  fire while the app is closed.

## Server-side alerts + account sync — design only, do not half-build

Needs a migration, RLS, a scheduled checker and a delivery channel.
Sketch for whoever builds it (with CEO go-ahead, since it adds tables
and a cron):

1. **Tables** (public schema, explicit GRANTs in the same migration
   per the 2026-10-30 Supabase grant rule — `authenticated` only,
   never `anon`, never `GRANT ... TO public`):
   - `price_alerts`: `id uuid pk`, `user_id uuid fk auth.users`,
     `symbol text` (CHECK against the supported list), `direction
     text check (direction in ('above','below'))`, `target_price
     numeric check (target_price > 0)`, `created_at`, `triggered_at`,
     `triggered_price numeric`, `notified_at`. Partial index on
     `(symbol) where triggered_at is null`.
   - `user_watchlist`: `user_id uuid fk`, `symbol text`, `created_at`,
     pk `(user_id, symbol)`.
   - RLS on both: own-rows only (`auth.uid() = user_id`) for
     select/insert/update/delete. No cross-table inline checks in
     policies (RLS recursion lesson) — these need none.
2. **Checker:** an edge function on a 1-minute schedule (pg_cron →
   function, or the platform scheduler) that (a) reads the distinct
   symbols with untriggered alerts, (b) fetches each symbol's stats
   from Coinbase Exchange **once** (not once per alert), (c) marks
   crossed alerts triggered with the observed price in one update per
   symbol, (d) enqueues notifications. Idempotent: the
   `triggered_at is null` predicate is the claim, so overlapping runs
   cannot double-fire. Cap alerts per user (e.g. 50) in the insert
   policy/RPC to bound abuse.
3. **Delivery:** in-app notification row first (existing notifications
   surface), then email via the existing mail path; Web Push (VAPID)
   is a further step needing a service worker + subscription table —
   scope it separately. Mark `notified_at` only after the channel
   accepts the message; retry un-notified triggered alerts on the
   next run with a cap.
4. **Client migration path:** on sign-in, offer to merge the
   device-local watchlist/alerts into the account (union for
   watchlist; alerts imported untriggered), then read/write the
   tables and keep localStorage as the guest store. The pure
   evaluation logic in `src/lib/marketsStorage.ts`
   (`evaluateAlerts`) is the same rule the server checker must
   implement: at-or-above / at-or-below, fire once, only on a real
   observed price.
5. **QA bar when built:** QA users only, seeded alerts against a
   stubbed price source in tests plus one live proof with a target
   the real price already crosses; purge QA rows to zero; verify RLS
   with a second QA user (cannot read or trigger another's alerts);
   prove the checker fires once under two overlapping runs.
