// usdt-server: server-side helpers shared by the custodial USDT edge
// functions (usdt-deposit-address, usdt-watcher, usdt-withdraw,
// usdt-convert, usdt-admin). Pure math/derivation lives in
// usdt-core.ts; this module owns I/O: Supabase service client, live
// rates, public chain RPCs, TronGrid.
//
// Secrets (edge-function secrets only, CEO-entered):
//   USDT_EVM_XPUB    watch-only account xpub m/44'/60'/0'
//   USDT_TRON_XPUB   watch-only account xpub m/44'/195'/0'
//   TRONGRID_API_KEY optional, raises TronGrid rate limits
// No seed/private key is read anywhere in this system. Withdrawal
// signing is a separate CEO-only hot-wallet step (docs/CUSTODIAL-USDT.md).

import { createClient } from "https://esm.sh/@supabase/supabase-js@2.119.0";
import { fetchMedianBtcUsd } from "./price-index.ts";
import {
  baseUnitsToMicro,
  deriveEvmDepositAddress,
  deriveTronDepositAddress,
  TRONGRID_ORIGIN,
  USDT_CHAINS,
  type UsdtChain,
} from "./usdt-core.ts";

export const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-cron-secret",
};

export const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });

// deno-lint-ignore no-explicit-any
export type AdminClient = any;

export function adminClient(): AdminClient {
  return createClient(
    Deno.env.get("SUPABASE_URL") ?? "",
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "",
    { auth: { persistSession: false, autoRefreshToken: false } },
  );
}

export interface UsdtConfig {
  deposits_enabled: boolean;
  withdrawals_enabled: boolean;
  convert_enabled: boolean;
  min_deposit_micro: number;
  min_withdraw_micro: number;
  max_withdraw_micro: number | null;
  convert_spread_bps: number;
}

export async function loadUsdtConfig(admin: AdminClient): Promise<UsdtConfig> {
  const { data, error } = await admin
    .from("usdt_config")
    .select(
      "deposits_enabled, withdrawals_enabled, convert_enabled, min_deposit_micro, min_withdraw_micro, max_withdraw_micro, convert_spread_bps",
    )
    .eq("id", 1)
    .maybeSingle();
  if (error || !data) {
    // Fail closed: an unreadable config means nothing is enabled.
    return {
      deposits_enabled: false,
      withdrawals_enabled: false,
      convert_enabled: false,
      min_deposit_micro: 1_000_000,
      min_withdraw_micro: 10_000_000,
      max_withdraw_micro: null,
      convert_spread_bps: 0,
    };
  }
  return data as UsdtConfig;
}

/** Public chain metadata for UI responses (no secrets, no RPC URLs). */
export function chainMeta() {
  return USDT_CHAINS.map((c) => ({
    id: c.id,
    label: c.label,
    family: c.family,
    contract: c.contract,
    decimals: c.decimals,
    deployment: c.deployment,
    required_confirmations: c.requiredConfirmations,
    explorer_tx_base: c.explorerTxBase,
  }));
}

export const evmXpubConfigured = () =>
  (Deno.env.get("USDT_EVM_XPUB") ?? "").trim().length > 0;
export const tronXpubConfigured = () =>
  (Deno.env.get("USDT_TRON_XPUB") ?? "").trim().length > 0;

/**
 * KYC gate for money-out / convert (just-in-time KYC, settled rule):
 * the authoritative tier derivation is p2p_kyc_tier; T0 = unverified.
 * Fail closed on any read error.
 */
export async function assertKycVerified(
  admin: AdminClient,
  userId: string,
): Promise<void> {
  const { data, error } = await admin.rpc("p2p_kyc_tier", {
    p_user_id: userId,
  });
  if (error || typeof data !== "string" || data === "T0") {
    throw new Error(
      "Identity verification is required for this. Complete KYC in the app, then try again.",
    );
  }
}

// ---------------------------------------------------------------------------
// Live rates for convert. BTC/USD: the shared 3-source median index
// (refuses on divergence). USDT/USD: Coinbase + Kraken cross-check.
// USD/ZMW: the stored exchange_rates table, resolved exactly as the
// currency-conversion RPC does (live validity window incl. open-ended
// rows, latest valid_from wins, direct pair else inverse — branch H
// rates truth). No rate is ever invented: missing = refusal.
// ---------------------------------------------------------------------------

