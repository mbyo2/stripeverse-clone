# Platform float + bill-aggregator adapter (workstream N, 15 Dec 2026)

## Float model

`float_accounts` holds one row per rail (`lenco_zmw`, `btc_sats`,
`usdt_<chain>` ×6, `bill_aggregator_zmw`, `paypal_usd`), balances in
minor units (ngwee / sats / micro-USDT / cents). Rows seed **zero /
unconfigured** — no fake float. The super admin records real funded
float at `/admin/float` (admin reads, super_admin writes); every
change lands in `float_entries` with reason, reference and
before/after. Recording float does not move money.

RPCs (migration `20261288`): `admin_record_float`,
`admin_set_float_threshold` (super_admin session or service_role),
`float_check(rail, amount)` (admin/super_admin or service_role).
Crossing a low threshold inserts an `alert` notification to every
super_admin; the panel also banners low/unfunded rails.

## Pool gates — wiring status

`float_check` + `_shared/float-core.ts` `floatGate()` are the shared
gate. Deliberately **adapter-only in this wave** for BTC send, USDT
withdraw/convert and MoMo payout: those money RPCs were being merged
in parallel (workstreams J/K/L/M), so touching them risked clobber.
Wiring recipe per path, to land with each path's next change:

| Path | Rail | Call |
|---|---|---|
| BTC send | `btc_sats` | `float_check('btc_sats', amount_sats)` before broadcast; refuse `float_not_configured`/`float_insufficient` honestly (existing pool gate stays authoritative for observed coins) |
| USDT withdraw/convert | `usdt_<chain>` | alongside the observed-pool gate in `usdt-withdraw`/`usdt-convert` |
| Bill pay (Lenco) | `lenco_zmw` | already wired in `bill-aggregator` fn gate |
| Bill pay (aggregator) | `bill_aggregator_zmw` | already wired in `bill-aggregator` fn gate |
| MoMo payout | `lenco_zmw` | in `payout-submit` before disbursement |
| PayPal payout | `paypal_usd` | alongside existing platform-float backing |

Float is a **record**, not a second ledger: observed balances (BTC
pool, USDT watcher, Lenco account) remain the settlement truth.
Reconcile recorded float against provider balances whenever topping
up; a mismatch is an adjustment entry with a reason, never a silent
edit.

## Bill-aggregator adapter

`supabase/functions/bill-aggregator` fronts the provider interface
in `_shared/bill-aggregator.ts` (catalogue, verify-customer, pay,
status, refund):

- **lenco** provider: real Lenco Bills API client behind the
  existing permission gate (errorCode 13 until Lenco grants Zambia
  bill-pay). Catalogue/verify are read-only probes.
- **flutterwave / sampay / cellulant / aggregator** providers:
  registry slots (`BILL_PROVIDER_REGISTRY`) that still resolve to
  the stub refusing `not_configured`; unknown provider names refuse
  too. A real client replaces a slot only after a CEO contract +
  credentials + sandbox proof. Plug-in recipe, secret/flag slots
  and his-only inputs: `docs/bill-aggregator-runbook.md`.

`pay`/`refund` require **all three**: credentials secret
(`LENCO_BILLPAY_SECRET_KEY`, `FLUTTERWAVE_BILL_SECRET_KEY`,
`SAMPAY_BILL_API_KEY`, `CELLULANT_BILL_API_KEY` or
`BILL_AGGREGATOR_API_KEY`), enable flag (the matching `*_ENABLED`
slot), and funded float (`float_check` configured, balance > 0
and covering the bill amount). Even then,
`pay` refuses until the wallet debit/refund orchestration ships
sandbox-proven in the enablement change — flipping flags alone can
never take a user's money.

## Enablement (coordinator + CEO)

1. Apply migration `20261288`, deploy `bill-aggregator` from merged tip.
2. CEO funds float at providers, records it at `/admin/float`, sets
   low thresholds.
3. Bill pay: Lenco permission or aggregator contract (CEO), secrets
   pasted in Supabase dashboard only, sandbox E2E, then enable flag.
