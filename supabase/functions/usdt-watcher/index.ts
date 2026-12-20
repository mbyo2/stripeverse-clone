// usdt-watcher: scans assigned custodial USDT deposit addresses on
// public chain APIs and credits confirmed deposits exactly once via
// usdt_credit_deposit (idempotent journal). Also refreshes per-chain
// pool observations (hot wallet + unswept deposit-address balances)
// so withdrawal/convert pool gates read honest backing.
//
// Auth: cron only — x-cron-secret header matching CRON_SECRET, or the
// service-role bearer the pg_cron bridge sends (same pattern as
// btc-watcher). A signed-in user may trigger a scan of ONLY their own
// addresses (deposit page "check now").
//
// Confirmations: per-chain thresholds in usdt-core (ETH 12, Tron 19,
// BSC 15, Base/Arbitrum 20, Polygon 64), snapshotted onto each
// deposit row. Below-minimum deposits are recorded, never credited,
// never silently dropped.

import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import {
  baseUnitsToMicro,
  USDT_CHAINS,
  type UsdtChain,
} from "../_shared/usdt-core.ts";
import {
  adminClient,
  corsHeaders,
  evmBlockNumber,
  evmTransferLogs,
  evmUsdtBalanceMicro,
  json,
  tronIncomingUsdt,
  tronNowBlock,
  tronTxBlockNumber,
  tronUsdtBalanceMicro,
} from "../_shared/usdt-server.ts";

type Admin = ReturnType<typeof adminClient>;

const MAX_ADDRESSES_PER_CHAIN = 250; // page size, not a cap

/** Page through ALL active deposit addresses for a chain. The old
 *  single .limit(250) silently stopped scanning every user past the
 *  first 250 — their deposits would never credit. */
async function fetchDepositAddresses(
  admin: Admin,
  chainId: string,
  userId: string | null,
): Promise<Array<{ user_id: string; address: string }>> {
  const rows: Array<{ user_id: string; address: string }> = [];
  for (let from = 0; ; from += MAX_ADDRESSES_PER_CHAIN) {
    let query = admin
      .from("usdt_deposit_addresses")
      .select("user_id, address")
      .eq("chain", chainId)
      .eq("is_active", true)
      .order("created_at", { ascending: true })
      .range(from, from + MAX_ADDRESSES_PER_CHAIN - 1);
    if (userId) query = query.eq("user_id", userId);
    const { data } = await query;
    const batch = (data ?? []) as Array<{ user_id: string; address: string }>;
    rows.push(...batch);
    if (batch.length < MAX_ADDRESSES_PER_CHAIN) break;
  }
  return rows;
}
const EVM_LOG_WINDOW = 2000; // blocks per eth_getLogs call

async function recordAndMaybeCredit(
  admin: Admin,
  deposit: {
    userId: string;
    chain: UsdtChain;
    address: string;
    txHash: string;
    logIndex: number;
    from: string;
    baseUnits: bigint;
    confirmations: number;
    blockNumber: number | null;
  },
): Promise<"credited" | "detected" | "below_minimum" | "other"> {
  const amountMicro = baseUnitsToMicro(deposit.baseUnits, deposit.chain.decimals);
  const { data, error } = await admin.rpc("usdt_record_deposit", {
    p_user_id: deposit.userId,
    p_chain: deposit.chain.id,
    p_address: deposit.address,
    p_tx_hash: deposit.txHash,
    p_log_index: deposit.logIndex,
    p_from_address: deposit.from,
    p_amount_base_units: deposit.baseUnits.toString(),
    p_amount_micro: amountMicro.toString(),
    p_confirmations: deposit.confirmations,
    p_required_confirmations: deposit.chain.requiredConfirmations,
    p_block_number: deposit.blockNumber,
  });
  if (error || !data?.id) {
    console.error("usdt_record_deposit failed", deposit.chain.id, error);
    return "other";
  }
  if (data.status === "credited") return "credited";
  if (deposit.confirmations < deposit.chain.requiredConfirmations) {
    return "detected";
  }
  const { data: credit, error: creditError } = await admin.rpc(
    "usdt_credit_deposit",
    { p_deposit_id: data.id },
  );
  if (creditError) {
    console.error("usdt_credit_deposit failed", data.id, creditError);
    return "other";
  }
  return credit?.status === "credited"
    ? "credited"
    : credit?.status === "below_minimum"
    ? "below_minimum"
    : "detected";
}

