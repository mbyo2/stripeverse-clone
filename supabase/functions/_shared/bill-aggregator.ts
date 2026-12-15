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
  /** For pay: float must cover this amount, not merely be > 0. */
  amountMinor?: number;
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
    if (
      opts.action === "pay" &&
      opts.amountMinor != null &&
      opts.amountMinor > 0 &&
      opts.floatBalanceMinor < opts.amountMinor
    ) {
      return {
        state: "float_unavailable",
        message:
          "Bill payments are temporarily unavailable — aggregator float is too low for this amount. No money has moved.",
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

// ---------------------------------------------------------------------
// Provider registry (swarm C, 15 Dec 2026): plug-in readiness for the
// three aggregator candidates from the aggregator REPORT —
// Flutterwave (self-serve, BoZ-licensed, Bills API), Sampay
// (SamAfrica Online, Zambian, API by request) and Cellulant Tingg
// (Lusaka office, B2B bills) — plus incumbent Lenco and the generic
// stub. The registry names ONLY the secret/flag slots, float rail
// and onboarding route. It contains no credentials, no endpoints
// and no catalogue claims: a provider's real client, base URL and
// vendor list land in its enablement change, after a CEO contract
// + sandbox proof. Until then every non-Lenco provider resolves to
// the unconfigured stub, so setting a secret or flag alone can
// never enable bill pay. Runbook: docs/bill-aggregator-runbook.md.
// ---------------------------------------------------------------------

export type BillProviderId =
  | "lenco"
  | "flutterwave"
  | "sampay"
  | "cellulant"
  | "aggregator";

export interface BillProviderDescriptor {
  id: BillProviderId;
  label: string;
  /** Supabase edge-function secret holding the API credential. */
  secretName: string;
  /** Secret that must read exactly "true" to enable pay/refund. */
  enableFlagName: string;
  /** Optional environment selector secret (sandbox|production). */
  environmentSecretName: string | null;
  floatRail: string;
  /** True only where a real client exists in this repo today. */
  clientImplemented: boolean;
  onboarding: string;
}

export const BILL_PROVIDER_REGISTRY: BillProviderDescriptor[] = [
  {
    id: "lenco",
    label: "Lenco Bill Payments",
    secretName: "LENCO_BILLPAY_SECRET_KEY",
    enableFlagName: "LENCO_BILLPAY_ENABLED",
    environmentSecretName: "LENCO_BILLPAY_ENVIRONMENT",
    floatRail: "lenco_zmw",
    clientImplemented: true,
    onboarding:
      "Incumbent gateway; Zambia bill-pay permission refused (errorCode 13, 2026-12-15) — CEO asks Lenco for permission, vendor list, commission and debit-account float terms.",
  },
  {
    id: "flutterwave",
    label: "Flutterwave Bills",
    secretName: "FLUTTERWAVE_BILL_SECRET_KEY",
    enableFlagName: "FLUTTERWAVE_BILL_ENABLED",
    environmentSecretName: "FLUTTERWAVE_BILL_ENVIRONMENT",
    floatRail: "bill_aggregator_zmw",
    clientImplemented: false,
    onboarding:
      "Self-serve business account (CEO KYB); verify the current Zambian biller catalogue in sandbox before promising any biller; wallet-balance float funded by CEO.",
  },
  {
    id: "sampay",
    label: "Sampay (SamAfrica Online)",
    secretName: "SAMPAY_BILL_API_KEY",
    enableFlagName: "SAMPAY_BILL_ENABLED",
    environmentSecretName: "SAMPAY_BILL_ENVIRONMENT",
    floatRail: "bill_aggregator_zmw",
    clientImplemented: false,
    onboarding:
      "Zambian aggregator; developer API access by request to the provider (CEO contract/KYB); confirm BoZ designation, catalogue, commission and float terms in writing.",
  },
  {
    id: "cellulant",
    label: "Cellulant Tingg",
    secretName: "CELLULANT_BILL_API_KEY",
    enableFlagName: "CELLULANT_BILL_ENABLED",
    environmentSecretName: "CELLULANT_BILL_ENVIRONMENT",
    floatRail: "bill_aggregator_zmw",
    clientImplemented: false,
    onboarding:
      "B2B onboarding via Cellulant commercial team (CEO contract/KYB; expect a longer onboarding); confirm utility/water coverage, fees and float terms in writing.",
  },
  {
    id: "aggregator",
    label: "Generic aggregator (undecided)",
    secretName: "BILL_AGGREGATOR_API_KEY",
    enableFlagName: "BILL_AGGREGATOR_ENABLED",
    environmentSecretName: "BILL_AGGREGATOR_ENVIRONMENT",
    floatRail: "bill_aggregator_zmw",
    clientImplemented: false,
    onboarding:
      "Placeholder slot for a future CEO-contracted aggregator not yet named in the registry.",
  },
];

/** Resolve a provider name; unknown names resolve to null and must refuse. */
export function resolveBillProvider(
  name: string | null | undefined,
): BillProviderDescriptor | null {
  const id = String(name ?? "").trim().toLowerCase();
  return BILL_PROVIDER_REGISTRY.find((p) => p.id === id) ?? null;
}

export function isKnownBillProvider(name: string | null | undefined): boolean {
  return resolveBillProvider(name) !== null;
}

const BILL_CATEGORIES = new Set([
  "airtime",
  "mobile-data",
  "cable-tv",
  "electricity",
  "water",
  "isp",
  "school-fees",
  "other",
]);

/** Normalise a provider's category spelling; unknown stays "other". */
export function normaliseBillCategory(raw: unknown): string {
  const c = String(raw ?? "").trim().toLowerCase().replace(/[\s_]+/g, "-");
  const aliases: Record<string, string> = {
    data: "mobile-data",
    "mobile-data": "mobile-data",
    cable: "cable-tv",
    tv: "cable-tv",
    dstv: "cable-tv",
    power: "electricity",
    prepaid: "electricity",
    zesco: "electricity",
    internet: "isp",
    broadband: "isp",
    tuition: "school-fees",
    education: "school-fees",
    school: "school-fees",
  };
  const mapped = aliases[c] ?? c;
  return BILL_CATEGORIES.has(mapped) ? mapped : "other";
}

function toMinorOrNull(v: unknown): number | null {
  if (v == null || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.round(n * 100) : null;
}

/**
 * Normalise a catalogue row from any aggregator into the adapter
 * shape. Field aliases cover the common spellings; absent amounts
 * and commission stay null — never invented. The enablement change
 * for a provider pins its exact shape with a sandbox fixture test.
 */
export function normaliseBillProduct(
  provider: string,
  raw: Record<string, unknown>,
): BillProduct {
  const amount = (raw.amount ?? {}) as Record<string, unknown>;
  const fixed = toMinorOrNull(
    amount.fixed ?? raw.fixedAmount ?? raw.fixed_amount ?? raw.amountFixed,
  );
  return {
    productId: String(raw.id ?? raw.productId ?? raw.product_id ?? raw.code ?? ""),
    provider,
    category: normaliseBillCategory(raw.category ?? raw.type ?? raw.service),
    vendor: String(raw.vendor ?? raw.biller ?? raw.name ?? raw.providerName ?? ""),
    customerIdLabel: String(
      raw.customerIdLabel ?? raw.customer_id_label ?? raw.accountLabel ?? "Account number",
    ),
    amountType: fixed != null || amount.type === "fixed" ? "fixed" : "range",
    fixedAmountMinor: fixed,
    minAmountMinor: toMinorOrNull(
      amount.minimum ?? amount.min ?? raw.minAmount ?? raw.min_amount,
    ),
    maxAmountMinor: toMinorOrNull(
      amount.maximum ?? amount.max ?? raw.maxAmount ?? raw.max_amount,
    ),
    commissionPercentage:
      raw.commissionPercentage == null && raw.commission_percentage == null
        ? null
        : Number(raw.commissionPercentage ?? raw.commission_percentage),
  };
}

/** Map a provider status spelling; anything unrecognised is pending, never success. */
export function mapAggregatorStatus(
  raw: unknown,
): "pending" | "successful" | "failed" {
  const s = String(raw ?? "").trim().toLowerCase();
  if (["successful", "success", "completed", "complete", "paid", "delivered"].includes(s)) {
    return "successful";
  }
  if (["failed", "failure", "error", "rejected", "cancelled", "canceled", "refunded", "reversed"].includes(s)) {
    return "failed";
  }
  return "pending";
}

/** Validate a pay request before any provider call or wallet debit. */
export function validateBillPayRequest(
  req: Partial<BillPayRequest>,
): { ok: true } | { ok: false; message: string } {
  if (!req.productId || !String(req.productId).trim()) {
    return { ok: false, message: "A biller product is required." };
  }
  if (!req.customerId || String(req.customerId).trim().length < 4) {
    return { ok: false, message: "A valid account/meter/phone number is required." };
  }
  if (
    req.amountMinor == null ||
    !Number.isInteger(req.amountMinor) ||
    req.amountMinor <= 0
  ) {
    return { ok: false, message: "A positive whole amount is required." };
  }
  if (!req.reference || !/^[A-Za-z0-9][A-Za-z0-9._-]{7,127}$/.test(req.reference)) {
    return { ok: false, message: "A valid idempotency reference is required." };
  }
  return { ok: true };
}

/** Our idempotency reference for a bill payment: bill-<provider>-<unique>. */
export function buildBillReference(provider: string, unique: string): string {
  const p = String(provider).trim().toLowerCase().replace(/[^a-z0-9-]/g, "");
  const u = String(unique).trim().replace(/[^A-Za-z0-9._-]/g, "");
  return `bill-${p || "aggregator"}-${u}`;
}
