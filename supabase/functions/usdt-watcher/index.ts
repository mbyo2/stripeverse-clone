// usdt-watcher: scans assigned custodial USDT + USDC (EVM, flag-gated)
// deposit addresses on
// public chain APIs and credits confirmed deposits exactly once via
// usdt_credit_deposit (idempotent journal). Also refreshes per-chain
// pool observations (hot wallet vs unswept deposit-address balances,
// split since 2026-12-20) and native gas-float observations so
// withdrawal/convert pool gates read honest, fresh backing.
//
// Auth: cron only — x-cron-secret header matching CRON_SECRET, or the
// service-role bearer the pg_cron bridge sends (same pattern as
// btc-watcher). A signed-in user may trigger a scan of ONLY their own
// addresses (deposit page "check now").
//
// Confirmations: per-chain thresholds in usdt-core, scaled up for
// large deposits (effectiveRequiredConfirmations), snapshotted onto
// each deposit row. Below-minimum deposits are recorded, never
// credited, never silently dropped.
//
// Reorgs (2026-12-20): removed=true logs are dropped in usdt-server;
// before crediting, the log's block hash is checked against the
// canonical hash at that height; detected deposits whose tx vanishes
// are marked reorged; a credited deposit that vanishes raises an
// alert row — the ledger is NEVER auto-debited (CEO decision).
//
// Scale: address lists are paginated (the old LIMIT 250 silently
// stopped watching user 251+). EVM backfill is progressive: a cursor
// far behind the tip advances window by window across runs instead of
// jumping over unscanned blocks.

import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import {
  assignTronLogIndexes,
  baseUnitsToMicro,
  classifyDepositObservation,
  effectiveRequiredConfirmations,
  normalizeTxHash,
  USDT_CHAINS,
  type UsdtChain,
} from "../_shared/usdt-core.ts";
import { dispatchStablecoinEvent } from "../_shared/developer-webhooks.ts";
import {
  stableChainView,
  USDC_EVM_CHAIN_IDS,
  type StablecoinAsset,
} from "../_shared/stablecoin-sweep-core.ts";
import {
  adminClient,
  corsHeaders,
  evmBlockHash,
  evmBlockNumber,
  evmNativeBalance,
  evmNativeBalanceWei,
  evmTransferLogs,
  evmTxCanonical,
  evmUsdtBalanceMicro,
  json,
  loadStableConfig,
  tronIncomingUsdt,
  tronNativeBalance,
  tronNativeBalanceSun,
  tronNowBlock,
  tronTxState,
  tronUsdtBalanceMicro,
} from "../_shared/usdt-server.ts";

type Admin = ReturnType<typeof adminClient>;

const ADDRESS_PAGE = 500;
const EVM_LOG_WINDOW = 2000; // blocks per eth_getLogs call
const MAX_WINDOWS_PER_RUN = 25; // 50k blocks/run/chain, then resume

interface AddressRow { user_id: string; address: string }

async function allDepositAddresses(
  admin: Admin,
  chainId: string,
  userId: string | null,
): Promise<AddressRow[]> {
  const rows: AddressRow[] = [];
  for (let from = 0; ; from += ADDRESS_PAGE) {
    let query = admin
      .from("usdt_deposit_addresses")
      .select("user_id, address")
      .eq("chain", chainId)
      .eq("is_active", true)
      .order("id")
      .range(from, from + ADDRESS_PAGE - 1);
    if (userId) query = query.eq("user_id", userId);
    const { data, error } = await query;
    if (error) throw new Error(`address page failed: ${error.message}`);
    rows.push(...((data ?? []) as AddressRow[]));
    if (!data || data.length < ADDRESS_PAGE) break;
  }
  return rows;
}

