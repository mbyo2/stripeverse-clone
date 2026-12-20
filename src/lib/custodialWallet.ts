// Custodial wallet (Binance-like) client contract layer.
//
// Assets: BTC / USDT / USDC / USD / ZMW in ONE custodial account.
// Money movement only through the deployed edge functions:
//   usdt-deposit-address  (deposit info; no address/QR while gated)
//   usdt-withdraw         (reserve-first queued withdrawals)
//   stablecoin-convert    (persisted quote -> atomic execute; the
//                          legacy usdt-convert fiat path is NEVER
//                          called from here — it stays gated off)
// Reads that RLS allows directly: usdt_pools (per-chain withdraw
// fee), usdt_config (velocity limits), stable_config (convert
// gate/fee), stable_accounts (own USDC), stable_convert_transactions
// (own convert history), stable_por_snapshots (aggregate PoR).
//
// Honesty: a gated asset shows its gate, never a fake address, QR,
// balance, price or fee. Unknown values render "not observed" /
// "unavailable", never zero.

import { supabase } from "@/integrations/supabase/client";
import type { UsdtDepositInfo } from "@/lib/usdtCustodial";

export type CustodialAsset = "BTC" | "USDT" | "USDC" | "USD" | "ZMW";

export interface AssetMeta {
  asset: CustodialAsset;
  name: string;
  decimals: number; // minor units per major: sats/micro/cents
  scope: "Global" | "Zambia";
  issuerNote: string;
}

export const ASSET_META: Record<CustodialAsset, AssetMeta> = {
  BTC: {
    asset: "BTC",
    name: "Bitcoin",
    decimals: 8,
    scope: "Global",
    issuerNote:
      "Custodial BTC: BMaGlass holds the keys for this balance. Sends settle on Lightning or on-chain from the platform pools; if a pool cannot cover a send it refuses honestly instead of promising.",
  },
  USDT: {
    asset: "USDT",
    name: "Tether USD",
    decimals: 6,
    scope: "Global",
    issuerNote:
      "USDT is issued by Tether (on BNB Smart Chain, by Binance) — not a bank deposit, and the issuer can freeze tokens at an address. It can lose its US-dollar peg.",
  },
  USDC: {
    asset: "USDC",
    name: "USD Coin",
    decimals: 6,
    scope: "Global",
    issuerNote:
      "USDC is issued by Circle — not a bank deposit, and the issuer can freeze tokens at an address. It can lose its US-dollar peg. USDC on Tron is not supported (Circle discontinued minting there in February 2024).",
  },
  USD: {
    asset: "USD",
    name: "US Dollar",
    decimals: 2,
    scope: "Global",
    issuerNote:
      "A USD balance held with BMaGlass Pay. It is not a bank deposit and is not insured by any deposit-insurance scheme.",
  },
  ZMW: {
    asset: "ZMW",
    name: "Zambian Kwacha",
    decimals: 2,
    scope: "Zambia",
    issuerNote:
      "A Zambian kwacha balance held with BMaGlass Pay for Zambian rails. It is not a bank deposit and is not insured by any deposit-insurance scheme.",
  },
};

export const ASSET_ORDER: CustodialAsset[] = ["BTC", "USDT", "USDC", "USD", "ZMW"];

/** BigInt-safe minor-unit formatting; never floats for stored value. */
export function formatMinor(
  minor: number | bigint | string | null | undefined,
  decimals: number,
): string {
  if (minor === null || minor === undefined) return "unavailable";
  let value: bigint;
  try {
    value = typeof minor === "bigint" ? minor : BigInt(Math.trunc(Number(minor)));
  } catch {
    return "unavailable";
  }
  const negative = value < 0n;
  const abs = negative ? -value : value;
  const scale = 10n ** BigInt(decimals);
  const whole = (abs / scale).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const fraction = (abs % scale)
    .toString()
    .padStart(decimals, "0")
    .replace(/0+$/, "");
  return `${negative ? "-" : ""}${whole}${fraction ? `.${fraction}` : ""}`;
}

export interface DepositGate {
  showAddress: boolean;
  address: string | null;
  reason: string | null;
}

/**
 * The ONLY path to a deposit address/QR: deposits enabled AND the
 * chain family ready AND a real derived address returned. Anything
 * else is an honest refusal with no address and no QR.
 */
