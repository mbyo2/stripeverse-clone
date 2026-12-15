// Admin float pure logic — pinned by
// tests/payments/floatBillAggregator.test.ts. Import-free.
//
// HONESTY RULE: float is money the CEO has actually funded at a
// provider. A rail that was never configured, or sits at zero, is
// UNAVAILABLE — every money gate must refuse, never assume float.

export type FloatRail =
  | "lenco_zmw"
  | "btc_sats"
  | "usdt_tron"
  | "usdt_ethereum"
  | "usdt_base"
  | "usdt_polygon"
  | "usdt_arbitrum"
  | "usdt_bsc"
  | "bill_aggregator_zmw"
  | "paypal_usd";

export interface FloatRailMeta {
  rail: FloatRail;
  label: string;
  currency: string;
  /** Minor units per major unit (ngwee/cents/micro = 100/100/1e6; sats = 1). */
  minorPerMajor: number;
  unitLabel: string;
}

export const FLOAT_RAILS: FloatRailMeta[] = [
  { rail: "lenco_zmw", label: "Lenco (ZMW debit / payout account)", currency: "ZMW", minorPerMajor: 100, unitLabel: "K" },
  { rail: "btc_sats", label: "Bitcoin pool", currency: "BTC", minorPerMajor: 1, unitLabel: "sats" },
  { rail: "usdt_tron", label: "USDT — Tron (TRC-20)", currency: "USDT", minorPerMajor: 1_000_000, unitLabel: "USDT" },
  { rail: "usdt_ethereum", label: "USDT — Ethereum (ERC-20)", currency: "USDT", minorPerMajor: 1_000_000, unitLabel: "USDT" },
  { rail: "usdt_base", label: "USDT — Base", currency: "USDT", minorPerMajor: 1_000_000, unitLabel: "USDT" },
  { rail: "usdt_polygon", label: "USDT — Polygon", currency: "USDT", minorPerMajor: 1_000_000, unitLabel: "USDT" },
  { rail: "usdt_arbitrum", label: "USDT — Arbitrum", currency: "USDT", minorPerMajor: 1_000_000, unitLabel: "USDT" },
  { rail: "usdt_bsc", label: "USDT — BSC", currency: "USDT", minorPerMajor: 1_000_000, unitLabel: "USDT" },
  { rail: "bill_aggregator_zmw", label: "Bill aggregator (ZMW)", currency: "ZMW", minorPerMajor: 100, unitLabel: "K" },
  { rail: "paypal_usd", label: "PayPal (USD)", currency: "USD", minorPerMajor: 100, unitLabel: "$" },
];

export function floatRailMeta(rail: string): FloatRailMeta | null {
  return FLOAT_RAILS.find((r) => r.rail === rail) ?? null;
}

/** Which float rail backs each money path. Docs: docs/float-and-bill-aggregator.md */
export const FLOAT_GATE_RAILS = {
  btcSend: "btc_sats",
  usdtWithdraw: (chain: string) => `usdt_${chain}`,
  usdtConvert: (chain: string) => `usdt_${chain}`,
  billPay: "bill_aggregator_zmw",
  billPayLenco: "lenco_zmw",
  momoPayout: "lenco_zmw",
  paypalPayout: "paypal_usd",
} as const;

export interface FloatState {
  configured: boolean;
  balanceMinor: number;
  lowThresholdMinor: number;
}

export type FloatGate =
  | { state: "ok"; low: boolean }
  | { state: "not_configured"; message: string }
  | { state: "insufficient"; message: string };

export const FLOAT_NOT_CONFIGURED_MESSAGE =
  "This service is not available yet — its float has not been funded. No money has moved.";
export const FLOAT_INSUFFICIENT_MESSAGE =
  "This service is temporarily unavailable — float is too low right now. No money has moved.";

/** The gate every float-backed money path passes first. */
export function floatGate(state: FloatState, amountMinor: number): FloatGate {
  if (!state.configured || state.balanceMinor <= 0) {
    return { state: "not_configured", message: FLOAT_NOT_CONFIGURED_MESSAGE };
  }
  if (amountMinor > 0 && state.balanceMinor < amountMinor) {
    return { state: "insufficient", message: FLOAT_INSUFFICIENT_MESSAGE };
  }
  return {
    state: "ok",
    low: state.lowThresholdMinor > 0 && state.balanceMinor <= state.lowThresholdMinor,
  };
}

export function isLowFloat(state: FloatState): boolean {
  return state.lowThresholdMinor > 0 && state.balanceMinor <= state.lowThresholdMinor;
}

/** Parse a major-unit amount typed by the super admin into minor units. */
export function parseFloatAmount(raw: string, rail: FloatRail): number | null {
  const meta = floatRailMeta(rail);
  if (!meta) return null;
  const cleaned = raw.trim().replace(/,/g, "");
  if (!/^-?\d+(\.\d+)?$/.test(cleaned)) return null;
  const major = Number(cleaned);
  if (!Number.isFinite(major) || major === 0) return null;
  const minor = Math.round(major * meta.minorPerMajor);
  return minor === 0 ? null : minor;
}

export function formatFloatMinor(minor: number, rail: string): string {
  const meta = floatRailMeta(rail);
  if (!meta) return String(minor);
  if (meta.minorPerMajor === 1) return `${minor.toLocaleString("en-US")} sats`;
  const major = minor / meta.minorPerMajor;
  const digits = meta.minorPerMajor >= 1_000_000 ? 2 : 2;
  return `${meta.unitLabel}${major.toLocaleString("en-US", {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  })}`;
}