async function recordAndMaybeCredit(
  admin: Admin,
  deposit: {
    userId: string;
    asset: StablecoinAsset;
    chain: UsdtChain;
    address: string;
    txHash: string;
    logIndex: number;
    from: string;
    baseUnits: bigint;
    confirmations: number;
    blockNumber: number | null;
    blockHash: string | null;
    canonical: boolean;
  },
): Promise<"credited" | "detected" | "below_minimum" | "reorged" | "other"> {
  const amountMicro = baseUnitsToMicro(deposit.baseUnits, deposit.chain.decimals);
  const required = effectiveRequiredConfirmations(deposit.chain, amountMicro);
  const { data, error } = await admin.rpc("usdt_record_deposit", {
    p_user_id: deposit.userId,
    p_chain: deposit.chain.id,
    p_address: deposit.address,
    p_tx_hash: normalizeTxHash(deposit.chain.family, deposit.txHash),
    p_log_index: deposit.logIndex,
    p_from_address: deposit.from,
    p_amount_base_units: deposit.baseUnits.toString(),
    p_amount_micro: amountMicro.toString(),
    p_confirmations: deposit.confirmations,
    p_required_confirmations: required,
    p_block_number: deposit.blockNumber,
    p_block_hash: deposit.blockHash,
    p_asset: deposit.asset,
  });
  if (error || !data?.id) {
    console.error("usdt_record_deposit failed", deposit.chain.id, error);
    return "other";
  }
  const action = classifyDepositObservation({
    status: data.status,
    canonical: deposit.canonical,
    confirmations: deposit.confirmations,
    requiredConfirmations: required,
  });
  if (action === "ignore_terminal") {
    if (data.status === "credited") {
      // Exactly-once claim inside dispatch: rescans stay silent.
      await announceDepositCredited(admin, deposit, data.id, amountMicro);
      return "credited";
    }
    return "detected";
  }
  if (action === "mark_reorged" || action === "alert_credited_reorg") {
    await admin.rpc("usdt_mark_deposit_reorged", { p_deposit_id: data.id });
    return "reorged";
  }
  if (action === "wait") return "detected";
  const { data: credit, error: creditError } = await admin.rpc(
    "usdt_credit_deposit",
    { p_deposit_id: data.id },
  );
  if (creditError) {
    console.error("usdt_credit_deposit failed", data.id, creditError);
    return "other";
  }
  if (credit?.status === "credited") {
    await announceDepositCredited(admin, deposit, data.id, amountMicro);
    return "credited";
  }
  return credit?.status === "credited"
    ? "credited"
    : credit?.status === "below_minimum"
    ? "below_minimum"
    : "detected";
}

/** Re-check detected (uncredited) deposits for disappearance/reorg. */
async function recheckDetected(
  admin: Admin,
  chain: UsdtChain,
  asset: StablecoinAsset = "USDT",
): Promise<number> {
  const { data: pending } = await admin
    .from("usdt_deposits")
    .select("id, tx_hash, status")
    .eq("chain", chain.id)
    .eq("asset", asset)
    .eq("status", "detected")
    .order("created_at")
    .limit(100);
  let reorged = 0;
  for (const dep of pending ?? []) {
    const canonical = chain.family === "tron"
      ? (await tronTxState(dep.tx_hash))?.exists ?? null
      : await evmTxCanonical(chain, dep.tx_hash);
    if (canonical === false) {
      await admin.rpc("usdt_mark_deposit_reorged", { p_deposit_id: dep.id });
      reorged++;
    }
    // canonical === null (unreachable): leave untouched, retry next run.
  }
  return reorged;
}

/** stablecoin.deposit.credited, exactly once per deposit row
 *  (claim in developer_event_dispatches; rescans stay silent). */
async function announceDepositCredited(
  admin: Admin,
  deposit: {
    userId: string; asset: StablecoinAsset; chain: UsdtChain;
    txHash: string; from: string;
  },
  depositId: string,
  amountMicro: bigint,
): Promise<void> {
  await dispatchStablecoinEvent(admin, deposit.userId, "stablecoin.deposit.credited", {
    deposit_id: depositId, asset: deposit.asset, chain: deposit.chain.id,
    tx_hash: deposit.txHash,
    from_address: deposit.from, amount_micro: Number(amountMicro),
  }, depositId).catch(() => false);
}

