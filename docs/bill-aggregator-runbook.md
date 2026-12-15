# Bill-aggregator plug-in runbook (swarm C, 15 Dec 2026)

State today, verified live 15 Dec 2026: **no biller integration is
connected and no money can be taken for bills.** `bill-aggregator`
and `bill-pay` answer an authenticated caller `503
bill_payments_not_configured` for catalogue / verify-customer / pay /
status / refund (401 unauthenticated). Custodial USDT flags
(`deposits_enabled`, `withdrawals_enabled`, `convert_enabled`) are
all `false`; deposit addresses answer `not_configured` per family,
withdraw/convert answer `409 not_enabled`. Float: all 10 rails
(`lenco_zmw`, `btc_sats`, `usdt_tron`, `usdt_ethereum`, `usdt_base`,
`usdt_polygon`, `usdt_arbitrum`, `usdt_bsc`, `bill_aggregator_zmw`,
`paypal_usd`) sit at zero / unconfigured, `float_entries` is empty,
reads are admin/super_admin-only (a plain user gets `[]`), and the
write RPCs refuse non-super-admins. Nothing in this runbook changes
that state; it is the recipe for plugging a provider in honestly.

## Provider slots (registry in `_shared/bill-aggregator.ts`)

`BILL_PROVIDER_REGISTRY` is the single source for provider ids,
secret/flag slot names and float rails. Only Lenco has a client;
Flutterwave, Sampay and Cellulant are named slots that still resolve
to the unconfigured stub. Unknown `BILL_AGGREGATOR_PROVIDER` values
refuse `503 not_configured`. Setting a secret or an enable flag
alone can never enable pay: the gate also needs funded float
covering the amount, and `pay` still refuses until the wallet
debit/refund orchestration ships sandbox-proven in the enablement
change.

| Provider | Secret slot | Enable flag | Float rail | Route in |
|---|---|---|---|---|
| Lenco | `LENCO_BILLPAY_SECRET_KEY` (+ `_ENVIRONMENT`, `_ACCOUNT_ID`) | `LENCO_BILLPAY_ENABLED` | `lenco_zmw` | CEO asks Lenco: Zambia bill-pay permission (refused errorCode 13), vendor list, commission, debit-account float terms |
| Flutterwave | `FLUTTERWAVE_BILL_SECRET_KEY` (+ `FLUTTERWAVE_BILL_ENVIRONMENT`) | `FLUTTERWAVE_BILL_ENABLED` | `bill_aggregator_zmw` | CEO self-serve business account + KYB; verify Zambian catalogue in sandbox first |
| Sampay | `SAMPAY_BILL_API_KEY` (+ `SAMPAY_BILL_ENVIRONMENT`) | `SAMPAY_BILL_ENABLED` | `bill_aggregator_zmw` | CEO contract/KYB via provider business relations; confirm BoZ designation in writing |
| Cellulant | `CELLULANT_BILL_API_KEY` (+ `CELLULANT_BILL_ENVIRONMENT`) | `CELLULANT_BILL_ENABLED` | `bill_aggregator_zmw` | CEO B2B contract/KYB; expect longer onboarding |
| Generic | `BILL_AGGREGATOR_API_KEY` (+ `BILL_AGGREGATOR_ENVIRONMENT`) | `BILL_AGGREGATOR_ENABLED` | `bill_aggregator_zmw` | Placeholder for a future named aggregator |

Select with `BILL_AGGREGATOR_PROVIDER=lenco|flutterwave|sampay|cellulant|aggregator`.
All secrets are pasted by the CEO into Supabase edge-function
secrets only — never in chat, repo, or client.

## Plug-in recipe (one provider per change)

1. **Contract first (CEO):** signed terms naming the Zambian
   catalogue actually covered (airtime/data, ZESCO token return,
   DStv/GOtv/TopStar, water, ISP, school fees), commission/fee per
   product, float model + minimum + top-up route, settlement and
   refund/reversal behaviour, webhook signing, sandbox access.
   Vendor marketing claims are not catalogue proof.
2. **Sandbox client:** implement `BillAggregatorProvider`
   (catalogue / verifyCustomer / pay / status / refund) in the
   `bill-aggregator` edge function behind the registry slot. Map
   catalogue rows with `normaliseBillProduct`, statuses with
   `mapAggregatorStatus` (unknown = pending, never success), and
   pin the provider's exact sandbox payloads as fixture tests
   beside `tests/payments/floatBillAggregator.test.ts`. No
   hard-coded prices or vendors; absent commission stays `null`.
3. **Money orchestration (same change):** verify-customer → insert
   `bill_payments` pending with idempotency reference
   (`buildBillReference`) → debit user ZMW wallet atomically →
   provider pay against funded float → settle by signed webhook +
   status polling; store provider reference, commission and token
   (ZESCO). Failure/timeout after debit → automatic wallet refund,
   status `refunded`, user notified. Never `successful` without a
   provider settlement response. Validate with
   `validateBillPayRequest` before any debit.
4. **Float (CEO money):** fund the provider wallet/debit account,
   record it at `/admin/float` on the provider's rail with reason +
   reference, set a low threshold. The gate refuses pay when float
   is unconfigured, zero, or below the bill amount.
5. **Proofs before any flag:** sandbox E2E with a QA user (catalogue
   → verify → pay → token/receipt → forced failure → refund),
   purge QA to zero, then a small real production proof per biller
   class. Only then set the enable flag (`true`) — CEO decision.
6. **Operate:** daily reconciliation of `bill_payments` vs provider
   statement + float balance; alert on pending > 1h and low float;
   top-ups recorded as float entries, never silent edits.

## His-only inputs (cannot be done for him)

- Provider choice, contract signature and KYB documents.
- Credentials pasted into Supabase secrets; enable-flag flip.
- Float funding (amount, funding account, top-up threshold and who
  approves top-ups) at Lenco / Flutterwave / Sampay / Cellulant.
- Custodial USDT: offline seed + XPUB secrets, hot wallets, USDT +
  gas float, withdraw fees / convert spread, flag flips — see the
  custodial-USDT architecture note. Ships disabled until then.
- Lenco bill-pay permission ask (Theresa Yombwe / Inutu Lyambela).