async function scanEvmChain(
  admin: Admin,
  chain: UsdtChain,
  userId: string | null,
): Promise<Record<string, unknown>> {
  const addresses = await fetchDepositAddresses(admin, chain.id, userId);
  if (!addresses.length) return { chain: chain.id, addresses: 0 };

  const tip = await evmBlockNumber(chain);
  const { data: state } = await admin
    .from("usdt_watcher_state")
    .select("last_scanned_block")
    .eq("chain", chain.id)
    .maybeSingle();
  // First run (or user-triggered): look back a bounded window. The
  // unique (chain, tx, log) constraint makes rescans harmless.
  const startBlock = userId
    ? Math.max(tip - EVM_LOG_WINDOW * 5, 0)
    : Math.max(
      Number(state?.last_scanned_block ?? tip - EVM_LOG_WINDOW * 5),
      tip - EVM_LOG_WINDOW * 25,
      0,
    );
  const byAddress = new Map<string, string>(
    addresses.map((a: { user_id: string; address: string }) => [
      a.address.toLowerCase(),
      a.user_id,
    ]),
  );
  let credited = 0, detected = 0, belowMinimum = 0;
  for (let from = startBlock; from <= tip; from += EVM_LOG_WINDOW) {
    const to = Math.min(from + EVM_LOG_WINDOW - 1, tip);
    const logs = await evmTransferLogs(
      chain,
      [...byAddress.keys()],
      from,
      to,
    );
    for (const log of logs) {
      const owner = byAddress.get(log.to.toLowerCase());
      if (!owner) continue;
      const outcome = await recordAndMaybeCredit(admin, {
        userId: owner,
        chain,
        address: log.to,
        txHash: log.txHash,
        logIndex: log.logIndex,
        from: log.from,
        baseUnits: log.baseUnits,
        confirmations: Math.max(tip - log.blockNumber + 1, 0),
        blockNumber: log.blockNumber,
      });
      if (outcome === "credited") credited++;
      else if (outcome === "below_minimum") belowMinimum++;
      else if (outcome === "detected") detected++;
    }
  }
  if (!userId) {
    await admin.from("usdt_watcher_state").upsert({
      chain: chain.id,
      // Rewind by the confirmation depth so pending deposits keep
      // being re-observed until they credit.
      last_scanned_block: Math.max(tip - chain.requiredConfirmations - 5, 0),
      updated_at: new Date().toISOString(),
    });
  }
  return {
    chain: chain.id,
    addresses: addresses.length,
    tip,
    credited,
    detected,
    below_minimum: belowMinimum,
  };
}

async function scanTron(
  admin: Admin,
  chain: UsdtChain,
  userId: string | null,
): Promise<Record<string, unknown>> {
  const addresses = await fetchDepositAddresses(admin, "tron", userId);
  if (!addresses.length) return { chain: "tron", addresses: 0 };
  const tip = await tronNowBlock();
  let credited = 0, detected = 0, belowMinimum = 0, unreachable = 0;
  for (const row of addresses) {
    const transfers = await tronIncomingUsdt(row.address, chain.contract);
    if (transfers === null) {
      unreachable++;
      continue;
    }
    for (const tx of transfers) {
      const blockNumber = await tronTxBlockNumber(tx.txHash);
      const confirmations = tip !== null && blockNumber !== null
        ? Math.max(tip - blockNumber + 1, 0)
        : 0;
      const outcome = await recordAndMaybeCredit(admin, {
        userId: row.user_id,
        chain,
        address: row.address,
        txHash: tx.txHash,
        logIndex: 0,
        from: tx.from,
        baseUnits: tx.baseUnits,
        confirmations,
        blockNumber,
      });
      if (outcome === "credited") credited++;
      else if (outcome === "below_minimum") belowMinimum++;
      else if (outcome === "detected") detected++;
    }
  }
  return {
    chain: "tron",
    addresses: addresses.length,
    tip,
    credited,
    detected,
    below_minimum: belowMinimum,
    unreachable,
  };
}

/** Refresh pool observations: hot wallet + unswept deposit balances. */
async function refreshPools(admin: Admin): Promise<Record<string, unknown>[]> {
  const results: Record<string, unknown>[] = [];
  for (const chain of USDT_CHAINS) {
    const { data: pool } = await admin
      .from("usdt_pools")
      .select("hot_wallet_address")
      .eq("chain", chain.id)
      .maybeSingle();
    const addresses = await fetchDepositAddresses(admin, chain.id, null);
    const targets = new Set<string>(addresses.map((a) => a.address));
    if (pool?.hot_wallet_address) targets.add(pool.hot_wallet_address);
    if (targets.size === 0) {
      results.push({ chain: chain.id, observed_micro: null, note: "no addresses" });
      continue;
    }
    let total = 0n;
    let complete = true;
    for (const address of targets) {
      const balance = chain.family === "tron"
        ? await tronUsdtBalanceMicro(address, chain.contract)
        : await evmUsdtBalanceMicro(chain, address);
      if (balance === null) {
        complete = false;
        break;
      }
      total += balance;
    }
    if (!complete) {
      // Never overwrite a good observation with a partial sum.
      results.push({ chain: chain.id, observed_micro: null, note: "rpc unreachable" });
      continue;
    }
    await admin.rpc("usdt_set_pool_observation", {
      p_chain: chain.id,
      p_hot_wallet_address: pool?.hot_wallet_address ?? null,
      p_observed_balance_micro: total.toString(),
      p_source: "usdt-watcher",
    });
    results.push({ chain: chain.id, observed_micro: total.toString() });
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
  const pools = isCron ? await refreshPools(admin) : undefined;
  return json({ ok: true, scope: isCron ? "cron" : "own", scans, pools });
});