async function scanEvmChain(
  admin: Admin,
  chain: UsdtChain,
  userId: string | null,
  asset: StablecoinAsset = "USDT",
): Promise<Record<string, unknown>> {
  const addresses = await allDepositAddresses(admin, chain.id, userId);
  if (!addresses.length) return { asset, chain: chain.id, addresses: 0 };

  const tip = await evmBlockNumber(chain);
  const { data: state } = await admin
    .from("usdt_watcher_state")
    .select("last_scanned_block")
    .eq("chain", chain.id)
    .eq("asset", asset)
    .maybeSingle();
  const cursor = Number(state?.last_scanned_block ?? 0);
  // User-triggered: bounded lookback. Cron: resume from cursor; a
  // long outage backfills progressively (lagging=true) — blocks are
  // never skipped by clamping the start to tip-N.
  const startBlock = userId
    ? Math.max(tip - EVM_LOG_WINDOW * 5, 0)
    : cursor > 0
    ? Math.min(cursor, tip)
    : Math.max(tip - EVM_LOG_WINDOW * 5, 0);
  const endBlock = userId
    ? tip
    : Math.min(tip, startBlock + EVM_LOG_WINDOW * MAX_WINDOWS_PER_RUN - 1);
  const lagging = !userId && endBlock < tip;

  const byAddress = new Map<string, string>(
    addresses.map((a) => [a.address.toLowerCase(), a.user_id]),
  );
  const blockHashCache = new Map<number, string | null>();
  let credited = 0, detected = 0, belowMinimum = 0, reorged = 0;
  for (let from = startBlock; from <= endBlock; from += EVM_LOG_WINDOW) {
    const to = Math.min(from + EVM_LOG_WINDOW - 1, endBlock);
    const logs = await evmTransferLogs(chain, [...byAddress.keys()], from, to);
    for (const log of logs) {
      const owner = byAddress.get(log.to.toLowerCase());
      if (!owner) continue;
      // Canonical-hash check before any credit decision: if the hash
      // we saw is not the canonical hash at that height, the log is
      // on a dead fork. Unreachable hash RPC = wait, never credit.
      let canonical = true;
      if (log.blockHash) {
        if (!blockHashCache.has(log.blockNumber)) {
          blockHashCache.set(log.blockNumber, await evmBlockHash(chain, log.blockNumber));
        }
        const canonicalHash = blockHashCache.get(log.blockNumber);
        canonical = canonicalHash !== null &&
          canonicalHash === log.blockHash.toLowerCase();
        if (canonicalHash === null) {
          detected++;
          continue;
        }
      }
      const outcome = await recordAndMaybeCredit(admin, {
        userId: owner,
        asset,
        chain,
        address: log.to,
        txHash: log.txHash,
        logIndex: log.logIndex,
        from: log.from,
        baseUnits: log.baseUnits,
        confirmations: Math.max(tip - log.blockNumber + 1, 0),
        blockNumber: log.blockNumber,
        blockHash: log.blockHash,
        canonical,
      });
      if (outcome === "credited") credited++;
      else if (outcome === "below_minimum") belowMinimum++;
      else if (outcome === "reorged") reorged++;
      else if (outcome === "detected") detected++;
    }
  }
  if (!userId) {
    await admin.from("usdt_watcher_state").upsert({
      chain: chain.id,
      asset,
      // Rewind by confirmation depth so pending deposits keep being
      // re-observed; when lagging, advance only to what was scanned.
      last_scanned_block: lagging
        ? Math.max(endBlock - chain.requiredConfirmations, 0)
        : Math.max(tip - chain.requiredConfirmations - 5, 0),
      updated_at: new Date().toISOString(),
    });
    reorged += await recheckDetected(admin, chain, asset);
  }
  return {
    asset,
    chain: chain.id,
    addresses: addresses.length,
    tip,
    scanned_from: startBlock,
    scanned_to: endBlock,
    lagging,
    credited,
    detected,
    below_minimum: belowMinimum,
    reorged,
  };
}

