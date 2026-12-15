# Bill-Pay Design — Lenco (gated, not live)

Status 2026-12-15: Lenco Bill Payments API exists (airtime, mobile-data,
cable-tv, electricity; commission per success) but our Zambia key is
refused: `GET /access/v2/bills/products` → 403 errorCode 13 "does not
have permission to access bill payments". Docs:
https://lenco-api.readme.io/reference/bill-payments

## Shipped on this branch (not deployed/applied)
- Fake-settlement `payBill` mutation removed (debited wallet, recorded
  `completed`, never settled with a biller).
- `/bill-payments` honest gated UI ("Coming soon" per biller, no pay form).
- `bill-pay` edge function: `catalogue` + `verify-customer` read-only
  Lenco proxies; `pay` refuses 503 until `LENCO_BILLPAY_ENABLED=true`.
  Secrets (names): `LENCO_BILLPAY_SECRET_KEY`, `LENCO_BILLPAY_ENVIRONMENT`,
  `LENCO_BILLPAY_ACCOUNT_ID`, `LENCO_BILLPAY_ENABLED`.
- Migration `20261280`: provider columns, status CHECK
  (pending|successful|failed|refunded), RLS SELECT-own only, scoped grants.
- `_shared/bill-payments.ts` pure logic + vitest pins.

## Pay flow to implement when permission lands (same change as flag flip)
1. Catalogue from Lenco products (never hard-coded prices); user picks
   product, enters customerId (label from `customerIdLabel`), amount
   validated against fixed|range rule.
2. `verify-customer` → show customer name; user confirms.
3. Insert `bill_payments` pending row with idempotency key (unique index).
4. Debit user ZMW wallet atomically (existing atomic-transfer RPC,
   reference = bill reference). Insufficient → fail before any provider call.
5. `POST /bills {productId, customerId, debitAccountId, amount, reference}`
   against the **funded platform Lenco account** (float = CEO-funded).
6. Settle by webhook (`bill-payment.successful|failed`, signature-verified
   like momo-webhook) + status polling fallback; store provider_reference,
   commission, and token/instructions (ZESCO prepaid token on receipt).
7. Failure/timeout after debit → automatic wallet refund, status
   `refunded`, `refunded_at` set, user notified. Never silent, never
   `successful` without provider confirmation.
8. Reconciliation: daily compare bill_payments vs Lenco bills list +
   debit-account balance; alert on pending > 1h.
9. Proofs before live: sandbox E2E (QA user, purge after), then K1
   production airtime + K1 ZESCO (token received) proofs.

## Coverage gaps needing aggregator/direct deals (CEO contracts)
Water utilities, ISP/fixed internet, school fees — no Lenco category.
Candidates researched 2026-12-15: Kazang (Lesaka VAS), Sampay, Ontech.
Ask Lenco first for airtime/data/electricity/cable-tv vendor list for
Zambia (ZESCO, MTN/Airtel/Zamtel, DStv/GOtv/TopStar) + commission %.