export interface LiveRates {
  btcUsd: number;
  usdtUsd: number;
  usdZmw: number;
  asOf: string;
  source: string;
}

async function fetchUsdtUsd(): Promise<{ price: number; source: string }> {
  const attempts: Array<Promise<{ price: number; source: string } | null>> = [
    (async () => {
      try {
        const res = await fetch(
          "https://api.coinbase.com/v2/prices/USDT-USD/spot",
          { signal: AbortSignal.timeout(8000) },
        );
        if (!res.ok) return null;
        const price = Number.parseFloat((await res.json())?.data?.amount);
        return price > 0 ? { price, source: "coinbase" } : null;
      } catch {
        return null;
      }
    })(),
    (async () => {
      try {
        const res = await fetch(
          "https://api.kraken.com/0/public/Ticker?pair=USDTZUSD",
          { signal: AbortSignal.timeout(8000) },
        );
        if (!res.ok) return null;
        const result = (await res.json())?.result ?? {};
        const first = Object.values(result)[0] as { c?: string[] } | undefined;
        const price = Number.parseFloat(first?.c?.[0] ?? "");
        return price > 0 ? { price, source: "kraken" } : null;
      } catch {
        return null;
      }
    })(),
  ];
  const results = (await Promise.all(attempts)).filter(
    (r): r is { price: number; source: string } => r !== null,
  );
  if (results.length === 0) {
    throw new Error("Live USDT/USD price unavailable; refusing to guess.");
  }
  if (results.length === 2) {
    const [a, b] = results;
    if (Math.abs(a.price - b.price) / a.price > 0.01) {
      throw new Error("USDT/USD sources diverge; refusing to quote.");
    }
    return {
      price: (a.price + b.price) / 2,
      source: "coinbase+kraken",
    };
  }
  return results[0];
}

async function fetchUsdZmw(
  admin: AdminClient,
): Promise<{ rate: number; asOf: string }> {
  const nowIso = new Date().toISOString();
  const { data, error } = await admin
    .from("exchange_rates")
    .select("from_currency, to_currency, rate, valid_from, valid_until")
    .in("from_currency", ["USD", "ZMW"])
    .in("to_currency", ["USD", "ZMW"])
    .lte("valid_from", nowIso)
    .order("valid_from", { ascending: false })
    .limit(50);
  if (error || !data?.length) {
    throw new Error("No live USD/ZMW rate stored; refusing to guess.");
  }
  const live = data.filter(
    (r: { valid_until: string | null }) =>
      r.valid_until === null || r.valid_until >= nowIso,
  );
  const direct = live.find(
    (r: { from_currency: string; to_currency: string }) =>
      r.from_currency === "USD" && r.to_currency === "ZMW",
  );
  if (direct && Number(direct.rate) > 0) {
    return { rate: Number(direct.rate), asOf: direct.valid_from };
  }
  const inverse = live.find(
    (r: { from_currency: string; to_currency: string }) =>
      r.from_currency === "ZMW" && r.to_currency === "USD",
  );
  if (inverse && Number(inverse.rate) > 0) {
    return { rate: 1 / Number(inverse.rate), asOf: inverse.valid_from };
  }
  throw new Error("No live USD/ZMW rate stored; refusing to guess.");
}

export async function fetchLiveRates(admin: AdminClient): Promise<LiveRates> {
  const [btcUsd, usdt, zmw] = await Promise.all([
    fetchMedianBtcUsd(),
    fetchUsdtUsd(),
    fetchUsdZmw(admin),
  ]);
  return {
    btcUsd,
    usdtUsd: usdt.price,
    usdZmw: zmw.rate,
    asOf: new Date().toISOString(),
    source:
      `btc:median(coinbase,kraken,binance) usdt:${usdt.source} ` +
      `usd_zmw:exchange_rates@${zmw.asOf}`,
  };
}

// ---------------------------------------------------------------------------
// EVM public RPC (read-only): block number, Transfer logs, balanceOf.
// Endpoints are tried in order; a chain that answers nothing is
// reported as unavailable by the caller, never as zero.
// ---------------------------------------------------------------------------

async function evmRpc(
  chain: UsdtChain,
  method: string,
  params: unknown[],
): Promise<unknown> {
  let lastError: unknown = null;
  for (const url of chain.rpcUrls) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        signal: AbortSignal.timeout(15000),
      });
      if (!res.ok) throw new Error(`RPC ${res.status}`);
      const body = await res.json();
      if (body.error) throw new Error(body.error.message ?? "RPC error");
      return body.result;
    } catch (e) {
      lastError = e;
    }
  }
  throw lastError ?? new Error("RPC unavailable");
}