async function scanTron(
  admin: Admin,
  chain: UsdtChain,
  userId: string | null,
): Promise<Record<string, unknown>> {
  const addresses = await allDepositAddresses(admin, "tron", userId);
  if (!addresses.length) return { chain: "tron", addresses: 0 };
  const tip = await tronNowBlock();
  let credited = 0, detected = 0, belowMinimum = 0, unreachable = 0;
  for (const row of addresses) {
    const transfers = await tronIncomingUsdt(row.address, chain.contract);
    if (transfers === null) {
      unreachable++;
      continue;
    }
    for (const tx of assignTronLogIndexes(transfers)) {
      const state = await tronTxState(tx.txHash);
      const confirmations = tip !== null && state?.blockNumber != null
        ? Math.max(tip - state.blockNumber + 1, 0)
        : 0;
      const outcome = await recordAndMaybeCredit(admin, {
        userId: row.user_id,
        asset: "USDT",
        chain,
        address: row.address,
        txHash: tx.txHash,
        logIndex: tx.logIndex,
        from: tx.from,
        baseUnits: tx.baseUnits,
        confirmations,
        blockNumber: state?.blockNumber ?? null,
        blockHash: null,
        // Unreachable state check: treat as not-yet-canonical for
        // crediting (confirmations 0 already blocks credit), but do
        // not mark reorged on an RPC failure.
        canonical: state === null ? true : state.exists,
      });
      if (outcome === "credited") credited++;
      else if (outcome === "below_minimum") belowMinimum++;
      else if (outcome === "detected") detected++;
    }
  }
  const reorged = userId ? 0 : await recheckDetected(admin, chain);
  return {
    chain: "tron",
    addresses: addresses.length,
    tip,
    credited,
    detected,
    below_minimum: belowMinimum,
    unreachable,
    reorged,
  };
}

/**
 * Refresh pool observations: hot + cold + unswept deposit-address
 * balances (split for admin PoR), plus hot-wallet native gas in
 * MAJOR units. Paginated address loading (no 250 cap); EVM dedupe is
 * case-insensitive and a deposit address that IS hot/cold is counted
 * in that bucket only. A partial read never overwrites a good
 * observation.
 */
