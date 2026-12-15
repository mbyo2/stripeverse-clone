// Bill-pay pure logic — Lenco Bill Payments API contract, pinned by
// tests/payments/billPayments.test.ts. Import-free (same pattern as
// _shared/telco-payments.ts).
//
// HONESTY RULE: Lenco's bill-pay API exists (categories airtime,
// mobile-data, cable-tv, electricity) but our Zambia key is refused
// with errorCode 13 ("does not have permission to access bill
// payments", probed 2026-12-15). Until Lenco grants permission and a
// sandbox E2E passes, no code path may debit a wallet for a bill or
// report a bill as paid.

export type BillCategory = "airtime" | "mobile-data" | "cable-tv" | "electricity";

export const BILL_CATEGORIES: BillCategory[] = [
  "airtime",
  "mobile-data",
  "cable-tv",
  "electricity",
];

export function lencoBillsBaseUrl(environment: string): string {
  return environment === "production"
    ? "https://api.lenco.co/access/v2"
    : "https://sandbox.lenco.co/access/v2";
}

export interface BillProductAmount {
  type: "fixed" | "range";
  fixed: string | null;
  minimum: string | null;
  maximum: string | null;
}

/** Validate a user-entered amount against a product's amount rule. */
export function validateBillAmount(
  amount: number,
  rule: BillProductAmount,
): { ok: true; amount: number } | { ok: false; message: string } {
  if (rule.type === "fixed") {
    const fixed = Number(rule.fixed);
    if (!Number.isFinite(fixed) || fixed <= 0) {
      return { ok: false, message: "This bill product is not available right now." };
    }
    return { ok: true, amount: fixed };
  }
  const min = Number(rule.minimum ?? 0);
  const max = Number(rule.maximum ?? Number.POSITIVE_INFINITY);
  if (!Number.isFinite(amount) || amount <= 0) {
    return { ok: false, message: "Enter a valid amount. No money has moved." };
  }
  if (amount < min || amount > max) {
    return {
      ok: false,
      message: `Amount must be between K${min} and K${max} for this bill. No money has moved.`,
    };
  }
  return { ok: true, amount };
}

/** Customer identifier (phone / meter / smartcard): conservative shape. */
export function validateCustomerId(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const id = raw.trim().replace(/[\s-]/g, "");
  if (!/^[A-Za-z0-9+]{5,32}$/.test(id)) return null;
  return id;
}

export type BillPayGate =
  | { state: "not_configured"; message: string }
  | { state: "not_enabled"; message: string }
  | { state: "ready" };

export const BILL_PAY_NOT_LIVE_MESSAGE =
  "Bill payments are not live yet. No biller integration is connected, so no money will be taken.";

/**
 * The gate every bill-pay action passes first. `pay` additionally
 * requires the explicit enabled flag, which is only set after Lenco
 * grants bill-pay permission AND a sandbox E2E proof passes.
 */
export function billPayGate(opts: {
  secretConfigured: boolean;
  enabledFlag: boolean;
  action: "catalogue" | "verify-customer" | "pay";
}): BillPayGate {
  if (!opts.secretConfigured) {
    return { state: "not_configured", message: BILL_PAY_NOT_LIVE_MESSAGE };
  }
  if (opts.action === "pay" && !opts.enabledFlag) {
    return { state: "not_enabled", message: BILL_PAY_NOT_LIVE_MESSAGE };
  }
  return { state: "ready" };
}

/** Map a Lenco bills API error body to our honest outcome. */
export function mapLencoBillsError(
  httpStatus: number,
  body: { errorCode?: string; message?: string } | null,
): { code: string; message: string; httpStatus: number } {
  if (body?.errorCode === "13" || /does not have permission/i.test(body?.message ?? "")) {
    return {
      code: "bill_payments_not_enabled",
      message: BILL_PAY_NOT_LIVE_MESSAGE,
      httpStatus: 503,
    };
  }
  if (httpStatus === 401 || httpStatus === 403) {
    return {
      code: "bill_payments_not_enabled",
      message: BILL_PAY_NOT_LIVE_MESSAGE,
      httpStatus: 503,
    };
  }
  return {
    code: "biller_unavailable",
    message: "The biller service couldn't be reached. No money has moved.",
    httpStatus: 502,
  };
}

export type BillPaymentStatus = "pending" | "successful" | "failed" | "refunded";

/** Lenco status word -> our ledger status. Unknown stays pending. */
export function mapBillStatus(raw: unknown): BillPaymentStatus {
  switch (String(raw ?? "").toLowerCase()) {
    case "successful":
    case "success":
    case "completed":
      return "successful";
    case "failed":
    case "failure":
      return "failed";
    default:
      return "pending";
  }
}
