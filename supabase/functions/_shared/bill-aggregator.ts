// Bill-aggregator adapter contract — pinned by
// tests/payments/floatBillAggregator.test.ts. Import-free pure logic;
// the edge function supabase/functions/bill-aggregator supplies I/O.
//
// HONESTY RULE: no provider is contracted yet (Lenco bill-pay
// permission refused errorCode 13 on 2026-12-15; aggregators need a
// CEO contract). Every provider therefore refuses with
// not_configured until credentials + funded float + enable flag are
// ALL present. No path may report a bill as paid without a real
// provider settlement response.

export type BillAggregatorAction =
  | "catalogue"
  | "verify-customer"
  | "pay"
  | "status"
  | "refund";

export interface BillProduct {
  productId: string;
  provider: string;
  category: string; // airtime | mobile-data | cable-tv | electricity | water | isp | school-fees | other
  vendor: string;
  customerIdLabel: string;
  amountType: "fixed" | "range";
  fixedAmountMinor: number | null;
  minAmountMinor: number | null;
  maxAmountMinor: number | null;
  commissionPercentage: number | null;
}

export interface BillVerifyResult {
  customerId: string;
  customerName: string | null;
  balanceMinor: number | null;
}

export interface BillPayRequest {
  productId: string;
  customerId: string;
  amountMinor: number;
  reference: string; // our idempotency reference
}

export interface BillPayResult {
  providerReference: string;
  status: "pending" | "successful" | "failed";
  token: string | null; // e.g. ZESCO prepaid token
  commissionMinor: number | null;
}

/** The interface every bill provider implements (Lenco, aggregator…). */
export interface BillAggregatorProvider {
  readonly name: string;
  catalogue(): Promise<BillProduct[]>;
  verifyCustomer(productId: string, customerId: string): Promise<BillVerifyResult>;
  pay(req: BillPayRequest): Promise<BillPayResult>;
  status(providerReference: string): Promise<BillPayResult>;
  refund(providerReference: string): Promise<{ status: "refunded" | "failed" }>;
}

export class BillAggregatorNotConfigured extends Error {
  readonly code = "not_configured";
  constructor(provider: string) {
    super(
      `Bill payments via ${provider} are not configured. No biller integration is connected, so no money will be taken.`,
    );
    this.name = "BillAggregatorNotConfigured";
  }
}

/**
 * Generic aggregator stub: implements the interface, refuses every
 * call honestly. Replaced by a real client only after a CEO contract
 * + credentials + sandbox proof (see BILL-AGGREGATOR.md research).
 */
export function createUnconfiguredProvider(name: string): BillAggregatorProvider {
  const refuse = async (): Promise<never> => {
    throw new BillAggregatorNotConfigured(name);
  };
  return {
    name,
    catalogue: refuse,
    verifyCustomer: refuse,
    pay: refuse,
    status: refuse,
    refund: refuse,
  };
}

export type BillAggregatorGate =
  | { state: "ready" }
  | { state: "not_configured"; message: string }
  | { state: "not_enabled"; message: string }
  | { state: "float_unavailable"; message: string };

export const BILL_AGGREGATOR_NOT_LIVE_MESSAGE =
  "Bill payments are not live yet. No biller integration is connected, so no money will be taken.";

/**
 * Enablement gate: credentials secret AND enable flag AND funded
 * float (> 0, configured) must ALL hold before `pay`/`refund` run.
 * Read-only catalogue/verify need credentials only (probe path),
 * matching the existing Lenco bill-pay function.
 */
export function billAggregatorGate(opts: {
  credentialsConfigured: boolean;
  enabledFlag: boolean;
  floatConfigured: boolean;
  floatBalanceMinor: number;
  action: BillAggregatorAction;
}): BillAggregatorGate {
  if (!opts.credentialsConfigured) {
    return { state: "not_configured", message: BILL_AGGREGATOR_NOT_LIVE_MESSAGE };
  }
  if (opts.action === "pay" || opts.action === "refund") {
    if (!opts.enabledFlag) {
      return { state: "not_enabled", message: BILL_AGGREGATOR_NOT_LIVE_MESSAGE };
    }
    if (!opts.floatConfigured || opts.floatBalanceMinor <= 0) {
      return {
        state: "float_unavailable",
        message:
          "Bill payments are temporarily unavailable — aggregator float has not been funded. No money has moved.",
      };
    }
  }
  return { state: "ready" };
}

/** Which float rail a provider draws on. */
export function billProviderFloatRail(provider: string): string {
  return provider === "lenco" ? "lenco_zmw" : "bill_aggregator_zmw";
}

/** Normalise a Lenco /bills/products row into the adapter shape. */
export function mapLencoProduct(raw: Record<string, unknown>): BillProduct {
  const amount = (raw.amount ?? {}) as Record<string, unknown>;
  const toMinor = (v: unknown): number | null => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? Math.round(n * 100) : null;
  };
  return {
    productId: String(raw.id ?? raw.productId ?? ""),
    provider: "lenco",
    category: String(raw.category ?? "other"),
    vendor: String(raw.vendor ?? raw.name ?? ""),
    customerIdLabel: String(raw.customerIdLabel ?? "Account number"),
    amountType: amount.type === "fixed" ? "fixed" : "range",
    fixedAmountMinor: toMinor(amount.fixed),
    minAmountMinor: toMinor(amount.minimum),
    maxAmountMinor: toMinor(amount.maximum),
    commissionPercentage:
      raw.commissionPercentage == null ? null : Number(raw.commissionPercentage),
  };
}