export function depositGate(
  info: UsdtDepositInfo | null,
  chainId: string,
): DepositGate {
  if (!info) return { showAddress: false, address: null, reason: "Loading deposit details…" };
  const chain = info.chains.find((c) => c.id === chainId);
  if (!chain) return { showAddress: false, address: null, reason: "Unknown network." };
  if (!info.configured[chain.family]) {
    return {
      showAddress: false,
      address: null,
      reason:
        "Custodial deposits are not configured yet — no deposit address exists. Please do not send funds; nothing here is simulated.",
    };
  }
  if (!info.config.deposits_enabled) {
    return {
      showAddress: false,
      address: null,
      reason:
        "Deposits are not open yet. No deposit address is shown until deposits are enabled — please do not send USDT yet.",
    };
  }
  const family = info.families[chain.family];
  if (family.status !== "ready") {
    return {
      showAddress: false,
      address: null,
      reason: family.message ?? "Deposits are not available on this network yet.",
    };
  }
  const address =
    family.addresses.find((a) => a.chain === chainId)?.address ?? null;
  if (!address) {
    return {
      showAddress: false,
      address: null,
      reason: "No deposit address was returned for this network. Please do not send funds.",
    };
  }
  return { showAddress: true, address, reason: null };
}

export interface WithdrawSummary {
  amountMicro: bigint;
  feeMicro: bigint;
  totalDebitMicro: bigint; // amount + fee (fee is charged on top)
  receiveMicro: bigint; // amount
}

export function withdrawSummary(
  amountMicro: bigint,
  feeMicro: bigint,
): WithdrawSummary {
  return {
    amountMicro,
    feeMicro,
    totalDebitMicro: amountMicro + feeMicro,
    receiveMicro: amountMicro,
  };
}

/** Rolling-24h velocity headroom from the user's own withdrawals. */
export function velocityUsed(
  withdrawals: Array<{ amount_micro: number; fee_micro: number; status: string; created_at: string }>,
  nowMs: number,
): { usedMicro: bigint; count: number } {
  const since = nowMs - 24 * 60 * 60 * 1000;
  let used = 0n;
  let count = 0;
  for (const w of withdrawals) {
    if (!["queued", "queued_pool", "approved", "broadcast", "confirmed"].includes(w.status)) continue;
    if (new Date(w.created_at).getTime() < since) continue;
    used += BigInt(Math.trunc(w.amount_micro)) + BigInt(Math.trunc(w.fee_micro));
    count += 1;
  }
  return { usedMicro: used, count };
}

export type HistoryKind = "deposit" | "withdrawal" | "convert";

export interface HistoryEntry {
  id: string;
  kind: HistoryKind;
  asset: CustodialAsset;
  title: string;
  detail: string;
  status: string;
  createdAt: string;
}