export async function evmBlockNumber(chain: UsdtChain): Promise<number> {
  const result = await evmRpc(chain, "eth_blockNumber", []);
  return Number(BigInt(result as string));
}

export interface EvmTransferLog {
  txHash: string;
  logIndex: number;
  from: string;
  to: string;
  baseUnits: bigint;
  blockNumber: number;
}

export async function evmTransferLogs(
  chain: UsdtChain,
  toAddresses: string[],
  fromBlock: number,
  toBlock: number,
): Promise<EvmTransferLog[]> {
  if (toAddresses.length === 0 || fromBlock > toBlock) return [];
  const { ERC20_TRANSFER_TOPIC, addressTopic } = await import("./usdt-core.ts");
  const result = await evmRpc(chain, "eth_getLogs", [{
    address: chain.contract,
    topics: [ERC20_TRANSFER_TOPIC, null, toAddresses.map(addressTopic)],
    fromBlock: "0x" + fromBlock.toString(16),
    toBlock: "0x" + toBlock.toString(16),
  }]) as Array<Record<string, unknown>>;
  return (result ?? []).map((log) => {
    const topics = log.topics as string[];
    return {
      txHash: log.transactionHash as string,
      logIndex: Number(BigInt(log.logIndex as string)),
      from: "0x" + topics[1].slice(26),
      to: "0x" + topics[2].slice(26),
      baseUnits: BigInt(log.data as string),
      blockNumber: Number(BigInt(log.blockNumber as string)),
    };
  });
}