async function refreshPools(admin: Admin): Promise<Record<string, unknown>[]> {
  const results: Record<string, unknown>[] = [];
  for (const chain of USDT_CHAINS) {
    const { data: pool } = await admin
      .from("usdt_pools")
      .select("hot_wallet_address, cold_wallet_address")
      .eq("chain", chain.id)
      .maybeSingle();
    const addresses = await allDepositAddresses(admin, chain.id, null);
    const key = (a: string) => chain.family === "evm" ? a.toLowerCase() : a;
    const depositTargets = new Map<string, string>();
    for (const a of addresses) depositTargets.set(key(a.address), a.address);
    const hot: string | null = pool?.hot_wallet_address ?? null;
    const cold: string | null = pool?.cold_wallet_address ?? null;
    if (hot) depositTargets.delete(key(hot));
    if (cold) depositTargets.delete(key(cold));
    if (!hot && !cold && depositTargets.size === 0) {
      results.push({ chain: chain.id, observed_micro: null, note: "no addresses" });
      continue;
    }
    const balanceOf = (address: string) =>
      chain.family === "tron"
        ? tronUsdtBalanceMicro(address, chain.contract)
        : evmUsdtBalanceMicro(chain, address);
    let unswept = 0n;
    let complete = true;
    for (const address of depositTargets.values()) {
      const balance = await balanceOf(address);
      if (balance === null) { complete = false; break; }
      unswept += balance;
    }
    const hotBalance = complete && hot ? await balanceOf(hot) : null;
    const coldBalance = complete && cold ? await balanceOf(cold) : null;
    if (!complete || (hot && hotBalance === null) || (cold && coldBalance === null)) {
      results.push({ chain: chain.id, observed_micro: null, note: "rpc unreachable" });
      continue;
    }
    const total = unswept + (hotBalance ?? 0n) + (coldBalance ?? 0n);
    const gas = hot
      ? chain.family === "tron"
        ? await tronNativeBalance(hot)
        : await evmNativeBalance(chain, hot)
      : null;
    const { error: v2Error } = await admin.rpc("usdt_set_pool_observation_v2", {
      p_chain: chain.id,
      p_hot_wallet_address: hot,
      p_cold_wallet_address: cold,
      p_observed_balance_micro: total.toString(),
      p_hot_balance_micro: hot ? (hotBalance ?? 0n).toString() : null,
      p_unswept_balance_micro: unswept.toString(),
      p_cold_balance_micro: cold ? (coldBalance ?? 0n).toString() : null,
      p_gas_balance_native: gas,
      p_source: "usdt-watcher",
    });
    if (v2Error) {
      console.error("pool observation v2 failed", chain.id, v2Error);
      results.push({ chain: chain.id, observed_micro: null, note: "observation write failed" });
      continue;
    }
    results.push({
      chain: chain.id,
      observed_micro: total.toString(),
      hot_micro: hot ? (hotBalance ?? 0n).toString() : null,
      unswept_micro: unswept.toString(),
      cold_micro: cold ? (coldBalance ?? 0n).toString() : null,
      gas_native: gas,
      gas_asset: chain.gasAsset,
    });
  }
  // USDC pools (EVM only): same hot/unswept/cold/gas split against
  // the USDC contract per chain (BSC 18dp via the registry view).
  // Observed even while USDC flags are off so PoR stays honest; a
  // partial read never overwrites a good observation.
  for (const chainId of USDC_EVM_CHAIN_IDS) {
    const view = stableChainView("USDC", chainId);
    if (!view.ok) continue;
    const chain = view.chain;
    const { data: pool } = await admin
      .from("stable_asset_pools")
      .select("hot_wallet_address, cold_wallet_address")
      .eq("asset", "USDC")
      .eq("chain", chainId)
      .maybeSingle();
    const addresses = await allDepositAddresses(admin, chainId, null);
    const depositTargets = new Map<string, string>();
    for (const a of addresses) depositTargets.set(a.address.toLowerCase(), a.address);
    const hot: string | null = pool?.hot_wallet_address ?? null;
    const cold: string | null = pool?.cold_wallet_address ?? null;
    if (hot) depositTargets.delete(hot.toLowerCase());
    if (cold) depositTargets.delete(cold.toLowerCase());
    if (!hot && !cold && depositTargets.size === 0) {
      results.push({ asset: "USDC", chain: chainId, observed_micro: null, note: "no addresses" });
      continue;
    }
    const balanceOf = (address: string) =>
      evmUsdtBalanceMicro(chain, address, chain.contract, chain.decimals);
    let unswept = 0n;
    let complete = true;
    for (const address of depositTargets.values()) {
      const balance = await balanceOf(address);
      if (balance === null) { complete = false; break; }
      unswept += balance;
    }
    const hotBalance = complete && hot ? await balanceOf(hot) : null;
    const coldBalance = complete && cold ? await balanceOf(cold) : null;
    if (!complete || (hot && hotBalance === null) || (cold && coldBalance === null)) {
      results.push({ asset: "USDC", chain: chainId, observed_micro: null, note: "rpc unreachable" });
      continue;
    }
    const total = unswept + (hotBalance ?? 0n) + (coldBalance ?? 0n);
    const gas = hot ? await evmNativeBalance(chain, hot) : null;
    const { error } = await admin.rpc("stable_set_pool_observation_v2", {
      p_asset: "USDC",
      p_chain: chainId,
      p_hot_wallet_address: hot,
      p_cold_wallet_address: cold,
      p_observed_minor: total.toString(),
      p_hot_balance_minor: hot ? (hotBalance ?? 0n).toString() : null,
      p_unswept_balance_minor: unswept.toString(),
      p_cold_balance_minor: cold ? (coldBalance ?? 0n).toString() : null,
      p_gas_balance_native: gas,
      p_source: "usdt-watcher",
    });
    if (error) {
      console.error("usdc pool observation failed", chainId, error);
      results.push({ asset: "USDC", chain: chainId, observed_micro: null, note: "observation write failed" });
      continue;
    }
    results.push({
      asset: "USDC",
      chain: chainId,
      observed_micro: total.toString(),
      hot_micro: hot ? (hotBalance ?? 0n).toString() : null,
      unswept_micro: unswept.toString(),
      cold_micro: cold ? (coldBalance ?? 0n).toString() : null,
      gas_native: gas,
      gas_asset: chain.gasAsset,
    });
  }
  return results;
}

