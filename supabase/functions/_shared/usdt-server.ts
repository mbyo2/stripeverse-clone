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
  isUsableAccountXpub,
  validateAccountXpub,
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

// Configured means USABLE: a garbage/xprv/wrong-depth secret must read
// as not_configured everywhere (admin enable gate included), never as
// ready-then-500 on the deposit page.
export const evmXpubConfigured = () =>
  isUsableAccountXpub(Deno.env.get("USDT_EVM_XPUB"));
export const tronXpubConfigured = () =>
  isUsableAccountXpub(Deno.env.get("USDT_TRON_XPUB"));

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
  blockHash: string | null;
}

const EVM_TOPIC_ADDRESS_CHUNK = 50;

export async function evmTransferLogs(
  chain: UsdtChain,
  toAddresses: string[],
  fromBlock: number,
  toBlock: number,
  contract: string = chain.contract,
): Promise<EvmTransferLog[]> {
  if (toAddresses.length === 0 || fromBlock > toBlock) return [];
  const { ERC20_TRANSFER_TOPIC, addressTopic } = await import("./usdt-core.ts");
  const out: EvmTransferLog[] = [];
  // Chunk the OR-topic list: public RPCs reject very wide topic sets,
  // and one rejected call must not stall the whole chain scan.
  for (let i = 0; i < toAddresses.length; i += EVM_TOPIC_ADDRESS_CHUNK) {
    const chunk = toAddresses.slice(i, i + EVM_TOPIC_ADDRESS_CHUNK);
    const result = await evmRpc(chain, "eth_getLogs", [{
      address: contract,
      topics: [ERC20_TRANSFER_TOPIC, null, chunk.map(addressTopic)],
      fromBlock: "0x" + fromBlock.toString(16),
      toBlock: "0x" + toBlock.toString(16),
    }]) as Array<Record<string, unknown>>;
    for (const log of result ?? []) {
      // Drop malformed/reorged logs instead of letting one bad row
      // abort the whole chain scan (crafted-log DoS / reorg credit).
      const topics = log.topics as string[] | undefined;
      if (
        log.removed === true || !Array.isArray(topics) || topics.length < 3 ||
        !topics[1] || !topics[2] ||
        typeof log.data !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(log.data) ||
        typeof log.transactionHash !== "string"
      ) continue;
      try {
        out.push({
          txHash: log.transactionHash as string,
          logIndex: Number(BigInt(log.logIndex as string)),
          from: "0x" + topics[1].slice(26),
          to: "0x" + topics[2].slice(26),
          baseUnits: BigInt(log.data as string),
          blockNumber: Number(BigInt(log.blockNumber as string)),
          blockHash: (log.blockHash as string | undefined) ?? null,
        });
      } catch {
        continue;
      }
    }
  }
  return out;
}

/** Canonical block hash at a height, or null when unreachable. */
export async function evmBlockHash(
  chain: UsdtChain,
  blockNumber: number,
): Promise<string | null> {
  try {
    const block = await evmRpc(chain, "eth_getBlockByNumber", [
      "0x" + blockNumber.toString(16),
      false,
    ]) as { hash?: string } | null;
    return block?.hash?.toLowerCase() ?? null;
  } catch {
    return null;
  }
}

/** Native gas balance (wei), or null when unreachable. Never zero-faked. */
export async function evmNativeBalanceWei(
  chain: UsdtChain,
  address: string,
): Promise<bigint | null> {
  try {
    const result = await evmRpc(chain, "eth_getBalance", [address, "latest"]) as string;
    return BigInt(result);
  } catch {
    return null;
  }
}