/** ERC-20 balanceOf in micro-USDT, or null when the chain is unreachable. */
export async function evmUsdtBalanceMicro(
  chain: UsdtChain,
  address: string,
): Promise<bigint | null> {
  try {
    const data = "0x70a08231" + "0".repeat(24) +
      address.trim().toLowerCase().replace(/^0x/, "");
    const result = await evmRpc(chain, "eth_call", [
      { to: chain.contract, data },
      "latest",
    ]) as string;
    return baseUnitsToMicro(BigInt(result), chain.decimals);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// TronGrid (read-only). Anonymous tier is rate-limited; an optional
// TRONGRID_API_KEY secret raises the limit. On-demand/cron use only.
// ---------------------------------------------------------------------------

function tronHeaders(): Record<string, string> {
  const key = (Deno.env.get("TRONGRID_API_KEY") ?? "").trim();
  return key ? { "TRON-PRO-API-KEY": key } : {};
}

export interface TronTransfer {
  txHash: string;
  from: string;
  to: string;
  baseUnits: bigint;
  blockTimestamp: number;
}

export async function tronIncomingUsdt(
  address: string,
  contract: string,
): Promise<TronTransfer[] | null> {
  try {
    const url = `${TRONGRID_ORIGIN}/v1/accounts/${encodeURIComponent(address)}` +
      `/transactions/trc20?only_to=true&limit=50&contract_address=${contract}`;
    const res = await fetch(url, {
      headers: tronHeaders(),
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) return null;
    const body = await res.json();
    const rows = Array.isArray(body?.data) ? body.data : [];
    return rows
      .filter((r: { to?: string }) => r.to === address)
      .map((r: Record<string, unknown>) => ({
        txHash: r.transaction_id as string,
        from: r.from as string,
        to: r.to as string,
        baseUnits: BigInt(r.value as string),
        blockTimestamp: Number(r.block_timestamp ?? 0),
      }));
  } catch {
    return null;
  }
}

export async function tronNowBlock(): Promise<number | null> {
  try {
    const res = await fetch(`${TRONGRID_ORIGIN}/wallet/getnowblock`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...tronHeaders() },
      body: "{}",
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) return null;
    const body = await res.json();
    const n = body?.block_header?.raw_data?.number;
    return typeof n === "number" ? n : null;
  } catch {
    return null;
  }
}

export async function tronTxBlockNumber(
  txHash: string,
): Promise<number | null> {
  try {
    const res = await fetch(
      `${TRONGRID_ORIGIN}/wallet/gettransactioninfobyid`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", ...tronHeaders() },
        body: JSON.stringify({ value: txHash }),
        signal: AbortSignal.timeout(15000),
      },
    );
    if (!res.ok) return null;
    const body = await res.json();
    return typeof body?.blockNumber === "number" ? body.blockNumber : null;
  } catch {
    return null;
  }
}

/** Tron USDT balance in micro, or null when TronGrid is unreachable. */
export async function tronUsdtBalanceMicro(
  address: string,
  contract: string,
): Promise<bigint | null> {
  try {
    const res = await fetch(
      `${TRONGRID_ORIGIN}/v1/accounts/${encodeURIComponent(address)}`,
      { headers: tronHeaders(), signal: AbortSignal.timeout(15000) },
    );
    if (!res.ok) return null;
    const body = await res.json();
    const account = body?.data?.[0];
    if (!account) return 0n; // never-activated account holds nothing
    const entries = Array.isArray(account.trc20) ? account.trc20 : [];
    for (const entry of entries) {
      const raw = entry?.[contract];
      if (typeof raw === "string" && /^\d+$/.test(raw)) return BigInt(raw);
    }
    return 0n;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Deposit-address assignment, shared by usdt-deposit-address (app) and
// developer-api /stablecoins/deposit-address so both surfaces return
// the SAME stable per-user address. Callers gate on
// config.deposits_enabled BEFORE calling: while deposits are off no
// address is derived or returned (showing one traps early senders).
// ---------------------------------------------------------------------------

export async function ensureUsdtDepositAddresses(
  admin: AdminClient,
  userId: string,
  family: "evm" | "tron",
): Promise<{
  status: "ready" | "not_configured";
  message?: string;
  addresses: Array<{ chain: string; address: string; derivation_index: number }>;
}> {
  const xpub = (Deno.env.get(
    family === "evm" ? "USDT_EVM_XPUB" : "USDT_TRON_XPUB",
  ) ?? "").trim();
  if (!xpub) {
    return {
      status: "not_configured",
      message:
        "USDT deposits on this network are not configured yet. No address has been generated.",
      addresses: [],
    };
  }
  const { data: existing } = await admin
    .from("usdt_deposit_addresses")
    .select("chain, address, derivation_index")
    .eq("user_id", userId)
    .eq("family", family)
    .order("chain");
  if (existing?.length) return { status: "ready", addresses: existing };
  const { data: index, error: indexError } = await admin.rpc(
    "usdt_next_derivation_index",
    { p_family: family },
  );
  if (indexError) throw new Error("Could not allocate a deposit address.");
  const derivationIndex = Number(index);
  const address = family === "evm"
    ? deriveEvmDepositAddress(xpub, derivationIndex)
    : deriveTronDepositAddress(xpub, derivationIndex);
  const { data, error } = await admin.rpc("usdt_assign_deposit_address", {
    p_user_id: userId,
    p_family: family,
    p_address: address,
    p_derivation_index: derivationIndex,
  });
  if (error) {
    const { data: retry } = await admin
      .from("usdt_deposit_addresses")
      .select("chain, address, derivation_index")
      .eq("user_id", userId)
      .eq("family", family)
      .order("chain");
    if (retry?.length) return { status: "ready", addresses: retry };
    throw new Error("Could not assign a deposit address.");
  }
  return { status: "ready", addresses: data };
}

// ---------------------------------------------------------------------------
// Native-token (gas) balance of a hot wallet, major units, or null
// when unreachable — null is "unknown", never reported as zero.
// ---------------------------------------------------------------------------

export async function evmNativeBalance(
  chain: UsdtChain,
  address: string,
): Promise<number | null> {
  try {
    const result = await evmRpc(chain, "eth_getBalance", [address, "latest"]) as string;
    return Number(BigInt(result)) / 1e18;
  } catch {
    return null;
  }
}

/** Tron native balance in TRX (account balance is in sun). */
export async function tronNativeBalance(
  address: string,
): Promise<number | null> {
  try {
    const res = await fetch(
      `${TRONGRID_ORIGIN}/v1/accounts/${encodeURIComponent(address)}`,
      { headers: tronHeaders(), signal: AbortSignal.timeout(15000) },
    );
    if (!res.ok) return null;
    const body = await res.json();
    const account = body?.data?.[0];
    if (!account) return 0; // never-activated account holds nothing
    return typeof account.balance === "number" ? account.balance / 1e6 : null;
  } catch {
    return null;
  }
}
