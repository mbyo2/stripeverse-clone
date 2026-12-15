// Client mirror of supabase/functions/_shared/float-core.ts (house
// mirror pattern — tests/payments/floatBillAggregator.test.ts pins
// both copies to the same behaviour).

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

export function isLowFloat(state: {
  configured: boolean;
  balanceMinor: number;
  lowThresholdMinor: number;
}): boolean {
  return state.lowThresholdMinor > 0 && state.balanceMinor <= state.lowThresholdMinor;
}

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
  return `${meta.unitLabel}${major.toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}