/** ERC-20 balanceOf in micro-USDT, or null when the chain is unreachable. */
export async function evmUsdtBalanceMicro(
  chain: UsdtChain,
  address: string,
  contract: string = chain.contract,
  decimals: number = chain.decimals,
): Promise<bigint | null> {
  try {
    const data = "0x70a08231" + "0".repeat(24) +
      address.trim().toLowerCase().replace(/^0x/, "");
    const result = await evmRpc(chain, "eth_call", [
      { to: contract, data },
      "latest",
    ]) as string;
    return baseUnitsToMicro(BigInt(result), decimals);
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
  // Paginate with TronGrid's fingerprint cursor (cap 10 pages = 500
  // transfers/address/run). The old single limit=50 page silently
  // dropped older deposits / let dust-spam push a real deposit out.
  // Any page failure returns null (unreachable) rather than a partial
  // list that could be mistaken for complete. Multi-transfer txs are
  // kept (deterministic log indexes assigned by the watcher), so no
  // tx-hash dedupe here.
  const out: TronTransfer[] = [];
  let fingerprint: string | null = null;
  for (let page = 0; page < 10; page++) {
    try {
      const url = `${TRONGRID_ORIGIN}/v1/accounts/${encodeURIComponent(address)}` +
        `/transactions/trc20?only_to=true&limit=50&contract_address=${contract}` +
        (fingerprint ? `&fingerprint=${encodeURIComponent(fingerprint)}` : "");
      const res = await fetch(url, {
        headers: tronHeaders(),
        signal: AbortSignal.timeout(15000),
      });
      if (!res.ok) return null;
      const body = await res.json();
      const rows = Array.isArray(body?.data) ? body.data : [];
      for (const r of rows) {
        if (r?.to !== address) continue;
        // Verify token contract + type from the row itself, not just
        // the query filter: a look-alike TRC-20 must never credit.
        const tokenAddress = r?.token_info?.address;
        if (tokenAddress && tokenAddress !== contract) continue;
        if (r?.type && r.type !== "Transfer") continue;
        if (!r?.transaction_id) continue;
        out.push({
          txHash: r.transaction_id as string,
          from: r.from as string,
          to: r.to as string,
          baseUnits: BigInt(r.value as string),
          blockTimestamp: Number(r.block_timestamp ?? 0),
        });
      }
      const next = typeof body?.meta?.fingerprint === "string"
        ? body.meta.fingerprint
        : null;
      if (!next || next === fingerprint || rows.length === 0) break;
      fingerprint = next;
    } catch {
      return null;
    }
  }
  return out;
}

/** Native TRX balance in sun (gas float), or null when unreachable. */
export async function tronNativeBalanceSun(
  address: string,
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
    return typeof account.balance === "number" ? BigInt(account.balance) : 0n;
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

/** EVM tx receipt presence: true canonical, false missing/reorged-out,
 *  null unreachable (never treat unreachable as reorged). */
export async function evmTxCanonical(
  chain: UsdtChain,
  txHash: string,
): Promise<boolean | null> {
  try {
    const receipt = await evmRpc(chain, "eth_getTransactionReceipt", [txHash]);
    if (receipt === null) return false;
    const r = receipt as { status?: string };
    return r.status !== "0x0";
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
// XPUB must be a valid account-level xpub (stream A): absent, garbage,
// xprv or wrong-depth all read not_configured, no address generated.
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
  let fingerprintId: string;
  try {
    fingerprintId = validateAccountXpub(xpub).fingerprintId;
  } catch {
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
    p_xpub_fingerprint: fingerprintId,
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

// Native gas balance in MAJOR units (ETH/TRX/...), null = unknown.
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

/** Tron tx presence distinguishing missing from unreachable. */
export async function tronTxState(
  txHash: string,
): Promise<{ exists: boolean; blockNumber: number | null } | null> {
  try {
    const res = await fetch(`${TRONGRID_ORIGIN}/wallet/gettransactioninfobyid`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...tronHeaders() },
      body: JSON.stringify({ value: txHash }),
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) return null;
    const body = await res.json();
    if (!body || typeof body !== "object" || !("id" in body)) {
      return { exists: false, blockNumber: null };
    }
    return {
      exists: true,
      blockNumber: typeof body.blockNumber === "number" ? body.blockNumber : null,
    };
  } catch {
    return null;
  }
}

/** ERC-20 Transfer logs inside one tx receipt (withdrawal verify).
 *  null = unreachable; [] = canonical tx with no matching transfer. */
export async function evmTxTransfers(
  chain: UsdtChain,
  txHash: string,
  contract: string = chain.contract,
): Promise<Array<{ from: string; to: string; baseUnits: bigint }> | null> {
  try {
    const receipt = await evmRpc(chain, "eth_getTransactionReceipt", [txHash]) as
      | { status?: string; logs?: Array<Record<string, unknown>> }
      | null;
    if (!receipt || receipt.status === "0x0") return [];
    const { ERC20_TRANSFER_TOPIC } = await import("./usdt-core.ts");
    return (receipt.logs ?? [])
      .filter((log) =>
        String(log.address).toLowerCase() === contract.toLowerCase() &&
        (log.topics as string[])?.[0]?.toLowerCase() === ERC20_TRANSFER_TOPIC)
      .map((log) => {
        const topics = log.topics as string[];
        return {
          from: "0x" + topics[1].slice(26),
          to: "0x" + topics[2].slice(26),
          baseUnits: BigInt(log.data as string),
        };
      });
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
    if (!account) return 0;
    return typeof account.balance === "number" ? account.balance / 1e6 : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// USDC config + unsigned-tx chain reads (stream B, 2026-12-20).
// Read-only RPCs for building UNSIGNED transactions the CEO signs
// offline. Nothing here signs or broadcasts.
// ---------------------------------------------------------------------------

export interface StableConfig {
  usdc_deposits_enabled: boolean;
  usdc_withdrawals_enabled: boolean;
  usdc_min_deposit_micro: number;
  usdc_min_withdraw_micro: number;
  usdc_max_withdraw_micro: number | null;
}

export async function loadStableConfig(
  admin: AdminClient,
): Promise<StableConfig> {
  const { data, error } = await admin
    .from("stable_config")
    .select(
      "usdc_deposits_enabled, usdc_withdrawals_enabled, usdc_min_deposit_micro, usdc_min_withdraw_micro, usdc_max_withdraw_micro",
    )
    .eq("id", 1)
    .maybeSingle();
  if (error || !data) {
    // Fail closed: unreadable config = USDC disabled.
    return {
      usdc_deposits_enabled: false,
      usdc_withdrawals_enabled: false,
      usdc_min_deposit_micro: 1_000_000,
      usdc_min_withdraw_micro: 10_000_000,
      usdc_max_withdraw_micro: null,
    };
  }
  return data as StableConfig;
}

/** Pending nonce for an address, or null when unreachable. */
export async function evmNonce(
  chain: UsdtChain,
  address: string,
): Promise<number | null> {
  try {
    const result = await evmRpc(chain, "eth_getTransactionCount", [
      address,
      "pending",
    ]) as string;
    return Number(BigInt(result));
  } catch {
    return null;
  }
}

/** eth_estimateGas for an exact call, or null (revert/unreachable). */
export async function evmEstimateGas(
  chain: UsdtChain,
  from: string,
  to: string,
  data: string,
): Promise<bigint | null> {
  try {
    const result = await evmRpc(chain, "eth_estimateGas", [
      { from, to, data, value: "0x0" },
    ]) as string;
    return BigInt(result);
  } catch {
    return null;
  }
}

export interface EvmFeeData {
  /** BSC legacy gasPrice; null on EIP-1559 chains. */
  gasPriceWei: bigint | null;
  maxFeePerGasWei: bigint | null;
  maxPriorityFeePerGasWei: bigint | null;
}

/**
 * Fee data for an unsigned tx. BSC is legacy gasPrice. EIP-1559
 * chains: feeHistory base-fee (next block) * 2 + median priority
 * reward, falling back to eth_gasPrice as the cap. Null fields on
 * failure — the builder refuses rather than guessing a fee.
 */
export async function evmFeeData(chain: UsdtChain): Promise<EvmFeeData> {
  const none: EvmFeeData = {
    gasPriceWei: null,
    maxFeePerGasWei: null,
    maxPriorityFeePerGasWei: null,
  };
  try {
    if (chain.id === "bsc") {
      const gasPrice = await evmRpc(chain, "eth_gasPrice", []) as string;
      return { ...none, gasPriceWei: BigInt(gasPrice) };
    }
    try {
      const history = await evmRpc(chain, "eth_feeHistory", [
        "0x5",
        "latest",
        [50],
      ]) as { baseFeePerGas?: string[]; reward?: string[][] };
      const baseFees = history.baseFeePerGas ?? [];
      const nextBase = baseFees.length
        ? BigInt(baseFees[baseFees.length - 1])
        : 0n;
      const rewards = (history.reward ?? [])
        .map((r) => (r?.[0] ? BigInt(r[0]) : 0n))
        .sort((a, b) => (a < b ? -1 : 1));
      const priority = rewards.length ? rewards[Math.floor(rewards.length / 2)] : 0n;
      if (nextBase > 0n) {
        return {
          gasPriceWei: null,
          maxFeePerGasWei: nextBase * 2n + priority,
          maxPriorityFeePerGasWei: priority,
        };
      }
      throw new Error("empty fee history");
    } catch {
      const gasPrice = BigInt(
        await evmRpc(chain, "eth_gasPrice", []) as string,
      );
      if (gasPrice <= 0n) return none;
      return {
        gasPriceWei: null,
        maxFeePerGasWei: gasPrice,
        maxPriorityFeePerGasWei: gasPrice / 10n,
      };
    }
  } catch {
    return none;
  }
}

export interface EvmReceipt {
  status: string | null;
  gasUsed: bigint | null;
  effectiveGasPriceWei: bigint | null;
  blockNumber: number | null;
}

/** Receipt gas fields for settle accounting; null = unreachable/absent. */
export async function evmTxReceipt(
  chain: UsdtChain,
  txHash: string,
): Promise<EvmReceipt | null> {
  try {
    const receipt = await evmRpc(chain, "eth_getTransactionReceipt", [
      txHash,
    ]) as Record<string, string> | null;
    if (!receipt) return null;
    return {
      status: receipt.status ?? null,
      gasUsed: receipt.gasUsed ? BigInt(receipt.gasUsed) : null,
      effectiveGasPriceWei: receipt.effectiveGasPrice
        ? BigInt(receipt.effectiveGasPrice)
        : null,
      blockNumber: receipt.blockNumber
        ? Number(BigInt(receipt.blockNumber))
        : null,
    };
  } catch {
    return null;
  }
}