// Best-effort per-instance cooldown for user-triggered scans: the
// "check deposits" button must not become an RPC/TronGrid quota
// exhaustion lever. Cron scans are never throttled.
const lastUserScanAt = new Map<string, number>();
const USER_SCAN_COOLDOWN_MS = 30_000;

serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }
  const admin = adminClient();
  const cronSecret = Deno.env.get("CRON_SECRET") ?? "";
  const provided = req.headers.get("x-cron-secret") ?? "";
  const bearer = (req.headers.get("Authorization") ?? "").replace("Bearer ", "");
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  const isCron = (cronSecret.length > 0 && provided === cronSecret) ||
    (serviceKey.length > 0 && bearer === serviceKey);

  let userId: string | null = null;
  if (!isCron) {
    const { data, error } = await admin.auth.getUser(bearer);
    if (error || !data.user) return json({ error: "Unauthorized" }, 401);
    userId = data.user.id;
    const last = lastUserScanAt.get(userId) ?? 0;
    if (Date.now() - last < USER_SCAN_COOLDOWN_MS) {
      return json({
        ok: true,
        scope: "own",
        throttled: true,
        message: "Deposit check already ran moments ago; try again shortly.",
        scans: [],
      });
    }
    lastUserScanAt.set(userId, Date.now());
  }

  const scans: Record<string, unknown>[] = [];
  for (const chain of USDT_CHAINS) {
    try {
      scans.push(
        chain.family === "tron"
          ? await scanTron(admin, chain, userId)
          : await scanEvmChain(admin, chain, userId),
      );
    } catch (e) {
      scans.push({
        chain: chain.id,
        error: e instanceof Error ? e.message : "scan failed",
      });
    }
  }
  // USDC EVM loop: same deposit addresses, USDC contract per chain,
  // own scan cursor per chain. Flag OFF = not scanned, not credited
  // (funds sent early sit at the address; enabling later backfills
  // from the USDC cursor — set it via stable_set_watcher_cursor).
  const stableConfig = await loadStableConfig(admin);
  if (stableConfig.usdc_deposits_enabled) {
    for (const chainId of USDC_EVM_CHAIN_IDS) {
      const view = stableChainView("USDC", chainId);
      if (!view.ok) continue;
      try {
        scans.push(await scanEvmChain(admin, view.chain, userId, "USDC"));
      } catch (e) {
        scans.push({
          asset: "USDC",
          chain: chainId,
          error: e instanceof Error ? e.message : "scan failed",
        });
      }
    }
  } else {
    scans.push({
      asset: "USDC",
      skipped: "usdc_deposits_enabled=false",
    });
  }
  const pools = isCron ? await refreshPools(admin) : undefined;
  return json({ ok: true, scope: isCron ? "cron" : "own", scans, pools });
});