export function filterHistory(
  entries: HistoryEntry[],
  filter: { kind: HistoryKind | "all"; asset: CustodialAsset | "all"; query: string },
): HistoryEntry[] {
  const q = filter.query.trim().toLowerCase();
  return entries
    .filter((e) => filter.kind === "all" || e.kind === filter.kind)
    .filter((e) => filter.asset === "all" || e.asset === filter.asset)
    .filter(
      (e) =>
        !q ||
        `${e.title} ${e.detail} ${e.status} ${e.asset}`.toLowerCase().includes(q),
    )
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

// ── Edge / RLS reads ─────────────────────────────────────────────

async function invoke<T>(fn: string, body: Record<string, unknown>): Promise<T> {
  const { data, error } = await supabase.functions.invoke(fn, { body });
  if (error) {
    const context = (error as { context?: Response }).context;
    if (context) {
      try {
        const parsed = await context.clone().json();
        if (parsed?.error) throw new Error(parsed.error);
      } catch (e) {
        if (e instanceof Error && e.message) throw e;
      }
    }
    throw new Error(error.message || "Request failed. Please try again.");
  }
  if (data?.error) throw new Error(data.error);
  return data as T;
}

export interface StableConfig {
  convert_enabled: boolean;
  convert_fee_bps: number;
  quote_ttl_seconds: number;
  max_slippage_bps: number;
}

export async function fetchStableConfig(): Promise<StableConfig | null> {
  const { data } = await supabase
    .from("stable_config" as never)
    .select("convert_enabled, convert_fee_bps, quote_ttl_seconds, max_slippage_bps")
    .eq("id", 1)
    .maybeSingle();
  return (data ?? null) as StableConfig | null;
}

export interface UsdtLimits {
  daily_withdraw_limit_micro: number | null;
  daily_withdraw_count_limit: number | null;
}

export async function fetchUsdtLimits(): Promise<UsdtLimits> {
  const { data } = await supabase
    .from("usdt_config" as never)
    .select("daily_withdraw_limit_micro, daily_withdraw_count_limit")
    .eq("id", 1)
    .maybeSingle();
  const row = data as UsdtLimits | null;
  return {
    daily_withdraw_limit_micro: row?.daily_withdraw_limit_micro ?? null,
    daily_withdraw_count_limit: row?.daily_withdraw_count_limit ?? null,
  };
}

/** Per-chain withdraw fee (micro-USDT), authenticated-readable RLS. */
export async function fetchWithdrawFees(): Promise<Record<string, number>> {
  const { data } = await supabase
    .from("usdt_pools" as never)
    .select("chain, withdraw_fee_micro");
  const fees: Record<string, number> = {};
  for (const row of (data ?? []) as Array<{ chain: string; withdraw_fee_micro: number }>) {
    fees[row.chain] = Number(row.withdraw_fee_micro);
  }
  return fees;
}

export interface UsdcAccount {
  balance_minor: number;
  reserved_minor: number;
}

export async function fetchUsdcAccount(): Promise<UsdcAccount | null> {
  const { data } = await supabase
    .from("stable_accounts" as never)
    .select("balance_minor, reserved_minor")
    .eq("asset", "USDC")
    .maybeSingle();
  return (data ?? null) as UsdcAccount | null;
}

export interface StableQuote {
  id: string;
  from_asset: CustodialAsset;
  to_asset: CustodialAsset;
  from_minor: number;
  gross_to_minor: number;
  fee_to_minor: number;
  net_to_minor: number;
  rate: number;
  rate_source: string;
  rate_as_of: string;
  fee_bps: number;
  max_slippage_bps: number;
  status: string;
  expires_at: string;
}

export const quoteStableConvert = (input: {
  from: CustodialAsset;
  to: CustodialAsset;
  amount: string;
}) =>
  invoke<{ quote: StableQuote }>("stablecoin-convert", {
    action: "quote",
    from_asset: input.from,
    to_asset: input.to,
    amount: input.amount,
    idempotency_key: `sq-${crypto.randomUUID()}`,
  });

export const executeStableConvert = (quoteId: string) =>
  invoke<{ conversion: Record<string, unknown> }>("stablecoin-convert", {
    action: "execute",
    quote_id: quoteId,
    idempotency_key: `sc-${crypto.randomUUID()}`,
  });

export interface ConvertHistoryRow {
  id: string;
  from_asset: CustodialAsset;
  to_asset: CustodialAsset;
  from_minor: number;
  gross_to_minor: number;
  fee_to_minor: number;
  net_to_minor: number;
  rate: number;
  fee_bps: number;
  created_at: string;
}

export async function listConvertHistory(): Promise<ConvertHistoryRow[]> {
  const { data } = await supabase
    .from("stable_convert_transactions" as never)
    .select(
      "id, from_asset, to_asset, from_minor, gross_to_minor, fee_to_minor, net_to_minor, rate, fee_bps, created_at",
    )
    .order("created_at", { ascending: false })
    .limit(50);
  return (data ?? []) as unknown as ConvertHistoryRow[];
}

export interface PorSnapshot {
  captured_at: string;
  assets: Array<{
    asset: string;
    liabilities_minor?: number;
    observed_minor?: number;
    headroom_minor?: number;
    coverage_bps?: number | null;
    stale?: boolean;
    configured?: boolean;
    status?: string;
  }>;
}

export async function fetchLatestPor(): Promise<PorSnapshot | null> {
  const { data } = await supabase
    .from("stable_por_snapshots" as never)
    .select("captured_at, assets")
    .order("captured_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  return (data ?? null) as PorSnapshot | null;
}
