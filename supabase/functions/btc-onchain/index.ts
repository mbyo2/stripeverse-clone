// btc-onchain: custodial on-chain Bitcoin — deposits, detection, sends.
//
// Actions (POST JSON { action, ... }):
//   receive         (user JWT)  → the caller's unique BIP84 deposit address
//   check_deposits  (service role only) → scan assigned addresses on an
//                   esplora API, record deposits, credit at the tiered
//                   confirmation count (audit M2: 2 confs below
//                   BTC_DEPOSIT_MEDIUM_SATS, 3 at/above it; deposits at
//                   or above BTC_DEPOSIT_LARGE_SATS must additionally
//                   agree on a second, independent explorer)
//   send            (user JWT)  → withdraw to an external mainnet address;
//                   reserved → built → signed → broadcast → finalized,
//                   with automatic refund ONLY for failures BEFORE
//                   broadcast; a broadcast that is not positively
//                   confirmed leaves the row 'reserved' for manual
//                   reconciliation (never auto-refunded —
//                   see classifyBroadcastOutcome in btc-core)
//   estimate_send   (user JWT)  → read-only P3 fee estimate for the
//                   send form (+ the P4 batch policy for its copy)
//   queue_send      (user JWT)  → P4: queue a withdrawal into the
//                   low-fee batch, reserving amount + the solo fee
//                   estimate (btc_queue_batched_withdrawal)
//   cancel_batch_send (user JWT) → P4: cancel a still-queued batch
//                   withdrawal; the reservation is refunded in full
//   consolidate     (service role only) → P2b UTXO consolidation duty
//   run_batch       (service role only) → P4 batcher: form + broadcast
//                   one batch when the fee window is open or the
//                   oldest queued withdrawal hits the max wait
//   reconcile_pools (service role only) → liquidity research step 0:
//                   record the daily ledger-buckets vs pool-reality
//                   reconciliation (btc_reconciliation_runs) — a
//                   report, never a fix-up
//
// Withdrawal safety (liquidity research steps 0–1): send/queue_send
// evaluate the btc-core checkWithdrawalGuard BEFORE reserving —
// minimums (regular users; operators exempt), per-tx cap, per-user
// and platform-wide daily caps, and the pool cap (never more than
// the confirmed UTXO total). Ahead of the guard, both paths first
// validate the user's OWN balance (ordering fix, 2026-11-08): a
// user who cannot cover the amount gets the insufficient-balance
// refusal, never the platform-pool one. Policy values live on platform_settings
// (migration 20261250) with env fallback. The UTXO set itself is
// persisted in Postgres (btc_pool_utxos) and only rescanned when
// stale; fee rates are cached and Esplora reads fail over between
// the two public explorers with backoff.
//
// Concurrency (audit M1): the reservation is the serialization
// point. After reserving, send() re-validates against state that
// includes every reservation made so far — coin selection excludes
// outpoints already spent by another in-flight withdrawal's known
// transaction, the daily-cap is re-checked immediately before
// broadcast, and the built inputs are re-confirmed unspent — with
// every refusal still pre-broadcast, hence refundable.
//
// Secrets (capability-gated — see bitcoinCapabilities in btc-core):
//   BTC_XPUB           account zpub — ALONE enables receive +
//                      check_deposits (watch-only; funds land in the
//                      wallet the zpub came from)
//   BTC_SEED_MNEMONIC  master seed — additionally enables send, and
//                      only when it matches BTC_XPUB (the interlock)
// Optional config:
//   ESPLORA_API_URL    default https://mempool.space/api
//   ESPLORA_SECONDARY_API_URL  default https://blockstream.info/api —
//                      the independent explorer for the M2 cross-check
//                      AND the Esplora failover peer
//   Withdrawal minimums/caps: platform_settings columns (migration
//   20261250) — BTC_MIN_WITHDRAWAL_SATS (32000), BTC_MAX_TX_SATS
//   (2000000), BTC_MAX_DAILY_SATS (5000000) env vars are the fallback
//   BTC_DEPOSIT_MEDIUM_SATS (500000), BTC_DEPOSIT_LARGE_SATS (2000000)

import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { getServiceRoleClient, getSupabaseClient } from "../_shared/supabase-client.ts";
import { publicErrorMessage, throwRpcError } from "../_shared/public-error.ts";
import {
  ACCOUNT_FROZEN_MESSAGE,
  isAccountFrozen,
} from "../_shared/account-freeze.ts";
import {
  allocateBatchFeeShares,
  AWAITING_REBALANCE_MESSAGE,
  buildBatchWithdrawalTx,
  buildConsolidationTx,
  buildWithdrawalTx,
  checkWithdrawalGuard,
  classifyBroadcastOutcome,
  computePoolReconciliation,
  createFeeRateCache,
  crossCheckDeposit,
  custodyStatus,
  depositNeedsCrossCheck,
  deriveAddress,
  deriveScript,
  esploraBackoffMs,
  esploraShouldFailover,
  estimateVsize,
  FEE_RATE_CACHE_TTL_MS,
  feeRateFromBlockstreamEstimates,
  feeRateFromMempoolRecommended,
  filterUncommittedUtxos,
  isStaleReservedWithdrawal,
  nextDepositScanCursor,
  planConsolidation,
  planRebalanceAmount,
  planUtxoScan,
  poolShortfallReason,
  poolTotalSats,
  proactiveRebalanceNeed,
  rebalanceExpired,
  REBALANCE_FAILED_MESSAGE,
  REBALANCE_TIMEOUT_MESSAGE,
  receiveStatus,
  requiredConfirmationsFor,
  selectCoins,
  selectCoinsMulti,
  shouldFormBatch,
  spentOutpointsFromTx,
  utxoSetStale,
  validateMainnetAddress,
  type BroadcastClassification,
  type ConsolidationPlan,
  type DepositCrossCheck,
  type DepositTxView,
  type Outpoint,
  type RebalanceDirection,
  type Utxo,
} from "../_shared/btc-core.ts";
import { dispatchPaymentLinkPaid } from "../_shared/developer-webhooks.ts";
import {
  lightningProviderConfigured,
  providerBitcoinSend,
  providerGetBalance,
  providerGetBitcoinAddress,
} from "../_shared/lightning-provider.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

const ESPLORA = (Deno.env.get("ESPLORA_API_URL") || "https://mempool.space/api").replace(/\/$/, "");
// Deposit crediting tiers (audit M2 / P2-16): deposits used to credit
// at 1 confirmation trusting this one explorer. Now the count is
// tiered by amount — 2 confirmations below BTC_DEPOSIT_MEDIUM_SATS
// (default 500_000), 3 at or above it — and deposits at or above
// BTC_DEPOSIT_LARGE_SATS (default 2_000_000) must ALSO agree on a
// second, independent explorer (default blockstream.info) before they
// may credit. The tier/cross-check decisions are the pure policy in
// btc-core (requiredConfirmationsFor / crossCheckDeposit); the
// thresholds are read per scan in checkDeposits.
const ESPLORA_SECONDARY = (Deno.env.get("ESPLORA_SECONDARY_API_URL") || "https://blockstream.info/api").replace(/\/$/, "");
const MAX_SCAN_ADDRESSES = 2000;

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

// Designed refusals, in the { error } shape the frontend surfaces
// verbatim. Capabilities gate SEPARATELY (bitcoinCapabilities in
// btc-core): deposits refuse only when no parseable xpub is configured
// — receiving is watch-only and needs nothing more — while withdrawals
// refuse until the full seed⇄xpub interlock holds. The specific failed
// check is operator detail and goes to the logs only.
const DEPOSITS_NOT_CONFIGURED =
  "Bitcoin deposits are not available yet — Bitcoin custody is not configured on this deployment.";
const WITHDRAWALS_NOT_CONFIGURED =
  "Bitcoin withdrawals are not available yet — Bitcoin custody is not configured on this deployment.";

function custody() {
  return custodyStatus(
    Deno.env.get("BTC_SEED_MNEMONIC"),
    Deno.env.get("BTC_XPUB"),
  );
}

// PostgREST/RPC failures are plain objects with a message, not Error
// instances — an `instanceof Error` test alone collapses them into a
// contentless fallback and the user learns nothing. Extract the real
// message from any thrown value that carries one.
function thrownMessage(e: unknown, fallback: string): string {
  if (e instanceof Error && e.message.trim()) return e.message;
  const m = (e as { message?: unknown } | null | undefined)?.message;
  if (typeof m === "string" && m.trim()) return m;
  return fallback;
}

function envInt(name: string, fallback: number): number {
  const raw = Deno.env.get(name);
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n <= 0) {
    throw new Error(`Invalid ${name} configuration`);
  }
  return n;
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function esploraOnce(base: string, path: string, init?: RequestInit): Promise<Response> {
  return fetch(`${base}${path}`, {
    ...init,
    signal: AbortSignal.timeout(20_000),
  });
}

/**
 * Esplora transport with failover + backoff (liquidity research
 * step 1). Reads alternate between the primary explorer and the
 * independent secondary (mempool.space ⇄ blockstream.info by
 * default) with exponential backoff whenever an answer is a
 * throttle (429), a server error, or a network failure — the
 * decision is the pure esploraShouldFailover policy in btc-core.
 * The LAST response is returned even when it is an error status, so
 * callers keep their own `!res.ok` handling and crafted refusals.
 *
 * Writes — the /tx broadcast POST — deliberately stay single-shot
 * on the primary: classifyBroadcastOutcome is built on ONE POST
 * observation plus independent lookups (which DO fail over), and a
 * blind retry could misread a landed broadcast as a failure.
 */
async function esplora(path: string, init?: RequestInit): Promise<Response> {
  const method = (init?.method ?? "GET").toUpperCase();
  if (method !== "GET") {
    return esploraOnce(ESPLORA, path, init);
  }
  const bases = [ESPLORA, ESPLORA_SECONDARY];
  let lastResponse: Response | null = null;
  let lastError: unknown = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    if (attempt > 0) await sleep(esploraBackoffMs(attempt));
    try {
      const res = await esploraOnce(bases[attempt % 2], path, init);
      if (!esploraShouldFailover(res.status)) return res;
      lastResponse = res;
      lastError = null;
    } catch (e) {
      lastError = e;
      lastResponse = null;
    }
  }
  if (lastResponse) return lastResponse;
  throw lastError instanceof Error ? lastError : new Error("esplora unreachable");
}

// ── Fee rate (cached, two sources — liquidity research step 1) ──────────
//
// One rate per FEE_RATE_CACHE_TTL_MS window, shared by every caller
// (estimate, queue, send, batch, consolidation) instead of a network
// fetch per request. Source order: mempool.space's
// /v1/fees/recommended (the halfHourFee this path has always used),
// then Blockstream's /fee-estimates at the equivalent target. Null
// when neither source answers — each caller keeps its own existing
// failure behaviour (502 crafted refusal / batch skip).
const feeRateCache = createFeeRateCache(FEE_RATE_CACHE_TTL_MS);

async function fetchFeeRateSatVb(): Promise<number | null> {
  const cached = feeRateCache.get(Date.now());
  if (cached !== null) return cached;
  try {
    const res = await esplora("/v1/fees/recommended");
    if (res.ok) {
      const rate = feeRateFromMempoolRecommended(await res.json());
      if (rate !== null) {
        feeRateCache.set(rate, Date.now());
        return rate;
      }
    }
  } catch { /* fall through to the second source */ }
  try {
    const res = await fetch(`${ESPLORA_SECONDARY}/fee-estimates`, {
      signal: AbortSignal.timeout(20_000),
    });
    if (res.ok) {
      const rate = feeRateFromBlockstreamEstimates(await res.json());
      if (rate !== null) {
        feeRateCache.set(rate, Date.now());
        return rate;
      }
    }
  } catch { /* no source answered */ }
  return null;
}

/**
 * The P4 batch policy from platform_settings (single-row table):
 * kill switch, the broadcast fee cap and the hard max wait. Defaults
 * match migration 20261225 (enabled, 5 sat/vB cap, 6h) so a missing
 * row or column degrades to the designed behaviour, never to a
 * surprise.
 */
async function batchPolicy(supabase: any): Promise<{
  enabled: boolean;
  capSatVb: number;
  maxWaitHours: number;
}> {
  const { data: settings } = await supabase
    .from("platform_settings")
    .select("btc_batch_enabled, btc_fee_window_batch_max_sat_vb, btc_batch_max_wait_hours")
    .limit(1)
    .maybeSingle();
  return {
    enabled: settings?.btc_batch_enabled !== false,
    capSatVb: Number(settings?.btc_fee_window_batch_max_sat_vb ?? 5),
    maxWaitHours: Number(settings?.btc_batch_max_wait_hours ?? 6),
  };
}

serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  try {
    const supabase = getSupabaseClient(req);
    // All DB work below runs through the dedicated service-role client:
    // the btc_* RPCs are service_role-only and the btc_* tables are
    // service-write-only under RLS, while the request client forwards
    // the caller's JWT (PostgREST would run as `authenticated` and be
    // denied). Identity is verified from the JWT via `supabase`; money
    // and rows move via `admin`. (Pattern: atomic-transfer.)
    const admin = getServiceRoleClient();
    const body = await req.json().catch(() => ({}));
    const action = body?.action as string | undefined;

    // ── check_deposits: scheduler-only ─────────────────────────────────────
    if (action === "check_deposits") {
      const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
      const token = (req.headers.get("Authorization") || "").replace("Bearer ", "");
      if (!serviceKey || !timingSafeEqual(token, serviceKey)) {
        return json(401, { error: "Service role required" });
      }
      // Deposit detection needs only the zpub: crediting a deposit
      // moves no platform funds — it records BTC that already arrived
      // in the wallet the zpub watches. Without a parseable xpub there
      // are no legitimate addresses to scan, so skip quietly
      // (scheduler context — a 200 with the reason, not an error).
      const r = receiveStatus(Deno.env.get("BTC_XPUB"));
      if (!r.configured) {
        console.error("btc-onchain check_deposits skipped: receiving not configured (" + r.reason + ")");
        return json(200, { skipped: true, reason: "receive_not_configured" });
      }
      return await checkDeposits(admin);
    }

    // ── consolidate: scheduler-only (protection P2b) ─────────────────────
    if (action === "consolidate") {
      const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
      const token = (req.headers.get("Authorization") || "").replace("Bearer ", "");
      if (!serviceKey || !timingSafeEqual(token, serviceKey)) {
        return json(401, { error: "Service role required" });
      }
      return await consolidate(admin);
    }

    // ── run_batch: scheduler-only (P4 withdrawal batching) ──────────────
    if (action === "run_batch") {
      const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
      const token = (req.headers.get("Authorization") || "").replace("Bearer ", "");
      if (!serviceKey || !timingSafeEqual(token, serviceKey)) {
        return json(401, { error: "Service role required" });
      }
      return await runBatch(admin);
    }

    // ── reconcile_pools: scheduler-only (liquidity research step 0) ────
    if (action === "reconcile_pools") {
      const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
      const token = (req.headers.get("Authorization") || "").replace("Bearer ", "");
      if (!serviceKey || !timingSafeEqual(token, serviceKey)) {
        return json(401, { error: "Service role required" });
      }
      return await reconcilePools(admin);
    }

    // ── process_rebalance: scheduler-only (migration 20261251) ─────────
    if (action === "process_rebalance") {
      const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
      const token = (req.headers.get("Authorization") || "").replace("Bearer ", "");
      if (!serviceKey || !timingSafeEqual(token, serviceKey)) {
        return json(401, { error: "Service role required" });
      }
      return await processRebalance(admin);
    }

    // ── Everything else needs a real user ──────────────────────────────────
    const token = (req.headers.get("Authorization") || "").replace("Bearer ", "");
    const { data: { user }, error: authError } = await supabase.auth.getUser(token);
    if (authError || !user) {
      return json(401, { error: "Unauthorized" });
    }

    if (action === "receive") return await receive(admin, user.id);
    if (action === "estimate_send") return await estimateSend(admin, user.id, body);
    if (action === "send") return await send(admin, user.id, body);
    if (action === "queue_send") return await queueSend(admin, user.id, body);
    if (action === "cancel_batch_send") return await cancelBatchSend(admin, user.id, body);

    return json(400, { error: `Unknown action: ${action}` });
  } catch (e) {
    console.error("btc-onchain error:", e);
    // Explorer outage with no persisted UTXO set to fall back to:
    // a crafted 503, never the raw upstream error (no Esplora
    // status, address or internals in the response).
    if (e instanceof Error && e.message === "UTXO_SCAN_UNAVAILABLE") {
      return json(503, { error: UTXO_SCAN_UNAVAILABLE_MESSAGE });
    }
    return json(500, { error: publicErrorMessage(e, "Bitcoin operation failed") });
  }
});

// ── receive ────────────────────────────────────────────────────────────────

async function receive(supabase: any, userId: string) {
  // Receive gate FIRST — before any assignment lookup or allocation.
  // A parseable account zpub ALONE enables deposits: receiving is
  // watch-only (the address derives from the public key, funds land in
  // the wallet the zpub came from, and no spending is possible from a
  // zpub), so the seed is neither required nor wanted on this path.
  // Only a missing/unparseable xpub refuses, with the designed
  // message. An address is never issued from an unparseable key, and a
  // previously assigned one is not handed back either — it came from
  // the same key that just failed to parse.
  const r = receiveStatus(Deno.env.get("BTC_XPUB"));
  if (!r.configured) {
    console.error("btc-onchain receive: receiving not configured (" + r.reason + ")");
    return json(503, { error: DEPOSITS_NOT_CONFIGURED });
  }
  const account = r.accountPub;

  const { data: existing } = await supabase
    .from("btc_address_assignments")
    .select("*")
    .eq("user_id", userId)
    .maybeSingle();
  if (existing) {
    return json(200, { address: existing.address, record: existing });
  }

  // Allocate (index, address) atomically-ish: the sequence guarantees a
  // fresh index; the unique constraints + retry loop make double-assignment
  // impossible even under concurrent requests.
  for (let attempt = 0; attempt < 8; attempt++) {
    const { data: idx, error: seqErr } = await supabase.rpc("btc_next_derivation_index");
    if (seqErr) throw seqErr;
    const index = Number(idx);
    const address = deriveAddress(account, 0, index);

    const { data: row, error: insErr } = await supabase
      .from("btc_address_assignments")
      .insert({ user_id: userId, derivation_index: index, address })
      .select()
      .single();

    if (!insErr && row) {
      return json(200, { address: row.address, record: row });
    }
    if (insErr?.code === "23505") {
      // Either this user was assigned concurrently (return that row) or the
      // index/address collided with another user's (retry with next index).
      const { data: mine } = await supabase
        .from("btc_address_assignments")
        .select("*")
        .eq("user_id", userId)
        .maybeSingle();
      if (mine) return json(200, { address: mine.address, record: mine });
      continue;
    }
    throw insErr;
  }
  return json(500, { error: "Could not allocate a deposit address" });
}

// ── check_deposits ─────────────────────────────────────────────────────────

async function checkDeposits(supabase: any) {
  // Rotating scan (audit D3): the old query always read the FIRST
  // MAX_SCAN_ADDRESSES assignments, so user #2,001's deposit address
  // was never scanned and their deposits never credited. Each run
  // now scans a budget-sized window starting after a persisted
  // cursor (derivation_index order), wrapping to the beginning at
  // the end — every assigned address is scanned once per
  // ceil(total / budget) runs, at any user count. While the total
  // fits the budget this is exactly the old full scan.
  const budget = MAX_SCAN_ADDRESSES;
  let cursor = -1;
  const { data: settings } = await supabase
    .from("platform_settings")
    .select("btc_deposit_scan_cursor")
    .limit(1)
    .maybeSingle();
  if (settings?.btc_deposit_scan_cursor !== null &&
      settings?.btc_deposit_scan_cursor !== undefined) {
    const parsed = Number(settings.btc_deposit_scan_cursor);
    if (Number.isFinite(parsed)) cursor = Math.trunc(parsed);
  }
  const { data: forward, error } = await supabase
    .from("btc_address_assignments")
    .select("user_id, address, derivation_index")
    .gt("derivation_index", cursor)
    .order("derivation_index", { ascending: true })
    .limit(budget);
  if (error) throw error;
  let wrap: any[] = [];
  if ((forward?.length ?? 0) < budget && cursor >= 0) {
    const { data: wrapRows, error: wrapErr } = await supabase
      .from("btc_address_assignments")
      .select("user_id, address, derivation_index")
      .lte("derivation_index", cursor)
      .order("derivation_index", { ascending: true })
      .limit(budget - (forward?.length ?? 0));
    if (wrapErr) throw wrapErr;
    wrap = wrapRows ?? [];
  }
  const assignments = [...(forward ?? []), ...wrap];

  const mediumSats = envInt("BTC_DEPOSIT_MEDIUM_SATS", 500_000);
  const largeSats = envInt("BTC_DEPOSIT_LARGE_SATS", 2_000_000);

  const tipRes = await esplora("/blocks/tip/height");
  if (!tipRes.ok) throw new Error(`Esplora tip height failed: ${tipRes.status}`);
  const tipHeight = Number.parseInt(await tipRes.text(), 10);

  let seen = 0;
  let credited = 0;
  const errors: Array<{ address: string; error: string }> = [];

  for (const assignment of assignments ?? []) {
    try {
      const txs = await fetchAddressTxs(assignment.address);
      for (const tx of txs) {
        const vouts = tx.vout ?? [];
        for (let voutIndex = 0; voutIndex < vouts.length; voutIndex++) {
          const vout = vouts[voutIndex];
          if (vout.scriptpubkey_address !== assignment.address) continue;
          if (!vout.value || vout.value <= 0) continue;

          const confirmations = tx.status?.confirmed && tx.status.block_height
            ? tipHeight - tx.status.block_height + 1
            : 0;

          // M2: the required count is per-deposit, tiered by amount.
          const requiredConfs = requiredConfirmationsFor(vout.value, mediumSats, largeSats);

          // M2: a large deposit that is otherwise creditable must
          // first agree on the second, independent explorer. A held
          // deposit is NOT recorded this round (no RPC call) — the
          // next scan retries it; fail-closed.
          if (
            depositNeedsCrossCheck(vout.value, largeSats) &&
            confirmations >= requiredConfs
          ) {
            const verdict = await crossCheckLargeDeposit(tx, voutIndex, assignment.address, vout.value);
            if (!verdict.ok) {
              errors.push({
                address: assignment.address,
                error: `cross-check pending for large deposit ${tx.txid}: ${verdict.reason}`,
              });
              continue;
            }
          }

          const { data: result, error: rpcErr } = await supabase.rpc("btc_record_deposit", {
            p_user_id: assignment.user_id,
            p_address: assignment.address,
            p_txid: tx.txid,
            p_vout: voutIndex,
            p_amount_sats: vout.value,
            p_confirmations: confirmations,
            p_required_confs: requiredConfs,
          });
          if (rpcErr) throw rpcErr;
          seen++;
          if (result === "credited") {
            credited++;
            // Self-custody sell-to-ZMW (migration 20261235): if this
            // user has an awaiting on-chain sell intent, convert the
            // just-credited deposit via btc_settle_selfcustody_sell.
            // Isolated: a conversion failure never breaks the scan —
            // the BTC stays a normal custodial credit and the sell
            // function's `check` action retries the conversion.
            await trySettleSellIntents(supabase, assignment.user_id, tx.txid, voutIndex);
            // Incremental pool-UTXO insert (research step 1): the
            // spend path sees this UTXO without a rescan.
            await notePoolUtxo(supabase, {
              txid: tx.txid,
              vout: voutIndex,
              value: vout.value,
              chain: 0,
              index: Number(assignment.derivation_index),
              address: assignment.address,
            });
          }
        }
      }
    } catch (e) {
      errors.push({
        address: assignment.address,
        error: publicErrorMessage(e, "Deposit check failed for this address"),
      });
    }
  }

  // ── Payment-link attempts (additive; isolated so a failure here
  //    can never break the proven user-deposit scan above) ──
  let linkAttempts = { checked: 0, credited: 0, settled: 0 };
  try {
    linkAttempts = await scanLinkAttempts(supabase, tipHeight, mediumSats, largeSats);
  } catch (e) {
    console.error("check_deposits: link-attempt scan failed (user scan unaffected):", e);
    errors.push({
      address: "(payment-link attempts)",
      error: publicErrorMessage(e, "Payment-link attempt check failed"),
    });
  }

  // Persist the rotation cursor (best-effort: a failed write only
  // means the next run rescans this window — deposits credit
  // exactly once regardless, via btc_record_deposit).
  const nextCursor = nextDepositScanCursor({
    budget,
    scannedForward: (forward ?? []).map((a: any) => Number(a.derivation_index)),
    scannedWrap: wrap.map((a: any) => Number(a.derivation_index)),
  });
  const { error: cursorErr } = await supabase
    .from("platform_settings")
    .update({ btc_deposit_scan_cursor: nextCursor })
    .eq("id", true);
  if (cursorErr) {
    console.error("check_deposits: scan cursor persist failed", cursorErr);
  }

  return json(200, {
    checked_addresses: assignments.length,
    deposits_seen: seen,
    credited,
    errors,
    link_attempts: linkAttempts,
    scan_cursor: nextCursor,
    scan_budget: budget,
  });
}

// ── reconcile_pools (liquidity research step 0; migration 20261250) ─────
//
// The daily ledger-vs-pool reconciliation: ledger buckets from
// btc_ledger_buckets() (user liabilities + operator fee income),
// pool reality from the persisted UTXO set and the Lightning
// provider's account balance. The verdict is RECORDED in
// btc_reconciliation_runs — a report for the operator, never a
// silent fix-up: nothing here moves money or edits a balance.
// 'under_backed' (pools < ledger) is logged as CRITICAL: it means
// the ledger promises sats the pools do not hold.

async function reconcilePools(supabase: any) {
  const { data: bucketRows, error: bucketErr } = await supabase.rpc("btc_ledger_buckets");
  if (bucketErr) throw bucketErr;
  const buckets = Array.isArray(bucketRows) ? bucketRows[0] : bucketRows;
  const userLiabilities = Number(buckets?.user_liabilities_sats ?? 0);
  const feeIncome = Number(buckets?.fee_income_sats ?? 0);

  const notes: string[] = [];
  let poolOnchain: number | null = null;
  const r = receiveStatus(Deno.env.get("BTC_XPUB"));
  if (r.configured) {
    try {
      poolOnchain = poolTotalSats(await gatherUtxos(supabase, r.accountPub));
    } catch (e) {
      notes.push(`on-chain pool read failed: ${thrownMessage(e, "unknown")}`);
    }
  } else {
    notes.push("on-chain pool not readable: receiving not configured");
  }

  let poolLightning: number | null = null;
  if (lightningProviderConfigured()) {
    try {
      poolLightning = await providerGetBalance();
    } catch (e) {
      notes.push(`lightning pool read failed: ${thrownMessage(e, "unknown")}`);
    }
  } else {
    notes.push("lightning pool not readable: provider not configured");
  }

  // In-flight bridge amounts (migration 20261251): sats an executing
  // bridge has taken out of the source pool's readable set but not
  // yet landed in the destination's still back the ledger — count
  // them, or every bridge reads as missing backing until it confirms.
  const { data: inFlightRows } = await supabase
    .from("btc_rebalance_requests")
    .select("amount_sats")
    .in("status", ["bridging", "confirming"]);
  const inFlightSats = (inFlightRows ?? []).reduce(
    (sum: number, r: any) => sum + Number(r.amount_sats),
    0,
  );
  const { data: feeRows } = await supabase
    .from("btc_rebalance_requests")
    .select("fee_sats")
    .eq("status", "completed")
    .not("fee_sats", "is", null);
  const bridgeFeesTotal = (feeRows ?? []).reduce(
    (sum: number, r: any) => sum + Number(r.fee_sats),
    0,
  );

  const rec = computePoolReconciliation({
    userLiabilitiesSats: userLiabilities,
    feeIncomeSats: feeIncome,
    poolOnchainSats: poolOnchain,
    poolLightningSats: poolLightning,
    inTransitSats: inFlightSats,
  });

  const { data: row, error: insErr } = await supabase
    .from("btc_reconciliation_runs")
    .insert({
      user_liabilities_sats: userLiabilities,
      fee_income_sats: feeIncome,
      pool_onchain_sats: poolOnchain,
      pool_lightning_sats: poolLightning,
      float_sats: rec.floatSats,
      status: rec.status,
      detail: {
        notes,
        in_flight_rebalance_sats: inFlightSats,
        bridge_fees_sats_total: bridgeFeesTotal,
      },
    })
    .select("id, created_at")
    .single();
  if (insErr) throw insErr;

  if (rec.status === "under_backed") {
    console.error(
      "CRITICAL: BTC pools under-back the merchant ledger — see btc_reconciliation_runs",
      row.id,
      rec,
    );
  }

  return json(200, {
    reconciliation_id: row.id,
    created_at: row.created_at,
    user_liabilities_sats: userLiabilities,
    fee_income_sats: feeIncome,
    pool_onchain_sats: poolOnchain,
    pool_lightning_sats: poolLightning,
    float_sats: rec.floatSats,
    status: rec.status,
  });
}

/**
 * Self-custody sell-to-ZMW conversion attempt for one just-credited
 * deposit: try the user's awaiting on-chain sell intents oldest-first
 * (a deposit settles at most one intent — the settle RPC enforces it
 * and stops mattering once this deposit is bound). Never throws.
 */
async function trySettleSellIntents(supabase: any, userId: string, txid: string, vout: number): Promise<void> {
  try {
    const { data: intents } = await supabase
      .from("btc_selfcustody_sell_intents")
      .select("id")
      .eq("user_id", userId)
      .eq("rail", "onchain")
      .eq("status", "awaiting")
      .order("created_at", { ascending: true })
      .limit(5);
    for (const intent of intents ?? []) {
      const { data, error } = await supabase.rpc("btc_settle_selfcustody_sell", {
        p_intent_id: intent.id,
        p_deposit_kind: "onchain",
        p_txid: txid,
        p_vout: vout,
        p_lightning_payment_id: null,
      });
      if (error) {
        console.error("check_deposits: sell-intent conversion failed (deposit unaffected):", error.message);
        return;
      }
      const row = Array.isArray(data) ? data[0] : data;
      if (row?.outcome === "settled" || row?.outcome === "already_settled") return;
    }
  } catch (e) {
    console.error("check_deposits: sell-intent conversion failed (deposit unaffected):", e);
  }
}

/** "Pay with Bitcoin" attempts: scan each OPEN attempt's dedicated
 *  address with the same confirmation tiers and large-deposit
 *  cross-check as user deposits, accumulate via
 *  btc_record_link_attempt_deposit (escrow — the merchant's
 *  spendable balance is untouched until settlement), then settle
 *  covered attempts through the same exactly-once settlement +
 *  payment_link.paid dispatch the checkout function uses, and close
 *  out expired part-paid attempts. */
async function scanLinkAttempts(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  tipHeight: number,
  mediumSats: number,
  largeSats: number,
): Promise<{ checked: number; credited: number; settled: number }> {
  const { data: attempts, error } = await supabase
    .from("payment_link_btc_attempts")
    .select("*")
    .in("status", ["waiting", "partial", "expired"])
    .not("onchain_address", "is", null)
    .order("created_at", { ascending: true })
    .limit(500);
  if (error) throw error;

  let credited = 0;
  let settled = 0;
  for (const attempt of attempts ?? []) {
    const address = attempt.onchain_address as string;
    let txs;
    try {
      txs = await fetchAddressTxs(address);
    } catch {
      continue; // explorer hiccup on this address — next scan retries
    }
    for (const tx of txs) {
      const vouts = tx.vout ?? [];
      for (let voutIndex = 0; voutIndex < vouts.length; voutIndex++) {
        const vout = vouts[voutIndex];
        if (vout.scriptpubkey_address !== address) continue;
        if (!vout.value || vout.value <= 0) continue;

        const confirmations = tx.status?.confirmed && tx.status.block_height
          ? tipHeight - tx.status.block_height + 1
          : 0;
        const requiredConfs = requiredConfirmationsFor(vout.value, mediumSats, largeSats);

        if (
          depositNeedsCrossCheck(vout.value, largeSats) &&
          confirmations >= requiredConfs
        ) {
          const verdict = await crossCheckLargeDeposit(tx, voutIndex, address, vout.value);
          if (!verdict.ok) continue; // held this round, like user deposits
        }

        const { data: result, error: rpcErr } = await supabase.rpc(
          "btc_record_link_attempt_deposit",
          {
            p_attempt_id: attempt.id,
            p_address: address,
            p_txid: tx.txid,
            p_vout: voutIndex,
            p_amount_sats: vout.value,
            p_confirmations: confirmations,
            p_required_confs: requiredConfs,
          },
        );
        if (rpcErr) {
          console.error("link attempt deposit record failed:", rpcErr.message);
          continue;
        }
        if (result === "credited") {
          credited++;
          // Incremental pool-UTXO insert (research step 1), as for
          // wallet deposits: escrowed link funds are pool funds too.
          await notePoolUtxo(supabase, {
            txid: tx.txid,
            vout: voutIndex,
            value: vout.value,
            chain: 0,
            index: Number(attempt.derivation_index),
            address,
          });
        }
      }
    }

    // Reload the attempt (deposits may have moved it), then run the
    // same lifecycle transitions the payer's status poll drives.
    const { data: fresh } = await supabase
      .from("payment_link_btc_attempts")
      .select("*")
      .eq("id", attempt.id)
      .maybeSingle();
    if (!fresh) continue;

    if (Number(fresh.received_sats) >= Number(fresh.required_sats)) {
      const { data: settleRows, error: settleErr } = await supabase.rpc(
        "execute_payment_link_btc_settlement",
        { p_attempt_id: fresh.id, p_payment_method: "bitcoin_onchain" },
      );
      if (settleErr) {
        console.error("link attempt settlement failed:", settleErr.message);
        continue;
      }
      const row = Array.isArray(settleRows) ? settleRows[0] : settleRows;
      settled++;
      if (row?.owner_transaction_id) {
        try {
          const { data: settledLink } = await supabase
            .from("payment_links")
            .select("id, link_code, title, user_id, payment_count, total_collected, metadata")
            .eq("id", fresh.link_id)
            .maybeSingle();
          if (settledLink) {
            await dispatchPaymentLinkPaid(supabase, settledLink, {
              ownerTransactionId: row.owner_transaction_id,
              payerTransactionId: null,
              amount: Number(fresh.fiat_amount),
              currency: fresh.fiat_currency,
              paymentMethod: "bitcoin_onchain",
              // The attempt's locked fee truth, as on the checkout
              // function's dispatch.
              feePayer: fresh.fee_payer,
              feeAmount: Number(fresh.fee_fiat),
              totalCharged: fresh.fee_payer === "buyer"
                ? Number(fresh.fiat_amount) + Number(fresh.fee_fiat)
                : Number(fresh.fiat_amount),
              settledAt: new Date().toISOString(),
            });
          }
        } catch (whErr) {
          console.error("payment_link.paid dispatch failed (BTC settlement unaffected):", whErr);
        }
      }
    } else if (new Date(fresh.expires_at).getTime() <= Date.now()) {
      // Window closed: plain expiry when nothing arrived, full
      // no-fee credit for a partial.
      const { error: finErr } = await supabase.rpc("finalize_payment_link_btc_partial", {
        p_attempt_id: fresh.id,
      });
      if (finErr) console.error("link attempt close-out failed:", finErr.message);
    }
  }
  return { checked: (attempts ?? []).length, credited, settled };
}

/**
 * M2 cross-check: fetch the deposit's transaction from the SECOND,
 * independent explorer and let the pure btc-core policy judge the
 * agreement. Any fetch failure or non-OK answer yields a null
 * secondary view, which the policy treats as a hold (fail-closed).
 */
async function crossCheckLargeDeposit(
  primaryTx: any,
  voutIndex: number,
  address: string,
  valueSats: number,
): Promise<DepositCrossCheck> {
  const primary: DepositTxView = {
    confirmed: primaryTx.status?.confirmed === true,
    blockHeight: primaryTx.status?.block_height ?? null,
    voutValue: null,
    voutAddress: null,
  };
  let secondary: DepositTxView | null = null;
  try {
    const res = await fetch(`${ESPLORA_SECONDARY}/tx/${primaryTx.txid}`, {
      signal: AbortSignal.timeout(20_000),
    });
    if (res.ok) {
      const tx2 = await res.json();
      const v2 = tx2.vout?.[voutIndex];
      secondary = {
        confirmed: tx2.status?.confirmed === true,
        blockHeight: tx2.status?.block_height ?? null,
        voutValue: v2 ? Number(v2.value) : null,
        voutAddress: v2?.scriptpubkey_address ?? null,
      };
    }
  } catch {
    secondary = null;
  }
  return crossCheckDeposit(primary, secondary, address, valueSats);
}

async function fetchAddressTxs(address: string): Promise<any[]> {
  const byId = new Map<string, any>();
  // Mempool view plus confirmed history, paginated (audit D3): the
  // old single /txs read saw only the newest 25 confirmed txs, so a
  // deposit buried under >25 later txs on the (reused) address —
  // scanner downtime, busy address — was missed forever. Esplora
  // pages confirmed history 25 at a time via /txs/chain/<last_txid>;
  // follow it up to MAX_TX_PAGES pages (250 confirmed txs) or a
  // short page, whichever comes first.
  const mempoolRes = await esplora(`/address/${address}/txs/mempool`);
  if (!mempoolRes.ok) {
    throw new Error(`Esplora /txs/mempool failed: ${mempoolRes.status}`);
  }
  for (const tx of await mempoolRes.json()) byId.set(tx.txid, tx);

  const MAX_TX_PAGES = 10;
  const PAGE_SIZE = 25;
  let lastTxid: string | null = null;
  for (let page = 0; page < MAX_TX_PAGES; page++) {
    const suffix = lastTxid ? `/txs/chain/${lastTxid}` : "/txs/chain";
    const res = await esplora(`/address/${address}${suffix}`);
    if (!res.ok) throw new Error(`Esplora ${suffix} failed: ${res.status}`);
    const txs = await res.json();
    if (!Array.isArray(txs) || txs.length === 0) break;
    for (const tx of txs) byId.set(tx.txid, tx);
    if (txs.length < PAGE_SIZE) break;
    lastTxid = txs[txs.length - 1].txid;
  }
  return [...byId.values()];
}

// ── estimate_send (protection P3) ────────────────────────────────────────

/**
 * Read-only fee estimate for the send form: the SAME esplora rate and
 * the SAME first-pass coin selection the send path reserves at, for
 * the entered amount — so the confirm step can show an honest
 * estimate before the user commits. Moves nothing, reserves nothing.
 * The exact fee is only known at broadcast (the send path recomputes
 * it from the built transaction), which is why this is labelled an
 * estimate end-to-end.
 */
// ── Withdrawal policy (liquidity research step 0; migration 20261250) ────
//
// Minimums, the per-transaction cap and both daily caps live on the
// platform_settings singleton so the operator can tune them without a
// redeploy; the previous env vars remain the fallback when a settings
// value is absent, and the compiled defaults are the last resort.
// Minimums bind REGULAR users only — the operator (admin/super_admin)
// keeps small proof sends available while the feature is gated, which
// is what lets the rails be proven with real sats before Send is
// restored for everyone.

interface WithdrawalLimits {
  minOnchainSats: number;
  maxTxSats: number;
  maxDailySats: number;
  maxPlatformDailySats: number;
}

async function withdrawalLimits(supabase: any): Promise<WithdrawalLimits> {
  const { data: settings } = await supabase
    .from("platform_settings")
    .select(
      "btc_min_withdrawal_onchain_sats, btc_max_tx_sats, btc_max_daily_sats, btc_max_platform_daily_sats",
    )
    .limit(1)
    .maybeSingle();
  return {
    minOnchainSats: Number(
      settings?.btc_min_withdrawal_onchain_sats ?? envInt("BTC_MIN_WITHDRAWAL_SATS", 32_000),
    ),
    maxTxSats: Number(settings?.btc_max_tx_sats ?? envInt("BTC_MAX_TX_SATS", 2_000_000)),
    maxDailySats: Number(settings?.btc_max_daily_sats ?? envInt("BTC_MAX_DAILY_SATS", 5_000_000)),
    maxPlatformDailySats: Number(settings?.btc_max_platform_daily_sats ?? 20_000_000),
  };
}

/** The Lightning pool (Coinos balance), read only to classify a pool refusal cross-rail; null when unconfigured or unreadable. */
async function lightningPoolSatsOrNull(): Promise<number | null> {
  if (!lightningProviderConfigured()) return null;
  try {
    return await providerGetBalance();
  } catch {
    return null;
  }
}

async function isOperator(supabase: any, userId: string): Promise<boolean> {
  const { data } = await supabase
    .from("user_roles")
    .select("role")
    .eq("user_id", userId)
    .in("role", ["admin", "super_admin"])
    .limit(1);
  return (data ?? []).length > 0;
}

/** Sats committed by ALL users' withdrawals in the window — the hot-wallet velocity leg of the guard. */
async function sumRecentPlatformWithdrawalSats(supabase: any, sinceIso: string): Promise<number> {
  const { data } = await supabase
    .from("btc_withdrawals")
    .select("amount_sats")
    .in("status", ["reserved", "broadcast", "confirmed", "queued", "batched"])
    .gte("created_at", sinceIso);
  return (data ?? []).reduce((sum: number, r: any) => sum + Number(r.amount_sats), 0);
}

/**
 * The user's spendable BTC balance (crypto_wallets.available_sats;
 * a missing wallet row is zero, exactly as the reserve's upsert
 * sees it). Read by send()/queueSend() to validate the user's own
 * balance BEFORE the pool guard (ordering fix, 2026-11-08 — see the
 * call sites).
 */
async function userAvailableSats(supabase: any, userId: string): Promise<number> {
  const { data } = await supabase
    .from("crypto_wallets")
    .select("available_sats")
    .eq("user_id", userId)
    .eq("asset", "BTC")
    .maybeSingle();
  return Number(data?.available_sats ?? 0);
}

async function estimateSend(supabase: any, userId: string, body: any) {
  void userId; // identity already verified by the router; the estimate is pool-level
  const c = custody();
  if (!c.configured) {
    console.error("btc-onchain estimate_send: custody not configured (" + c.reason + ")");
    return json(503, { error: WITHDRAWALS_NOT_CONFIGURED });
  }
  const accountPub = c.accountPub;

  const toAddress = typeof body?.to_address === "string" ? body.to_address.trim() : "";
  const amountSats = Number(body?.amount_sats);
  if (!toAddress) return json(400, { error: "to_address is required" });
  if (!Number.isInteger(amountSats) || amountSats <= 0) {
    return json(400, { error: "amount_sats must be a positive integer" });
  }
  let recipient;
  try {
    recipient = validateMainnetAddress(toAddress);
  } catch {
    return json(400, { error: "Invalid mainnet Bitcoin address" });
  }

  const feeRate = await fetchFeeRateSatVb();
  if (!feeRate) return json(502, { error: "Fee estimation unavailable" });

  // P4: the same response carries the batch policy so the send
  // form's batch copy ("always within N hours") quotes the live
  // setting, never a stale constant.
  const policy = await batchPolicy(supabase);
  const batchFields = {
    batch_enabled: policy.enabled,
    batch_max_wait_hours: policy.maxWaitHours,
  };

  // The UTXO gather hits the upstream explorer: its failures (rate
  // limits, outages) must surface as this function's own crafted
  // fee-estimation refusal — never as the raw upstream error text
  // (which names the custody address and the provider's status).
  let utxos;
  try {
    utxos = await gatherUtxos(supabase, accountPub);
  } catch (e) {
    console.error("btc-onchain estimate_send: UTXO gather failed:", e);
    return json(502, { error: "Fee estimation unavailable" });
  }
  const changeScript = deriveScript(accountPub, 1, 0);
  const selection = selectCoins(utxos, amountSats, feeRate, recipient.script, changeScript);
  if (!selection) {
    return json(200, {
      estimate_available: true,
      sufficient: false,
      fee_rate_sat_vb: feeRate,
      estimated_fee_sats: null,
      estimated_vsize: null,
      input_count: null,
      ...batchFields,
    });
  }
  return json(200, {
    estimate_available: true,
    sufficient: true,
    fee_rate_sat_vb: feeRate,
    estimated_fee_sats: selection.feeSats,
    estimated_vsize: estimateVsize(selection.selected.length, [recipient.script, changeScript]),
    input_count: selection.selected.length,
    total_debit_sats: amountSats + selection.feeSats,
    ...batchFields,
  });
}

// ── Cross-rail rebalancing engine (migration 20261251) ────────────────────
//
// Implements the CEO's 2026-11-04 unified-balance decision: a send
// whose rail is short but whose combined backing covers it queues
// in 'awaiting_rebalance' (send/queue_send above, pay_invoice in
// lightning-service) behind a btc_rebalance_requests row, and this
// engine — run by the btc-process-rebalance cron every 5 minutes —
// bridges the shortfall between the pools with a plain on-chain
// transfer, resumes the queued sends through the existing
// exactly-once paths, and refunds them in full when the bounded
// wait expires. Bridges are platform-internal: no user's ledger
// balance is ever touched by a bridge (the treasury destination is
// a platform address the deposit scanner cannot credit).

interface RebalancePolicy {
  enabled: boolean;
  bufferSats: number;
  minSats: number;
  maxTxSats: number;
  maxDailySats: number;
  cooldownMinutes: number;
  maxWaitMinutes: number;
  targetLightningSats: number;
  targetOnchainSats: number;
  coinosAddress: string | null;
}

async function rebalancePolicy(supabase: any): Promise<RebalancePolicy> {
  const { data: settings } = await supabase
    .from("platform_settings")
    .select(
      "btc_rebalance_enabled, btc_rebalance_buffer_sats, btc_rebalance_min_sats, " +
      "btc_rebalance_max_tx_sats, btc_rebalance_max_daily_sats, " +
      "btc_rebalance_cooldown_minutes, btc_rebalance_max_wait_minutes, " +
      "btc_rebalance_target_lightning_sats, btc_rebalance_target_onchain_sats, " +
      "btc_coinos_deposit_address",
    )
    .limit(1)
    .maybeSingle();
  return {
    enabled: settings?.btc_rebalance_enabled !== false,
    bufferSats: Number(settings?.btc_rebalance_buffer_sats ?? 50_000),
    minSats: Number(settings?.btc_rebalance_min_sats ?? 10_000),
    maxTxSats: Number(settings?.btc_rebalance_max_tx_sats ?? 2_000_000),
    maxDailySats: Number(settings?.btc_rebalance_max_daily_sats ?? 5_000_000),
    cooldownMinutes: Number(settings?.btc_rebalance_cooldown_minutes ?? 30),
    maxWaitMinutes: Number(settings?.btc_rebalance_max_wait_minutes ?? 60),
    targetLightningSats: Number(settings?.btc_rebalance_target_lightning_sats ?? 200_000),
    targetOnchainSats: Number(settings?.btc_rebalance_target_onchain_sats ?? 200_000),
    coinosAddress: typeof settings?.btc_coinos_deposit_address === "string" &&
        settings.btc_coinos_deposit_address.trim()
      ? settings.btc_coinos_deposit_address.trim()
      : null,
  };
}

/**
 * Upper-bound network fee for a send that cannot be coin-selected
 * yet (its pool is short — that is why it is queueing). Sized as if
 * every gathered UTXO were an input; the reservation taken at this
 * estimate is trued up at resume (instant) or batch settle (batch).
 */
function estimateFeeUpperBound(
  utxos: Utxo[],
  feeRate: number,
  recipientScript: Uint8Array,
  accountPub: any,
): number {
  const inputCount = Math.max(1, utxos.length);
  return estimateVsize(inputCount, [recipientScript, deriveScript(accountPub, 1, 0)]) *
    Math.max(1, Math.ceil(feeRate));
}

/**
 * Park an already-reserved withdrawal behind a bridge: size the
 * bridge (shortfall + buffer, policy caps), flip the row to
 * 'awaiting_rebalance', and register the rebalance request (which
 * JOINS any in-flight request for the direction instead of
 * double-executing). Any failure unwinds the reservation in full —
 * the caller surfaces a refusal, never a stranded hold.
 */
async function parkWithdrawalBehindBridge(
  supabase: any,
  args: {
    userId: string;
    withdrawalId: string;
    shortfallSats: number;
    sourcePoolSats: number;
    failMode: "instant" | "batch";
  },
): Promise<{ ok: true } | { ok: false; response: Response }> {
  const failRow = async (errorText: string) => {
    const { error } = await supabase.rpc("btc_fail_awaiting_withdrawal", {
      p_withdrawal_id: args.withdrawalId,
      p_error: errorText,
    });
    if (!error) return;
    // The row was not in 'awaiting_rebalance' yet (the mark itself
    // failed): unwind through the mode's own pre-queue path.
    if (args.failMode === "batch") {
      await supabase.rpc("btc_cancel_batched_withdrawal", {
        p_user_id: args.userId,
        p_withdrawal_id: args.withdrawalId,
      });
    } else {
      await supabase.rpc("btc_fail_withdrawal", {
        p_withdrawal_id: args.withdrawalId,
        p_error: errorText,
      });
    }
  };

  const policy = await rebalancePolicy(supabase);
  if (!policy.enabled) {
    await failRow("Cross-rail preparation is switched off");
    return {
      ok: false,
      response: json(409, {
        error: "Platform funds are not yet available for withdrawal (awaiting confirmations or insufficient confirmed balance)",
        code: "POOL_SHORT_REBALANCE_NEEDED",
      }),
    };
  }
  const plan = planRebalanceAmount({
    shortfallSats: args.shortfallSats,
    bufferSats: policy.bufferSats,
    sourcePoolSats: args.sourcePoolSats,
    minSats: 1,
    maxTxSats: policy.maxTxSats,
  });
  if (!plan.viable || plan.amountSats < args.shortfallSats) {
    // The source pool cannot actually cover the shortfall — the
    // combined-backing classification must have raced a drain.
    // Refuse honestly (reservation unwound in full).
    await failRow("Combined platform funds cannot cover this withdrawal");
    return {
      ok: false,
      response: json(409, {
        error: "Platform funds are not yet available for withdrawal (awaiting confirmations or insufficient confirmed balance)",
        code: "INSUFFICIENT_PLATFORM_FUNDS",
      }),
    };
  }
  const { error: markErr } = await supabase.rpc("btc_mark_withdrawal_awaiting_rebalance", {
    p_withdrawal_id: args.withdrawalId,
  });
  if (markErr) {
    console.error("btc-onchain: could not park withdrawal behind bridge", args.withdrawalId, markErr);
    await failRow("Could not prepare the withdrawal");
    return {
      ok: false,
      response: json(500, { error: "Could not prepare the withdrawal; your balance was refunded" }),
    };
  }
  const { error: reqErr } = await supabase.rpc("btc_request_rebalance", {
    p_direction: "lightning_to_onchain",
    p_amount_sats: plan.amountSats,
    p_reason: "send",
    p_linked_kind: "withdrawal",
    p_linked_id: args.withdrawalId,
  });
  if (reqErr) {
    console.error("btc-onchain: could not register rebalance request", args.withdrawalId, reqErr);
    await failRow("Could not prepare the withdrawal");
    return {
      ok: false,
      response: json(500, { error: "Could not prepare the withdrawal; your balance was refunded" }),
    };
  }
  return { ok: true };
}

/** send()'s queue path: reserve at the estimated fee, then park. */
async function queueWithdrawalForRebalance(
  supabase: any,
  args: {
    userId: string;
    toAddress: string;
    amountSats: number;
    feeSats: number;
    idempotencyKey: string;
    maxDailySats: number;
    shortfallSats: number;
    sourcePoolSats: number;
  },
): Promise<Response> {
  const { data: reserveRows, error: reserveErr } = await supabase.rpc("btc_reserve_withdrawal", {
    p_user_id: args.userId,
    p_to_address: args.toAddress,
    p_amount_sats: args.amountSats,
    p_fee_sats: args.feeSats,
    p_idempotency_key: args.idempotencyKey,
    p_max_daily_sats: args.maxDailySats,
  });
  if (reserveErr) {
    return json(400, { error: reserveErr.message });
  }
  const withdrawal = Array.isArray(reserveRows) ? reserveRows[0] : reserveRows;
  const withdrawalId = withdrawal.withdrawal_id as string;
  const parked = await parkWithdrawalBehindBridge(supabase, {
    userId: args.userId,
    withdrawalId,
    shortfallSats: args.shortfallSats,
    sourcePoolSats: args.sourcePoolSats,
    failMode: "instant",
  });
  if (!parked.ok) return parked.response;
  return json(202, {
    status: "awaiting_rebalance",
    withdrawal_id: withdrawalId,
    amount_sats: args.amountSats,
    message: AWAITING_REBALANCE_MESSAGE,
  });
}

/** The platform treasury address (Coinos bridge destination), allocated once. */
async function ensureTreasuryAddress(
  supabase: any,
  accountPub: any,
): Promise<{ address: string; derivationIndex: number } | null> {
  const { data: existing } = await supabase
    .from("btc_platform_addresses")
    .select("address, derivation_index")
    .eq("purpose", "coinos_bridge")
    .maybeSingle();
  if (existing) {
    return { address: existing.address as string, derivationIndex: Number(existing.derivation_index) };
  }
  for (let attempt = 0; attempt < 8; attempt++) {
    const { data: idxData, error: idxErr } = await supabase.rpc("btc_next_derivation_index");
    if (idxErr) {
      console.error("btc-onchain rebalance: treasury index allocation failed:", idxErr);
      return null;
    }
    const derivationIndex = Number(idxData);
    const address = deriveAddress(accountPub, 0, derivationIndex);
    const { error: insErr } = await supabase.from("btc_platform_addresses").insert({
      purpose: "coinos_bridge",
      derivation_index: derivationIndex,
      address,
    });
    if (!insErr) return { address, derivationIndex };
    if ((insErr as { code?: string }).code === "23505") {
      const { data: raced } = await supabase
        .from("btc_platform_addresses")
        .select("address, derivation_index")
        .eq("purpose", "coinos_bridge")
        .maybeSingle();
      if (raced) {
        return { address: raced.address as string, derivationIndex: Number(raced.derivation_index) };
      }
      continue;
    }
    console.error("btc-onchain rebalance: treasury address insert failed:", insErr);
    return null;
  }
  return null;
}

/**
 * Fail a rebalance request and release everything queued behind it
 * on THIS function's rails: linked on-chain withdrawals are failed
 * with a full refund (btc_fail_awaiting_withdrawal). Linked
 * Lightning payments are released by lightning-service's own
 * processor sweep, which watches for failed requests.
 */
async function failRebalanceRequest(
  supabase: any,
  requestId: string,
  reason: string,
  linkedSendError: string,
): Promise<void> {
  await supabase.from("btc_rebalance_requests").update({
    status: "failed",
    failure_reason: reason,
    updated_at: new Date().toISOString(),
  }).eq("id", requestId);
  const { data: links } = await supabase
    .from("btc_rebalance_links")
    .select("kind, ref_id")
    .eq("request_id", requestId)
    .eq("kind", "withdrawal");
  for (const link of links ?? []) {
    const { error } = await supabase.rpc("btc_fail_awaiting_withdrawal", {
      p_withdrawal_id: link.ref_id,
      p_error: linkedSendError,
    });
    if (error) {
      console.error(
        "btc-onchain rebalance: could not fail linked withdrawal",
        link.ref_id, error,
      );
    }
  }
}

async function updateRebalanceRequest(supabase: any, requestId: string, patch: Record<string, unknown>): Promise<void> {
  const { error } = await supabase.from("btc_rebalance_requests")
    .update({ ...patch, updated_at: new Date().toISOString() })
    .eq("id", requestId);
  if (error) console.error("btc-onchain rebalance: request update failed", requestId, error);
}

type RebalanceRequestRow = {
  id: string;
  direction: RebalanceDirection;
  amount_sats: number;
  reason: string;
  status: string;
  bridge_txid: string | null;
  bridge_address: string | null;
  source_balance_before_sats: number | null;
  created_at: string;
};

/** Start a bridge for a 'requested'/'awaiting_operator' row, subject to the policy caps. */
async function startBridge(
  supabase: any,
  req: RebalanceRequestRow,
  policy: RebalancePolicy,
): Promise<string> {
  // Daily bridge cap: today's committed bridge volume (everything
  // that started or completed) plus this request must fit.
  const dayStart = new Date();
  dayStart.setUTCHours(0, 0, 0, 0);
  const { data: todayRows } = await supabase
    .from("btc_rebalance_requests")
    .select("amount_sats")
    .in("status", ["bridging", "confirming", "completed"])
    .gte("created_at", dayStart.toISOString());
  const committedToday = (todayRows ?? []).reduce(
    (sum: number, r: any) => sum + Number(r.amount_sats), 0,
  );
  if (committedToday + Number(req.amount_sats) > policy.maxDailySats) {
    return "deferred_daily_cap";
  }
  // Cooldown binds proactive top-ups only — a user's queued payment
  // never waits on it.
  if (req.reason === "topup") {
    const { data: lastTerminal } = await supabase
      .from("btc_rebalance_requests")
      .select("updated_at")
      .eq("direction", req.direction)
      .in("status", ["completed", "failed"])
      .order("updated_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (lastTerminal?.updated_at &&
        Date.now() - Date.parse(lastTerminal.updated_at) < policy.cooldownMinutes * 60_000) {
      return "deferred_cooldown";
    }
  }
  return req.direction === "lightning_to_onchain"
    ? await startCoinosBridge(supabase, req)
    : await startSparrowBridge(supabase, req, policy);
}

/** Lightning → on-chain: Coinos sends on-chain to the platform treasury address. */
async function startCoinosBridge(supabase: any, req: RebalanceRequestRow): Promise<string> {
  if (!lightningProviderConfigured()) {
    await failRebalanceRequest(supabase, req.id, "Lightning provider not configured", REBALANCE_FAILED_MESSAGE);
    return "failed";
  }
  const r = receiveStatus(Deno.env.get("BTC_XPUB"));
  if (!r.configured) {
    console.error("btc-onchain rebalance: cannot allocate treasury address — receiving not configured (" + r.reason + ")");
    return "waiting_custody";
  }
  const treasury = await ensureTreasuryAddress(supabase, r.accountPub);
  if (!treasury) return "waiting_custody";

  let balanceBefore: number | null = null;
  try {
    balanceBefore = await providerGetBalance();
  } catch {
    balanceBefore = null;
  }
  // Record the destination BEFORE the send: if the POST's outcome is
  // unknown, the completion watcher adopts the transfer by watching
  // this address — the POST is never blindly retried.
  await updateRebalanceRequest(supabase, req.id, {
    bridge_address: treasury.address,
    source_balance_before_sats: balanceBefore,
  });

  let outcome;
  try {
    outcome = await providerBitcoinSend({
      address: treasury.address,
      amountSats: Number(req.amount_sats),
    });
  } catch (e) {
    console.error(
      "CRITICAL: Coinos bitcoin send outcome unknown — request left 'bridging' for arrival detection (never re-POST)",
      req.id, thrownMessage(e, "unknown"),
    );
    await updateRebalanceRequest(supabase, req.id, { status: "bridging" });
    return "bridging_unknown";
  }
  if (outcome.kind === "rejected") {
    console.error("btc-onchain rebalance: Coinos refused the bridge send", req.id, outcome.detail);
    await failRebalanceRequest(
      supabase, req.id,
      `Lightning provider refused the on-chain transfer: ${outcome.detail}`,
      REBALANCE_FAILED_MESSAGE,
    );
    return "failed";
  }
  await updateRebalanceRequest(supabase, req.id, {
    status: "bridging",
    bridge_txid: outcome.txid,
  });
  return "bridging";
}

/** On-chain → Lightning: the Sparrow pool sends to the Coinos account's Bitcoin deposit address. */
async function startSparrowBridge(
  supabase: any,
  req: RebalanceRequestRow,
  policy: RebalancePolicy,
): Promise<string> {
  let address = policy.coinosAddress;
  if (!address && lightningProviderConfigured()) {
    try {
      address = await providerGetBitcoinAddress();
    } catch (e) {
      console.error("btc-onchain rebalance: Coinos address read failed:", thrownMessage(e, "unknown"));
      address = null;
    }
  }
  if (!address) {
    // The ONE operator action this direction can require: Coinos
    // does not expose a deposit address for this account through
    // its API, so the operator copies it from the Coinos web app
    // (Receive → Bitcoin) into platform_settings.
    await updateRebalanceRequest(supabase, req.id, {
      status: "awaiting_operator",
      failure_reason:
        "Operator action needed: the Lightning provider does not expose this account's Bitcoin deposit address through its API. " +
        "Copy the account's Bitcoin deposit address from the Coinos web app (Receive → Bitcoin) into " +
        "platform_settings.btc_coinos_deposit_address; this request resumes automatically on the next processor run.",
    });
    return "awaiting_operator";
  }

  const c = custody();
  if (!c.configured) {
    console.error("btc-onchain rebalance: custody not configured (" + c.reason + ")");
    return "waiting_custody";
  }
  const feeRate = await fetchFeeRateSatVb();
  if (!feeRate) return "waiting_fee_rate";

  let recipient;
  try {
    recipient = validateMainnetAddress(address);
  } catch {
    await failRebalanceRequest(
      supabase, req.id,
      "The configured Coinos deposit address is not a valid mainnet address",
      REBALANCE_FAILED_MESSAGE,
    );
    return "failed";
  }

  const utxos = await gatherUtxos(supabase, c.accountPub);
  const committed = await committedOutpoints(supabase, "00000000-0000-0000-0000-000000000000");
  const spendable = filterUncommittedUtxos(utxos, committed);
  const selection = selectCoins(
    spendable, Number(req.amount_sats), feeRate, recipient.script, deriveScript(c.accountPub, 1, 0),
  );
  if (!selection) {
    await failRebalanceRequest(
      supabase, req.id,
      "On-chain pool cannot cover the bridge amount",
      REBALANCE_FAILED_MESSAGE,
    );
    return "failed";
  }
  const { data: changeIdx, error: changeErr } = await supabase.rpc("btc_next_change_index");
  if (changeErr) {
    console.error("btc-onchain rebalance: change index allocation failed:", changeErr);
    return "waiting_custody";
  }

  let balanceBefore: number | null = null;
  if (lightningProviderConfigured()) {
    try {
      balanceBefore = await providerGetBalance();
    } catch {
      balanceBefore = null;
    }
  }

  let built;
  try {
    built = buildWithdrawalTx({
      accountPriv: c.accountPriv, accountPub: c.accountPub,
      utxos: spendable, toAddress: address,
      amountSats: Number(req.amount_sats), feeRateSatVb: feeRate,
      changeIndex: Number(changeIdx),
    });
  } catch (e) {
    await failRebalanceRequest(
      supabase, req.id,
      `Bridge transaction build failed: ${thrownMessage(e, "unknown")}`,
      REBALANCE_FAILED_MESSAGE,
    );
    return "failed";
  }

  await markPoolUtxosSpent(supabase, selection.selected);
  const broadcast = await broadcastTx(built.hex, built.txid);
  await updateRebalanceRequest(supabase, req.id, {
    status: "bridging",
    bridge_txid: built.txid,
    bridge_address: address,
    fee_sats: built.feeSats,
    source_balance_before_sats: balanceBefore,
  });
  if (broadcast.outcome === "unknown") {
    console.error(
      "CRITICAL: bridge broadcast outcome unknown — request left 'bridging' for confirmation watch (never re-send)",
      req.id, built.txid, broadcast.detail,
    );
    return "bridging_unknown";
  }
  return "bridging";
}

/** Advance a 'bridging'/'confirming' request whose transfer may have landed. */
async function checkBridgeCompletion(supabase: any, req: RebalanceRequestRow): Promise<string> {
  if (req.direction === "lightning_to_onchain") {
    if (!req.bridge_address) return "waiting";
    const { data: treasury } = await supabase
      .from("btc_platform_addresses")
      .select("derivation_index")
      .eq("address", req.bridge_address)
      .maybeSingle();
    let tipHeight: number;
    try {
      const tipRes = await esplora("/blocks/tip/height");
      if (!tipRes.ok) return "waiting";
      tipHeight = Number.parseInt(await tipRes.text(), 10);
    } catch {
      return "waiting";
    }
    let txs;
    try {
      txs = await fetchAddressTxs(req.bridge_address);
    } catch {
      return "waiting";
    }
    // The provider may deduct its on-chain fee from the transfer;
    // arrival within tolerance counts (the send it unblocks re-checks
    // the real pool and requests any remainder).
    const tolerance = Math.max(500, Math.ceil(Number(req.amount_sats) * 0.02));
    const createdSec = Math.floor(Date.parse(req.created_at) / 1000);
    for (const tx of txs) {
      if (req.bridge_txid && tx.txid !== req.bridge_txid) continue;
      if (!req.bridge_txid) {
        const blockTime = tx.status?.block_time ?? 0;
        if (blockTime !== 0 && blockTime < createdSec - 900) continue;
      }
      const vouts = tx.vout ?? [];
      for (let voutIndex = 0; voutIndex < vouts.length; voutIndex++) {
        const vout = vouts[voutIndex];
        if (vout.scriptpubkey_address !== req.bridge_address) continue;
        if (!vout.value || vout.value < Number(req.amount_sats) - tolerance) continue;
        const confirmations = tx.status?.confirmed && tx.status.block_height
          ? tipHeight - tx.status.block_height + 1
          : 0;
        const required = requiredConfirmationsFor(
          vout.value,
          envInt("BTC_DEPOSIT_MEDIUM_SATS", 500_000),
          envInt("BTC_DEPOSIT_LARGE_SATS", 2_000_000),
        );
        if (confirmations >= required) {
          await updateRebalanceRequest(supabase, req.id, {
            status: "completed",
            bridge_txid: tx.txid,
            received_sats: vout.value,
            completed_at: new Date().toISOString(),
          });
          // The bridged UTXO joins the pool's spendable set now —
          // and it is NOT credited to any user (platform-internal).
          if (treasury) {
            await notePoolUtxo(supabase, {
              txid: tx.txid,
              vout: voutIndex,
              value: vout.value,
              chain: 0,
              index: Number(treasury.derivation_index),
              address: req.bridge_address,
            });
          }
          return "completed";
        }
        if (req.status !== "confirming" || req.bridge_txid !== tx.txid) {
          await updateRebalanceRequest(supabase, req.id, {
            status: "confirming",
            bridge_txid: tx.txid,
          });
        }
        return "confirming";
      }
    }
    return "waiting";
  }

  // onchain_to_lightning: the bridge tx must be confirmed AND the
  // provider balance must show the arrival.
  if (!req.bridge_txid) return "waiting";
  let confirmed = false;
  try {
    const res = await esplora(`/tx/${req.bridge_txid}`);
    if (res.ok) {
      const tx = await res.json();
      confirmed = tx?.status?.confirmed === true;
    }
  } catch {
    return "waiting";
  }
  if (!confirmed) {
    if (req.status !== "confirming") {
      await updateRebalanceRequest(supabase, req.id, { status: "confirming" });
    }
    return "confirming";
  }
  let balance: number | null = null;
  try {
    balance = await providerGetBalance();
  } catch {
    return "waiting";
  }
  if (balance !== null && req.source_balance_before_sats !== null &&
      balance >= Number(req.source_balance_before_sats) + Number(req.amount_sats) - 10) {
    await updateRebalanceRequest(supabase, req.id, {
      status: "completed",
      received_sats: Number(req.amount_sats),
      completed_at: new Date().toISOString(),
    });
    return "completed";
  }
  if (req.status !== "confirming") {
    await updateRebalanceRequest(supabase, req.id, { status: "confirming" });
  }
  return "confirming";
}

/**
 * Resume queued on-chain sends whose bridge completed. Batch
 * members flip back to 'queued' for the batcher; instant sends
 * execute immediately through executeReservedWithdrawal — the same
 * exactly-once path send() uses. A send whose pool is STILL short
 * after its bridge requests the remainder and keeps waiting.
 */
async function resumeAwaitingWithdrawals(supabase: any, policy: RebalancePolicy): Promise<number> {
  const { data: links } = await supabase
    .from("btc_rebalance_links")
    .select("ref_id, btc_rebalance_requests!inner(status)")
    .eq("kind", "withdrawal")
    .eq("btc_rebalance_requests.status", "completed")
    .limit(25);
  if (!links || links.length === 0) return 0;

  const c = custody();
  let resumed = 0;
  for (const link of links) {
    const { data: row } = await supabase
      .from("btc_withdrawals")
      .select("*")
      .eq("id", link.ref_id)
      .maybeSingle();
    if (!row || row.status !== "awaiting_rebalance") continue;
    if (!c.configured) {
      console.error("btc-onchain rebalance: cannot resume withdrawals — custody not configured (" + c.reason + ")");
      break;
    }
    const utxos = await gatherUtxos(supabase, c.accountPub);
    const poolSats = poolTotalSats(utxos);
    const feeCommitted = row.mode === "batch"
      ? Number(row.reserved_fee_sats ?? row.fee_sats)
      : Number(row.fee_sats);
    if (poolSats < Number(row.amount_sats) + feeCommitted) {
      // The bridge landed but the pool is still short (partial
      // bridge, or a concurrent drain): request the remainder; the
      // request RPC relinks this withdrawal to the new request.
      const plan = planRebalanceAmount({
        shortfallSats: Number(row.amount_sats) + feeCommitted - poolSats,
        bufferSats: policy.bufferSats,
        sourcePoolSats: (await lightningPoolSatsOrNull()) ?? 0,
        minSats: 1,
        maxTxSats: policy.maxTxSats,
      });
      if (plan.viable) {
        await supabase.rpc("btc_request_rebalance", {
          p_direction: "lightning_to_onchain",
          p_amount_sats: plan.amountSats,
          p_reason: "send",
          p_linked_kind: "withdrawal",
          p_linked_id: row.id,
        });
      }
      continue;
    }
    // Instant sends need a fee rate to execute; fetch it BEFORE the
    // resume flip so a fee-source outage leaves the row
    // 'awaiting_rebalance' (retried next tick) instead of stranded
    // in 'reserved' until the stale-reserved sweeper refunds it.
    let feeRate: number | null = null;
    if (row.mode !== "batch") {
      feeRate = await fetchFeeRateSatVb();
      if (!feeRate) {
        console.error("btc-onchain rebalance: withdrawal waits for a fee rate", row.id);
        continue;
      }
    }
    const { error: resumeErr } = await supabase.rpc("btc_resume_awaiting_withdrawal", {
      p_withdrawal_id: row.id,
    });
    if (resumeErr) {
      console.error("btc-onchain rebalance: resume flip failed", row.id, resumeErr);
      continue;
    }
    resumed++;
    if (row.mode === "batch") continue; // the batcher takes it from 'queued'
    const limits = await withdrawalLimits(supabase);
    const freshUtxos = await gatherUtxos(supabase, c.accountPub);
    const { outcome } = await executeReservedWithdrawal(supabase, {
      userId: row.user_id,
      withdrawalId: row.id,
      toAddress: row.to_address,
      amountSats: Number(row.amount_sats),
      reservedFeeSats: Number(row.fee_sats),
      // Non-null here: instant mode fetched (and checked) it above.
      feeRateSatVb: feeRate as number,
      utxos: freshUtxos,
      accountPriv: c.accountPriv,
      accountPub: c.accountPub,
      maxDailySats: limits.maxDailySats,
      dayAgo: new Date(Date.now() - 24 * 3600 * 1000).toISOString(),
      adjustFeeOnMismatch: true,
    });
    console.log(`btc-onchain rebalance: resumed withdrawal ${row.id} → ${outcome}`);
  }
  return resumed;
}

/** Proactive top-ups: hold each pool at its operator-set target when the other pool can spare the difference. */
async function proactiveTopups(supabase: any, policy: RebalancePolicy): Promise<number> {
  let poolOnchain: number | null = null;
  const r = receiveStatus(Deno.env.get("BTC_XPUB"));
  if (r.configured) {
    try {
      poolOnchain = poolTotalSats(await gatherUtxos(supabase, r.accountPub));
    } catch {
      poolOnchain = null;
    }
  }
  if (poolOnchain === null) {
    const { data: rows } = await supabase
      .from("btc_pool_utxos")
      .select("value_sats")
      .eq("status", "confirmed");
    if (rows) poolOnchain = rows.reduce((s: number, x: any) => s + Number(x.value_sats), 0);
  }
  const poolLightning = await lightningPoolSatsOrNull();
  if (poolOnchain === null || poolLightning === null) return 0;

  let requested = 0;
  const directions: Array<{
    direction: RebalanceDirection;
    pool: number; target: number; other: number; otherTarget: number;
  }> = [
    {
      direction: "onchain_to_lightning",
      pool: poolLightning, target: policy.targetLightningSats,
      other: poolOnchain, otherTarget: policy.targetOnchainSats,
    },
    {
      direction: "lightning_to_onchain",
      pool: poolOnchain, target: policy.targetOnchainSats,
      other: poolLightning, otherTarget: policy.targetLightningSats,
    },
  ];
  for (const d of directions) {
    const need = proactiveRebalanceNeed({
      poolSats: d.pool, targetSats: d.target,
      otherPoolSats: d.other, otherTargetSats: d.otherTarget,
    });
    if (need <= 0) continue;
    const plan = planRebalanceAmount({
      shortfallSats: need,
      bufferSats: 0,
      sourcePoolSats: d.other,
      minSats: policy.minSats,
      maxTxSats: policy.maxTxSats,
    });
    if (!plan.viable) continue;
    const { error } = await supabase.rpc("btc_request_rebalance", {
      p_direction: d.direction,
      p_amount_sats: plan.amountSats,
      p_reason: "topup",
      p_linked_kind: null,
      p_linked_id: null,
    });
    if (!error) requested++;
  }
  return requested;
}

/**
 * Stale-'reserved' reconciliation sweeper (audit D1): refund instant
 * withdrawals whose execution died before broadcast (status still
 * 'reserved', no txid recorded, untouched for 30 minutes — see
 * isStaleReservedWithdrawal in btc-core). Rows WITH a txid are a
 * broadcast of unknown outcome and are never auto-refunded; they are
 * counted and logged for manual reconciliation. Runs on every
 * process_rebalance tick, including when rebalancing itself is
 * disabled — stranded user sats must not wait on a feature flag.
 */
const STALE_RESERVED_MS = 30 * 60_000;
async function sweepStaleReservedWithdrawals(
  supabase: any,
): Promise<{ refunded: number; awaitingOps: number }> {
  const cutoff = new Date(Date.now() - STALE_RESERVED_MS).toISOString();
  const { data: rows, error } = await supabase
    .from("btc_withdrawals")
    .select("id, status, txid, updated_at")
    .eq("status", "reserved")
    .lt("updated_at", cutoff)
    .order("updated_at", { ascending: true })
    .limit(50);
  if (error) {
    console.error("btc-onchain: stale-reserved sweep read failed", error);
    return { refunded: 0, awaitingOps: 0 };
  }
  let refunded = 0;
  let awaitingOps = 0;
  for (const row of rows ?? []) {
    const stale = isStaleReservedWithdrawal(
      {
        status: row.status,
        txid: row.txid ?? null,
        updatedAtMs: Date.parse(row.updated_at),
      },
      Date.now(),
      STALE_RESERVED_MS,
    );
    if (!stale) {
      // Reserved + txid + old: broadcast outcome unresolved.
      awaitingOps++;
      console.error(
        "CRITICAL: reserved withdrawal with txid awaiting manual reconciliation (do NOT auto-refund)",
        row.id, row.txid,
      );
      continue;
    }
    const { error: refundErr } = await supabase.rpc("btc_fail_withdrawal", {
      p_withdrawal_id: row.id,
      p_error: "stale reserved withdrawal swept: execution never reached broadcast",
    });
    if (refundErr) {
      console.error("btc-onchain: stale-reserved refund failed", row.id, refundErr);
      awaitingOps++;
    } else {
      refunded++;
      console.error("btc-onchain: stale reserved withdrawal refunded", row.id);
    }
  }
  return { refunded, awaitingOps };
}

/**
 * One processor tick (cron btc-process-rebalance, every 5 minutes):
 * enforce the bounded wait, advance/start bridges, resume queued
 * on-chain sends, and request proactive top-ups.
 */
async function processRebalance(supabase: any) {
  const swept = await sweepStaleReservedWithdrawals(supabase);
  const policy = await rebalancePolicy(supabase);
  if (!policy.enabled) {
    return json(200, {
      skipped: true,
      reason: "rebalance_disabled",
      stale_reserved_refunded: swept.refunded,
      stale_reserved_awaiting_ops: swept.awaitingOps,
    });
  }
  const now = Date.now();
  let timedOut = 0;
  let started = 0;
  let completed = 0;

  // 1. Bounded wait: an in-flight request older than the policy
  //    window fails, and everything queued behind it is released in
  //    full. A bridge that already broadcast keeps its txid on the
  //    failed row — its funds still land in the destination pool
  //    when they confirm (runbook: late bridge arrivals).
  const { data: inFlight } = await supabase
    .from("btc_rebalance_requests")
    .select("*")
    .in("status", ["requested", "awaiting_operator", "bridging", "confirming"])
    .order("created_at", { ascending: true })
    .limit(50);
  for (const req of (inFlight ?? []) as RebalanceRequestRow[]) {
    if (rebalanceExpired(Date.parse(req.created_at), now, policy.maxWaitMinutes)) {
      await failRebalanceRequest(
        supabase, req.id,
        `Bounded wait of ${policy.maxWaitMinutes} minutes expired` +
          (req.bridge_txid ? ` (bridge tx ${req.bridge_txid} may still land in the destination pool)` : ""),
        REBALANCE_TIMEOUT_MESSAGE,
      );
      timedOut++;
    }
  }

  // 2. Advance bridges: start the waiting, watch the moving.
  const { data: active } = await supabase
    .from("btc_rebalance_requests")
    .select("*")
    .in("status", ["requested", "awaiting_operator", "bridging", "confirming"])
    .order("created_at", { ascending: true })
    .limit(10);
  for (const req of (active ?? []) as RebalanceRequestRow[]) {
    if (req.status === "requested" || req.status === "awaiting_operator") {
      const outcome = await startBridge(supabase, req, policy);
      if (outcome === "bridging" || outcome === "bridging_unknown") started++;
    } else {
      const outcome = await checkBridgeCompletion(supabase, req);
      if (outcome === "completed") completed++;
    }
  }

  // 3. Resume queued on-chain sends behind completed bridges.
  const resumed = await resumeAwaitingWithdrawals(supabase, policy);

  // 4. Proactive top-ups toward the per-rail targets.
  const topups = await proactiveTopups(supabase, policy);

  return json(200, {
    processed: true,
    timed_out: timedOut,
    bridges_started: started,
    bridges_completed: completed,
    withdrawals_resumed: resumed,
    topups_requested: topups,
    stale_reserved_refunded: swept.refunded,
    stale_reserved_awaiting_ops: swept.awaitingOps,
  });
}

// ── consolidate (protection P2b) ─────────────────────────────────────────

/**
 * The UTXO consolidation duty: sweep small pooled UTXOs into one
 * output when the network is cheap, so they never inflate future
 * withdrawal fees (gas audit row 4). Every invocation — executed or
 * not — writes a btc_consolidation_runs audit row saying what was
 * decided and why. The plan is the pure planConsolidation policy in
 * btc-core; the fee is paid from the PLATFORM OPERATOR's BTC fee
 * income via btc_record_consolidation, booked only after the
 * broadcast is positively confirmed (an unconfirmed broadcast stays
 * 'broadcast_unknown' for human reconciliation — the withdrawal
 * doctrine, applied to housekeeping).
 */
async function consolidate(supabase: any) {
  const recordRun = async (
    status: string,
    reason: string,
    extra: Record<string, unknown> = {},
  ) => {
    const { data, error } = await supabase
      .from("btc_consolidation_runs")
      .insert({ status, reason, ...extra })
      .select("id")
      .single();
    if (error) console.error("btc-onchain consolidate: audit row failed:", error);
    return data?.id as string | undefined;
  };
  const skip = async (status: string, reason: string, extra: Record<string, unknown> = {}) => {
    const runId = await recordRun(status, reason, extra);
    return json(200, { consolidated: false, status, reason, run_id: runId ?? null });
  };

  // Policy from platform_settings (the shared fee-window policy, P4).
  const { data: settings } = await supabase
    .from("platform_settings")
    .select(
      "btc_consolidation_enabled, btc_fee_window_consolidation_max_sat_vb, " +
      "btc_consolidation_min_inputs, btc_consolidation_small_max_sats",
    )
    .limit(1)
    .maybeSingle();
  const enabled = settings?.btc_consolidation_enabled !== false;
  const policy = {
    smallMaxSats: Number(settings?.btc_consolidation_small_max_sats ?? 10_000),
    minInputs: Number(settings?.btc_consolidation_min_inputs ?? 10),
    maxInputs: 200,
    maxFeeRateSatVb: Number(settings?.btc_fee_window_consolidation_max_sat_vb ?? 2),
  };
  if (!enabled) return await skip("skipped_disabled", "Consolidation is switched off in platform settings");

  // At most one executed consolidation per UTC day.
  const dayStart = new Date();
  dayStart.setUTCHours(0, 0, 0, 0);
  const { count: doneToday } = await supabase
    .from("btc_consolidation_runs")
    .select("id", { count: "exact", head: true })
    .eq("status", "broadcast")
    .gte("created_at", dayStart.toISOString());
  if ((doneToday ?? 0) >= 1) {
    return await skip("skipped_daily_limit", "A consolidation already broadcast today");
  }

  // Fee window: the live network rate must be at/under the cap.
  const feeRate = await fetchFeeRateSatVb();
  if (!feeRate) {
    return await skip("failed", "Fee estimation unavailable — no explorer answered");
  }

  const r = receiveStatus(Deno.env.get("BTC_XPUB"));
  if (!r.configured) {
    return await skip("skipped_no_custody", "Receiving not configured (" + r.reason + ")", {
      fee_rate_sat_vb: feeRate,
    });
  }
  const accountPub = r.accountPub;

  // Spendable pool, minus outpoints committed to in-flight withdrawals.
  const utxos = await gatherUtxos(supabase, accountPub);
  const committed = await committedOutpoints(supabase, "00000000-0000-0000-0000-000000000000");
  const spendable = filterUncommittedUtxos(utxos, committed);
  const eligibleCount = spendable.filter((u) => u.value > 0 && u.value <= policy.smallMaxSats).length;

  // Any P2WPKH script sizes the plan identically; index 0 is a valid
  // stand-in for planning, as in the send path's change script.
  const planOrSkip = planConsolidation(
    spendable, policy, feeRate, deriveScript(accountPub, 0, 0),
  );
  if ("skip" in planOrSkip) {
    const status = planOrSkip.skip === "fee_window_closed"
      ? "skipped_fee_window"
      : planOrSkip.skip === "output_below_dust"
        ? "skipped_output_dust"
        : "skipped_min_inputs";
    return await skip(status, `planConsolidation: ${planOrSkip.skip}`, {
      fee_rate_sat_vb: feeRate,
      input_count: eligibleCount,
    });
  }
  const plan: ConsolidationPlan = planOrSkip;

  // The fee comes out of the platform operator's BTC fee income
  // (earliest admin — the settlement rule). Insufficient fee income
  // skips the run; a user never pays for housekeeping.
  const { data: opRows } = await supabase
    .from("user_roles")
    .select("user_id, created_at")
    .eq("role", "admin")
    .order("created_at", { ascending: true })
    .order("user_id", { ascending: true })
    .limit(1);
  const operatorId = opRows?.[0]?.user_id as string | undefined;
  if (!operatorId) return await skip("skipped_fee_unfunded", "No platform operator exists");
  const { data: opWallet } = await supabase
    .from("crypto_wallets")
    .select("balance_sats")
    .eq("user_id", operatorId)
    .eq("asset", "BTC")
    .maybeSingle();
  if (Number(opWallet?.balance_sats ?? 0) < plan.feeSats) {
    return await skip("skipped_fee_unfunded",
      `Operator BTC fee income ${Number(opWallet?.balance_sats ?? 0)} sats < consolidation fee ${plan.feeSats} sats`,
      { fee_rate_sat_vb: feeRate, input_count: plan.inputs.length, fee_sats: plan.feeSats });
  }

  // Signing needs the full custody interlock.
  const c = custody();
  if (!c.configured) {
    return await skip("skipped_no_custody", "Custody not configured (" + c.reason + ")", {
      fee_rate_sat_vb: feeRate, input_count: plan.inputs.length,
    });
  }

  // Output: a fresh chain-0 address from the shared derivation
  // sequence (never a user assignment, never an attempt address —
  // the deposit scanner cannot credit it, and gatherUtxos' scan bound
  // now covers consolidation outputs, so the coin stays spendable).
  const { data: idxData, error: idxErr } = await supabase.rpc("btc_next_derivation_index");
  if (idxErr) return await skip("failed", "Output index allocation failed");
  const outputIndex = Number(idxData);
  const outputAddress = deriveAddress(accountPub, 0, outputIndex);

  const runId = await recordRun("broadcast_unknown", "in flight", {
    fee_rate_sat_vb: feeRate,
    input_count: plan.inputs.length,
    inputs: plan.inputs,
    total_in_sats: plan.totalInSats,
    fee_sats: plan.feeSats,
    output_sats: plan.outputSats,
    output_address: outputAddress,
    output_derivation_index: outputIndex,
  });
  if (!runId) return json(500, { error: "Could not open the consolidation audit row" });

  let built;
  try {
    built = buildConsolidationTx({
      accountPriv: c.accountPriv, accountPub,
      inputs: plan.inputs, feeRateSatVb: feeRate,
      outputChain: 0, outputIndex, expectedFeeSats: plan.feeSats,
    });
    if (built.feeSats !== plan.feeSats) {
      throw new Error("Fee mismatch between consolidation plan and built transaction");
    }
  } catch (e) {
    await supabase.from("btc_consolidation_runs")
      .update({ status: "failed", reason: thrownMessage(e, "build failed"), updated_at: new Date().toISOString() })
      .eq("id", runId);
    return json(200, { consolidated: false, status: "failed", run_id: runId });
  }

  await markPoolUtxosSpent(supabase, plan.inputs);
  const broadcast = await broadcastTx(built.hex, built.txid);
  // Record the txid whatever the outcome (reconciliation + input
  // exclusion), mirroring recordWithdrawalTxid.
  await supabase.from("btc_consolidation_runs")
    .update({ txid: built.txid, updated_at: new Date().toISOString() })
    .eq("id", runId);
  if (broadcast.outcome === "unknown") {
    console.error(
      "CRITICAL: consolidation broadcast outcome unknown — run left 'broadcast_unknown' for reconciliation (fee NOT booked)",
      runId, built.txid, broadcast.detail,
    );
    return json(202, { consolidated: false, status: "broadcast_unknown", run_id: runId, txid: built.txid });
  }

  const { error: bookErr } = await supabase.rpc("btc_record_consolidation", {
    p_run_id: runId,
    p_operator_user_id: operatorId,
    p_txid: built.txid,
    p_fee_sats: built.feeSats,
  });
  if (bookErr) {
    console.error("CRITICAL: consolidation broadcast but fee booking failed", runId, built.txid, bookErr);
    return json(500, {
      consolidated: true, status: "broadcast_unbooked", run_id: runId, txid: built.txid,
    });
  }
  return json(200, {
    consolidated: true, status: "broadcast", run_id: runId,
    txid: built.txid, fee_sats: built.feeSats, input_count: plan.inputs.length,
  });
}

// ── queue_send (P4): queue a withdrawal into the low-fee batch ──────────

/**
 * The batched counterpart of send(): same gates (custody interlock,
 * freeze, limits), same solo coin selection — but instead of building
 * and broadcasting, it RESERVES amount + the solo fee estimate via
 * btc_queue_batched_withdrawal and leaves the row 'queued' for the
 * batcher. The reserved fee is the most the member can ever be
 * charged for this withdrawal: the batch settle refunds whatever the
 * batch didn't use, and any overage above the cap is the platform's.
 * The row's batch_deadline (queue time + the live max-wait setting)
 * is the user-facing "latest by" promise.
 */
async function queueSend(supabase: any, userId: string, body: any) {
  const c = custody();
  if (!c.configured) {
    console.error("btc-onchain queue_send: custody not configured (" + c.reason + ")");
    return json(503, { error: WITHDRAWALS_NOT_CONFIGURED });
  }
  if (await isAccountFrozen(supabase, userId)) {
    return json(403, { error: ACCOUNT_FROZEN_MESSAGE });
  }
  const accountPub = c.accountPub;

  const policy = await batchPolicy(supabase);
  if (!policy.enabled) {
    return json(400, {
      error: "Low-fee batch sending is not available right now — please use Instant send instead.",
    });
  }

  const toAddress = typeof body?.to_address === "string" ? body.to_address.trim() : "";
  const amountSats = Number(body?.amount_sats);
  const idempotencyKey = typeof body?.idempotency_key === "string" ? body.idempotency_key : "";

  if (!toAddress) return json(400, { error: "to_address is required" });
  if (!Number.isInteger(amountSats) || amountSats <= 0) {
    return json(400, { error: "amount_sats must be a positive integer" });
  }
  if (idempotencyKey.length < 8 || idempotencyKey.length > 80) {
    return json(400, { error: "idempotency_key is required (8–80 chars)" });
  }

  let recipient;
  try {
    recipient = validateMainnetAddress(toAddress);
  } catch {
    return json(400, { error: "Invalid mainnet Bitcoin address" });
  }
  const limits = await withdrawalLimits(supabase);
  const operator = await isOperator(supabase, userId);

  // A batch output below the dust limit can never be constructed;
  // refuse here, at request time, not at formation.
  if (amountSats < 546) {
    return json(400, {
      error: `That amount is below the Bitcoin network's dust limit — it could never be sent. Please queue at least ${limits.minOnchainSats} sats.`,
    });
  }

  // Replay of an earlier queue request? Return its recorded state.
  const { data: prior } = await supabase
    .from("btc_withdrawals")
    .select("*")
    .eq("idempotency_key", idempotencyKey)
    .maybeSingle();
  if (prior) {
    if (prior.user_id !== userId || prior.mode !== "batch") {
      return json(409, { error: "Idempotency key already used" });
    }
    if (prior.status === "cancelled") {
      return json(400, { error: "This withdrawal was cancelled" });
    }
    if (prior.status === "failed") {
      return json(400, { error: `This withdrawal already failed: ${prior.error ?? "unknown"}` });
    }
    return json(200, {
      withdrawal_id: prior.id,
      status: prior.status,
      amount_sats: prior.amount_sats,
      reserved_fee_sats: prior.reserved_fee_sats ?? prior.fee_sats,
      fee_share_sats: prior.fee_share_sats,
      txid: prior.txid,
      batch_deadline: prior.batch_deadline,
    });
  }

  // The user's own balance is validated FIRST — before the limits
  // and the pool guard below (ordering fix, 2026-11-08; see send()
  // for the full rationale). Amount-only here: the exact hold is
  // amount + the reserved fee, enforced atomically inside
  // btc_queue_batched_withdrawal, whose refusal is this same
  // "Insufficient BTC balance" message.
  if (amountSats > (await userAvailableSats(supabase, userId))) {
    return json(400, { error: "Insufficient BTC balance" });
  }

  const maxTxSats = limits.maxTxSats;
  const maxDailySats = limits.maxDailySats;
  if (!operator && amountSats < limits.minOnchainSats) {
    return json(400, { error: `Minimum withdrawal is ${limits.minOnchainSats} sats` });
  }
  if (amountSats > maxTxSats) {
    return json(400, { error: `Maximum per-transaction withdrawal is ${maxTxSats} sats` });
  }
  const dayAgo = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
  const sentToday = await sumRecentWithdrawalSats(supabase, userId, dayAgo);
  if (sentToday + amountSats > maxDailySats) {
    return json(400, { error: `Daily withdrawal limit is ${maxDailySats} sats` });
  }

  // The solo estimate the reservation is taken at — the same rate and
  // selection send() would use right now (P3's figure).
  const feeRate = await fetchFeeRateSatVb();
  if (!feeRate) return json(502, { error: "Fee estimation unavailable" });

  const utxos = await gatherUtxos(supabase, accountPub);

  // Pool + platform-velocity guard (btc-core checkWithdrawalGuard):
  // never queue more than the pool actually holds, and never let the
  // platform's committed sends outrun the hot-wallet daily ceiling.
  // The ledger leg stays atomic inside btc_reserve_withdrawal.
  const platformUsed = await sumRecentPlatformWithdrawalSats(supabase, dayAgo);
  const queueGuard = checkWithdrawalGuard({
    amountSats,
    isOperator: operator,
    minSats: limits.minOnchainSats,
    maxTxSats,
    userDailyUsedSats: sentToday,
    maxDailySats,
    platformDailyUsedSats: platformUsed,
    maxPlatformDailySats: limits.maxPlatformDailySats,
    poolSats: poolTotalSats(utxos),
  });
  if (!queueGuard.allowed && queueGuard.refusal === "above_platform_daily_cap") {
    return json(400, {
      error: "The platform's daily Bitcoin withdrawal limit is reached — please try again tomorrow",
    });
  }
  // Cross-rail classification (CEO 2026-11-04; queueing since
  // migration 20261251): a pool refusal where the combined backing
  // covers the send no longer hard-stops — the withdrawal queues in
  // 'awaiting_rebalance' behind a bridge request, exactly like the
  // instant path. True insufficiency stays an honest 409.
  let queueBehindBridge = false;
  let rebalanceSourcePool = 0;
  if (!queueGuard.allowed && queueGuard.refusal === "above_pool_balance") {
    const otherRailPool = await lightningPoolSatsOrNull();
    const code = poolShortfallReason(amountSats, poolTotalSats(utxos), otherRailPool);
    if (code !== "POOL_SHORT_REBALANCE_NEEDED") {
      return json(409, {
        error: "Platform funds are not yet available for withdrawal (awaiting confirmations or insufficient confirmed balance)",
        code,
      });
    }
    queueBehindBridge = true;
    rebalanceSourcePool = otherRailPool ?? 0;
  }
  const changeScript = deriveScript(accountPub, 1, 0);
  const selection = selectCoins(utxos, amountSats, feeRate, recipient.script, changeScript);
  if (!selection && !queueBehindBridge) {
    return json(409, {
      error: "Platform funds are not yet available for withdrawal (awaiting confirmations or insufficient confirmed balance)",
    });
  }
  // When the send queues behind a bridge, a missing selection is
  // expected (the pool is short): the reservation is taken at the
  // upper-bound fee estimate, and the batch settle trues the fee up
  // against the member's actual share exactly as it does today.
  const reservedFeeSats = selection?.feeSats ??
    estimateFeeUpperBound(utxos, feeRate, recipient.script, accountPub);
  const soloVsize = selection
    ? estimateVsize(selection.selected.length, [recipient.script, changeScript])
    : estimateVsize(Math.max(1, utxos.length), [recipient.script, changeScript]);
  const deadline = new Date(Date.now() + policy.maxWaitHours * 3600 * 1000).toISOString();

  const { data: rows, error: queueErr } = await supabase.rpc("btc_queue_batched_withdrawal", {
    p_user_id: userId,
    p_to_address: toAddress,
    p_amount_sats: amountSats,
    p_reserved_fee_sats: reservedFeeSats,
    p_solo_vsize: soloVsize,
    p_idempotency_key: idempotencyKey,
    p_max_daily_sats: maxDailySats,
    p_deadline: deadline,
  });
  if (queueErr) {
    if (queueErr.message?.includes("Idempotency key already used")) {
      return json(409, { error: "Idempotency key already used" });
    }
    return json(400, { error: queueErr.message });
  }
  const row = Array.isArray(rows) ? rows[0] : rows;

  if (queueBehindBridge) {
    // Park the batch member behind the bridge: the batcher claims
    // only 'queued' rows, so this member waits in
    // 'awaiting_rebalance' until the bridge lands (the engine flips
    // it back to 'queued') or the bounded wait refunds it in full.
    const parked = await parkWithdrawalBehindBridge(supabase, {
      userId,
      withdrawalId: row.withdrawal_id,
      shortfallSats: amountSats + reservedFeeSats - poolTotalSats(utxos),
      sourcePoolSats: rebalanceSourcePool,
      failMode: "batch",
    });
    if (!parked.ok) return parked.response;
    return json(202, {
      withdrawal_id: row.withdrawal_id,
      status: "awaiting_rebalance",
      amount_sats: row.amount_sats,
      reserved_fee_sats: row.fee_sats,
      batch_deadline: row.batch_deadline,
      message: AWAITING_REBALANCE_MESSAGE,
    });
  }

  return json(200, {
    withdrawal_id: row.withdrawal_id,
    status: row.status,
    amount_sats: row.amount_sats,
    reserved_fee_sats: row.fee_sats,
    batch_deadline: row.batch_deadline,
  });
}

// ── cancel_batch_send (P4) ────────────────────────────────────────────────

/**
 * Cancel a still-queued batch withdrawal. The RPC refunds the whole
 * reservation (amount + reserved fee) atomically and refuses once
 * the withdrawal has been claimed into a batch — from there it is
 * already on its way and follows the broadcast doctrine instead.
 */
async function cancelBatchSend(supabase: any, userId: string, body: any) {
  const withdrawalId = typeof body?.withdrawal_id === "string" ? body.withdrawal_id : "";
  if (!withdrawalId) return json(400, { error: "withdrawal_id is required" });

  const { data: row } = await supabase
    .from("btc_withdrawals")
    .select("id, user_id, amount_sats, fee_sats")
    .eq("id", withdrawalId)
    .maybeSingle();
  if (!row || row.user_id !== userId) {
    return json(404, { error: "Withdrawal not found" });
  }

  const { data, error } = await supabase.rpc("btc_cancel_batched_withdrawal", {
    p_user_id: userId,
    p_withdrawal_id: withdrawalId,
  });
  if (error) {
    return json(400, { error: thrownMessage(error, "This withdrawal could not be cancelled") });
  }
  return json(200, {
    withdrawal_id: withdrawalId,
    status: "cancelled",
    outcome: data,
    refunded_sats: Number(row.amount_sats) + Number(row.fee_sats),
  });
}

// ── run_batch (P4): the low-fee batcher ───────────────────────────────────

const BATCH_MAX_MEMBERS = 50;

/**
 * Form and broadcast ONE withdrawal batch when the fee window is
 * open (live halfHourFee at/under the batch cap in platform_settings)
 * or the oldest queued withdrawal has waited the hard maximum — then
 * at market. Every invocation that decides anything writes a
 * btc_withdrawal_batches audit row saying what was decided and why
 * (the consolidation duty's standard) — with ONE exception: the
 * routine empty-queue no-op writes nothing (see that call site). Members were reserved at their solo estimates at queue
 * time; at settle each pays a proportional share of the ACTUAL fee
 * (allocateBatchFeeShares), capped at their reserve, and the unused
 * reserve is refunded by btc_settle_withdrawal_batch. A broadcast
 * that is not positively confirmed leaves every member 'batched' with
 * reserves held — never auto-refunded (classifyBroadcastOutcome).
 */
async function runBatch(supabase: any) {
  const recordRun = async (
    status: string,
    reason: string,
    extra: Record<string, unknown> = {},
  ) => {
    const { data, error } = await supabase
      .from("btc_withdrawal_batches")
      .insert({ status, reason, ...extra })
      .select("id")
      .single();
    if (error) console.error("btc-onchain run_batch: audit row failed:", error);
    return data?.id as string | undefined;
  };
  const skip = async (
    status: string,
    reason: string,
    extra: Record<string, unknown> = {},
    record = true,
  ) => {
    const runId = record ? await recordRun(status, reason, extra) : undefined;
    return json(200, { batched: false, status, reason, run_id: runId ?? null });
  };

  const policy = await batchPolicy(supabase);
  if (!policy.enabled) {
    return await skip("skipped_disabled", "Withdrawal batching is switched off in platform settings");
  }

  // One batch in flight at a time.
  const { count: inFlight } = await supabase
    .from("btc_withdrawal_batches")
    .select("id", { count: "exact", head: true })
    .in("status", ["forming", "broadcast_unknown", "broadcast_unsettled"]);
  if ((inFlight ?? 0) > 0) {
    return await skip("skipped_in_flight", "A previous batch is still unresolved");
  }

  const { data: queued } = await supabase
    .from("btc_withdrawals")
    .select("id, created_at")
    .eq("mode", "batch")
    .eq("status", "queued")
    .order("created_at", { ascending: true })
    .limit(BATCH_MAX_MEMBERS);
  if (!queued || queued.length === 0) {
    // The 5-minute batcher cron lands here on almost every run, and
    // this no-op is deliberately NOT audited: one btc_withdrawal_
    // batches row per cron tick is ~288 rows/day of pure noise —
    // 2,588 rows by 2026-11-04 — and counting rows like these is what
    // pushed gatherUtxos' old scan bound past its limit and broke
    // every on-chain send (see planUtxoScan in btc-core and migration
    // 20261249). Every non-routine outcome — a formed batch, a
    // fee-window / in-flight / disabled / no-custody skip, any
    // failure — still writes its audit row; only "nothing was
    // queued" is silent.
    return await skip("skipped_empty", "No queued withdrawals", {}, false);
  }
  const oldestAgeHours =
    (Date.now() - new Date(queued[0].created_at).getTime()) / 3600_000;

  const feeRate = await fetchFeeRateSatVb();
  if (!feeRate) {
    return await skip("failed", "Fee estimation unavailable — no explorer answered", {
      member_count: queued.length,
    });
  }

  const trigger = shouldFormBatch({
    queuedCount: queued.length,
    feeRateSatVb: feeRate,
    batchCapSatVb: policy.capSatVb,
    oldestQueuedAgeHours: oldestAgeHours,
    maxWaitHours: policy.maxWaitHours,
  });
  if (!trigger.form) {
    return await skip(
      "skipped_fee_window",
      `Fee rate ${feeRate} sat/vB is above the batch cap ${policy.capSatVb} and the oldest queued withdrawal is ${oldestAgeHours.toFixed(1)}h old (max wait ${policy.maxWaitHours}h)`,
      { fee_rate_sat_vb: feeRate, member_count: queued.length },
    );
  }

  const c = custody();
  if (!c.configured) {
    return await skip("skipped_no_custody", "Custody not configured (" + c.reason + ")", {
      fee_rate_sat_vb: feeRate, member_count: queued.length,
    });
  }
  const accountPub = c.accountPub;
  const accountPriv = c.accountPriv;

  // Pool pre-check BEFORE claiming: the batch total must be coverable
  // from the spendable pool (committed outpoints excluded), or the
  // queue simply keeps waiting — nobody's reservation is disturbed.
  const paymentsPreview = await supabase
    .from("btc_withdrawals")
    .select("to_address, amount_sats")
    .eq("mode", "batch")
    .eq("status", "queued")
    .order("created_at", { ascending: true })
    .limit(BATCH_MAX_MEMBERS);
  const previewRows = paymentsPreview.data ?? [];
  const previewTotal = previewRows.reduce(
    (s: number, r: any) => s + Number(r.amount_sats), 0,
  );
  const previewScripts = previewRows.map((r: any) => validateMainnetAddress(r.to_address).script);
  const poolUtxos = await gatherUtxos(supabase, accountPub);
  const committedPreview = await committedOutpoints(
    supabase, "00000000-0000-0000-0000-000000000000",
  );
  const spendablePreview = filterUncommittedUtxos(poolUtxos, committedPreview);
  const previewSelection = selectCoinsMulti(
    spendablePreview, previewTotal, feeRate, previewScripts,
    deriveScript(accountPub, 1, 0),
  );
  if (!previewSelection) {
    return await skip(
      "skipped_insufficient_pool",
      "Confirmed pool funds cannot yet cover the queued total plus the batch fee",
      { fee_rate_sat_vb: feeRate, member_count: queued.length },
    );
  }

  // Claim the queue atomically (the RPC re-checks the in-flight guard
  // and takes the formation lock).
  const { data: members, error: claimErr } = await supabase.rpc(
    "btc_claim_withdrawal_batch", { p_max_members: BATCH_MAX_MEMBERS },
  );
  if (claimErr) {
    return await skip("failed", `Batch claim failed: ${thrownMessage(claimErr, "unknown")}`, {
      fee_rate_sat_vb: feeRate, member_count: queued.length,
    });
  }
  if (!members || members.length === 0) {
    return await skip("skipped_empty", "Queue was claimed by another formation first", {
      fee_rate_sat_vb: feeRate,
    });
  }
  const batchId = members[0].batch_id as string;
  const releaseAndSkip = async (reason: string) => {
    const { error: relErr } = await supabase.rpc("btc_release_batch_claim", {
      p_batch_id: batchId,
      p_reason: reason,
    });
    if (relErr) {
      console.error("CRITICAL: batch claim release failed", batchId, reason, relErr);
    }
    return json(200, {
      batched: false, status: "released", reason, run_id: batchId,
    });
  };

  // Re-gather against post-claim state and rebuild the selection for
  // the CLAIMED member set (the queue may have changed under us).
  const totalAmount = members.reduce(
    (s: number, m: any) => s + Number(m.amount_sats), 0,
  );
  const utxos = await gatherUtxos(supabase, accountPub);
  const committed = await committedOutpoints(supabase, "00000000-0000-0000-0000-000000000000");
  const spendable = filterUncommittedUtxos(utxos, committed);
  const memberScripts = members.map((m: any) => validateMainnetAddress(m.to_address).script);
  const selection = selectCoinsMulti(
    spendable, totalAmount, feeRate, memberScripts, deriveScript(accountPub, 1, 0),
  );
  if (!selection) {
    return await releaseAndSkip("Pool selection failed after claim — members returned to the queue");
  }

  const { data: changeIdx, error: changeErr } = await supabase.rpc("btc_next_change_index");
  if (changeErr) {
    return await releaseAndSkip("Change index allocation failed");
  }
  const changeIndex = Number(changeIdx);

  await supabase
    .from("btc_withdrawal_batches")
    .update({
      fee_rate_sat_vb: feeRate,
      forced_by_wait: trigger.forcedByWait,
      total_amount_sats: totalAmount,
      change_index: changeIndex,
      inputs: selection.selected,
      updated_at: new Date().toISOString(),
    })
    .eq("id", batchId);

  let built;
  try {
    built = buildBatchWithdrawalTx({
      accountPriv, accountPub, utxos: spendable,
      payments: members.map((m: any) => ({
        toAddress: m.to_address as string,
        amountSats: Number(m.amount_sats),
      })),
      feeRateSatVb: feeRate,
      changeIndex,
    });
  } catch (e) {
    return await releaseAndSkip(
      `Batch build failed: ${thrownMessage(e, "unknown")} — members returned to the queue`,
    );
  }

  // Pre-broadcast input re-confirmation (the solo path's M1 check):
  // every built input must still be unspent.
  const spentInput = await firstSpentInput(accountPub, selection.selected);
  if (spentInput) {
    return await releaseAndSkip(
      "A batch input was committed elsewhere before broadcast — members returned to the queue",
    );
  }

  await markPoolUtxosSpent(supabase, selection.selected);
  const broadcast = await broadcastTx(built.hex, built.txid);
  if (broadcast.outcome === "unknown") {
    // Reserves stay held; the batch is ops-visible for reconciliation
    // and settles through btc_settle_withdrawal_batch once the true
    // outcome is proven. NEVER auto-refund (see broadcast doctrine).
    const { error: markErr } = await supabase.rpc("btc_mark_batch_broadcast_unknown", {
      p_batch_id: batchId,
      p_txid: built.txid,
      p_reason: broadcast.detail,
    });
    if (markErr) {
      console.error(
        "CRITICAL: batch broadcast unknown AND marking failed", batchId, built.txid, markErr,
      );
    }
    console.error(
      "CRITICAL: batch broadcast outcome unknown — members left 'batched', reserves held (do NOT refund)",
      batchId, built.txid, broadcast.detail,
    );
    return json(202, {
      batched: false, status: "broadcast_unknown", run_id: batchId, txid: built.txid,
    });
  }

  // Positively confirmed on the network: record the txid on batch +
  // members FIRST (so the inputs are excluded from later selections
  // even if settling fails), then settle the fee shares atomically.
  const { error: recErr } = await supabase.rpc("btc_record_batch_txid", {
    p_batch_id: batchId,
    p_txid: built.txid,
  });
  if (recErr) {
    console.error("CRITICAL: could not record batch txid", batchId, built.txid, recErr);
  }

  const allocation = allocateBatchFeeShares(
    members.map((m: any) => ({
      id: m.withdrawal_id as string,
      soloVsize: Number(m.solo_vsize),
      reservedFeeSats: Number(m.fee_sats),
    })),
    built.feeSats,
  );
  const { error: settleErr } = await supabase.rpc("btc_settle_withdrawal_batch", {
    p_batch_id: batchId,
    p_txid: built.txid,
    p_actual_fee_sats: built.feeSats,
    p_shares: allocation.shares.map((s) => ({
      withdrawal_id: s.id,
      share_sats: s.shareSats,
    })),
  });
  if (settleErr) {
    await supabase
      .from("btc_withdrawal_batches")
      .update({
        status: "broadcast_unsettled",
        reason: `Broadcast confirmed but fee settle failed: ${thrownMessage(settleErr, "unknown")}`,
        actual_fee_sats: built.feeSats,
        vsize: built.vsize,
        updated_at: new Date().toISOString(),
      })
      .eq("id", batchId);
    console.error(
      "CRITICAL: batch broadcast but fee settle failed — members stay 'batched' for ops settle",
      batchId, built.txid, settleErr,
    );
    return json(500, {
      batched: true, status: "broadcast_unsettled", run_id: batchId, txid: built.txid,
    });
  }

  await supabase
    .from("btc_withdrawal_batches")
    .update({ vsize: built.vsize, updated_at: new Date().toISOString() })
    .eq("id", batchId);

  return json(200, {
    batched: true,
    status: "broadcast",
    run_id: batchId,
    txid: built.txid,
    member_count: members.length,
    actual_fee_sats: built.feeSats,
    absorbed_sats: allocation.absorbedSats,
    fee_rate_sat_vb: feeRate,
    forced_by_wait: trigger.forcedByWait,
  });
}

// ── send ───────────────────────────────────────────────────────────────────

async function send(supabase: any, userId: string, body: any) {
  // Custody gate FIRST: while custody is not genuinely configured, every
  // withdrawal attempt gets the designed refusal — never a simulation,
  // never a later failure from a half-configured money path. The gate
  // includes the seed⇄xpub interlock (custodyStatus), so the keys used
  // below are guaranteed to control the same wallet.
  const c = custody();
  if (!c.configured) {
    console.error("btc-onchain send: custody not configured (" + c.reason + ")");
    return json(503, { error: WITHDRAWALS_NOT_CONFIGURED });
  }

  // ── Freeze guard: a frozen account cannot withdraw on-chain ──
  // (Receiving stays open; only the send path checks.)
  if (await isAccountFrozen(supabase, userId)) {
    return json(403, { error: ACCOUNT_FROZEN_MESSAGE });
  }
  const accountPriv = c.accountPriv;
  const accountPub = c.accountPub;

  const toAddress = typeof body?.to_address === "string" ? body.to_address.trim() : "";
  const amountSats = Number(body?.amount_sats);
  const idempotencyKey = typeof body?.idempotency_key === "string" ? body.idempotency_key : "";

  if (!toAddress) return json(400, { error: "to_address is required" });
  if (!Number.isInteger(amountSats) || amountSats <= 0) {
    return json(400, { error: "amount_sats must be a positive integer" });
  }
  if (idempotencyKey.length < 8 || idempotencyKey.length > 80) {
    return json(400, { error: "idempotency_key is required (8–80 chars)" });
  }

  let recipient;
  try {
    recipient = validateMainnetAddress(toAddress);
  } catch {
    return json(400, { error: "Invalid mainnet Bitcoin address" });
  }

  // Replay of an earlier request? Return its recorded outcome, never re-send.
  const { data: prior } = await supabase
    .from("btc_withdrawals")
    .select("*")
    .eq("idempotency_key", idempotencyKey)
    .maybeSingle();
  if (prior) {
    if (prior.user_id !== userId) {
      return json(409, { error: "Idempotency key already used" });
    }
    if (prior.status === "broadcast" || prior.status === "confirmed") {
      return json(200, {
        withdrawal_id: prior.id, txid: prior.txid,
        amount_sats: prior.amount_sats, fee_sats: prior.fee_sats,
        status: prior.status,
      });
    }
    if (prior.status === "failed") {
      return json(400, { error: `This withdrawal already failed: ${prior.error ?? "unknown"}` });
    }
    if (prior.status === "awaiting_rebalance") {
      return json(202, {
        status: "awaiting_rebalance",
        withdrawal_id: prior.id,
        amount_sats: prior.amount_sats,
        message: AWAITING_REBALANCE_MESSAGE,
      });
    }
    return json(409, { error: "This withdrawal is already in progress" });
  }

  // The user's own balance is validated FIRST — before the limits
  // and the pool guard below (ordering fix, 2026-11-08, the same
  // defect as the Lightning paths): a user who cannot cover the
  // amount must hear "Insufficient BTC balance", never the
  // platform-pool refusal further down, which blames the platform
  // for the user's own shortfall (and implies a smaller amount
  // would work when ANY amount fails). The check is amount-only
  // here: the exact hold is amount + fee, enforced atomically
  // inside btc_reserve_withdrawal, whose refusal is this same
  // message — so a balance that covers the amount but not
  // amount + fee still resolves at reserve with the
  // insufficient-balance outcome, and no send the balance genuinely
  // covers (amount + its selected fee) is refused here.
  if (amountSats > (await userAvailableSats(supabase, userId))) {
    return json(400, { error: "Insufficient BTC balance" });
  }

  // Limits: operator-configurable on platform_settings (migration
  // 20261250), env fallback. The minimum binds regular users only —
  // the operator keeps small proof sends.
  const limits = await withdrawalLimits(supabase);
  const operator = await isOperator(supabase, userId);
  const maxTxSats = limits.maxTxSats;
  const maxDailySats = limits.maxDailySats;
  if (!operator && amountSats < limits.minOnchainSats) {
    return json(400, { error: `Minimum withdrawal is ${limits.minOnchainSats} sats` });
  }
  if (amountSats > maxTxSats) {
    return json(400, { error: `Maximum per-transaction withdrawal is ${maxTxSats} sats` });
  }
  const dayAgo = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
  const sentToday = await sumRecentWithdrawalSats(supabase, userId, dayAgo);
  if (sentToday + amountSats > maxDailySats) {
    return json(400, { error: `Daily withdrawal limit is ${maxDailySats} sats` });
  }

  // (Keys and the seed⇄xpub interlock were verified by the custody gate
  // at the top of this function — accountPriv/accountPub come from it.)

  // Fee rate from the network (cached, two sources — hard-fail if
  // unavailable; never guess fees).
  const feeRate = await fetchFeeRateSatVb();
  if (!feeRate) return json(502, { error: "Fee estimation unavailable" });

  // Gather confirmed UTXOs across the platform wallet.
  const utxos = await gatherUtxos(supabase, accountPub);

  // Pool + platform-velocity guard (btc-core checkWithdrawalGuard),
  // evaluated BEFORE any reservation: the amount may never exceed
  // the pool the wallet actually holds — even when the user's ledger
  // balance would cover it — and committed sends may never outrun
  // the platform's daily hot-wallet ceiling. The ledger leg and the
  // per-user daily leg stay atomic inside btc_reserve_withdrawal.
  const platformUsed = await sumRecentPlatformWithdrawalSats(supabase, dayAgo);
  const sendGuard = checkWithdrawalGuard({
    amountSats,
    isOperator: operator,
    minSats: limits.minOnchainSats,
    maxTxSats,
    userDailyUsedSats: sentToday,
    maxDailySats,
    platformDailyUsedSats: platformUsed,
    maxPlatformDailySats: limits.maxPlatformDailySats,
    poolSats: poolTotalSats(utxos),
  });
  if (!sendGuard.allowed && sendGuard.refusal === "above_platform_daily_cap") {
    return json(400, {
      error: "The platform's daily Bitcoin withdrawal limit is reached — please try again tomorrow",
    });
  }
  // Coin selection needs a change script for fee sizing only — every
  // BIP84 change script has identical length, so index 0 is a valid
  // stand-in. The real change index is allocated after the reservation,
  // which keeps "one allocated index per withdrawal row" true;
  // gatherUtxos bounds its change scan by the allocator's high-water
  // mark (btc_change_index_high_water), never by row counts.
  const selection = selectCoins(
    utxos, amountSats, feeRate, recipient.script, deriveScript(accountPub, 1, 0),
  );
  if ((!sendGuard.allowed && sendGuard.refusal === "above_pool_balance") || !selection) {
    // Cross-rail classification (CEO 2026-11-04): the machine-readable
    // code distinguishes "this rail is short but combined backing
    // covers it" from true insufficiency. Since migration 20261251
    // the first class no longer hard-stops: the send is reserved and
    // queued in 'awaiting_rebalance' while the platform bridges the
    // shortfall between its pools; the rebalance engine resumes it
    // automatically when the bridge confirms, or refunds it in full
    // when the bounded wait expires. True insufficiency (or the
    // engine's kill switch) stays an honest 409.
    const otherRailPool = await lightningPoolSatsOrNull();
    const poolSats = poolTotalSats(utxos);
    const feeEstimate = selection?.feeSats ??
      estimateFeeUpperBound(utxos, feeRate, recipient.script, accountPub);
    const reason = !selection && sendGuard.allowed
      ? poolShortfallReason(amountSats + feeEstimate, poolSats, otherRailPool)
      : poolShortfallReason(amountSats, poolSats, otherRailPool);
    if (reason === "POOL_SHORT_REBALANCE_NEEDED") {
      return await queueWithdrawalForRebalance(supabase, {
        userId, toAddress, amountSats, feeSats: feeEstimate,
        idempotencyKey, maxDailySats,
        shortfallSats: amountSats + feeEstimate - poolSats,
        sourcePoolSats: otherRailPool ?? 0,
      });
    }
    return json(409, {
      error: "Platform funds are not yet available for withdrawal (awaiting confirmations or insufficient confirmed balance)",
      code: reason,
    });
  }

  // Reserve the user's ledger balance atomically.
  const { data: reserveRows, error: reserveErr } = await supabase.rpc("btc_reserve_withdrawal", {
    p_user_id: userId,
    p_to_address: toAddress,
    p_amount_sats: amountSats,
    p_fee_sats: selection.feeSats,
    p_idempotency_key: idempotencyKey,
    // M1 (P2-15): the cap is enforced inside the reserving
    // transaction, under a per-user advisory lock — this pre-check
    // above and the post-reservation re-check remain as outer layers.
    p_max_daily_sats: maxDailySats,
  });
  if (reserveErr) {
    return json(400, { error: reserveErr.message });
  }
  const withdrawal = Array.isArray(reserveRows) ? reserveRows[0] : reserveRows;
  const withdrawalId = withdrawal.withdrawal_id;

  return (await executeReservedWithdrawal(supabase, {
    userId, withdrawalId, toAddress, amountSats,
    reservedFeeSats: selection.feeSats,
    feeRateSatVb: feeRate, utxos, accountPriv, accountPub,
    maxDailySats, dayAgo, adjustFeeOnMismatch: false,
  })).response;
}

// ── Reserved-withdrawal execution (send + rebalance resume) ──────────────

/**
 * Execute a withdrawal whose reservation already exists (status
 * 'reserved'): change allocation, the M1 concurrency hardening,
 * build + sign, pre-broadcast re-validation, broadcast, finalize.
 * Extracted verbatim from send() (2026-11-04) so the cross-rail
 * rebalancing engine can resume a queued send through the SAME
 * exactly-once path once its bridge lands — no second send
 * implementation exists. `adjustFeeOnMismatch` is the single
 * behavioural delta, and only on the resume path: while a send
 * waited for its bridge the fee rate may have moved, so the
 * reservation's fee is trued up via btc_adjust_withdrawal_fee
 * instead of failing a send the user already waited for.
 */
type ReservedWithdrawalArgs = {
  userId: string;
  withdrawalId: string;
  toAddress: string;
  amountSats: number;
  reservedFeeSats: number;
  feeRateSatVb: number;
  utxos: Utxo[];
  accountPriv: any;
  accountPub: any;
  maxDailySats: number;
  dayAgo: string;
  adjustFeeOnMismatch: boolean;
};
type ReservedWithdrawalResult = {
  outcome: "broadcast" | "verifying" | "failed" | "unrecorded";
  response: Response;
};

/**
 * Refund-on-failure wrapper (audit D1): the inner execution refunds
 * explicitly on every KNOWN pre-broadcast failure, but an unexpected
 * throw (the 2026-11-04 extraction left `recipient` undefined, so
 * every instant send crashed here AFTER reserving) stranded the
 * user's sats in 'reserved' with no refund and a 409 on retry. Any
 * throw before the broadcast attempt is now refunded in full via
 * btc_fail_withdrawal; a throw at/after broadcast is NEVER refunded
 * (the transaction may be on the network) and surfaces as
 * 'verifying' for manual reconciliation.
 */
async function executeReservedWithdrawal(
  supabase: any,
  args: ReservedWithdrawalArgs,
): Promise<ReservedWithdrawalResult> {
  const state = { broadcastAttempted: false };
  try {
    return await executeReservedWithdrawalInner(supabase, args, state);
  } catch (e) {
    if (state.broadcastAttempted) {
      console.error(
        "CRITICAL: reserved withdrawal threw at/after broadcast — left 'reserved' for reconciliation (do NOT refund)",
        args.withdrawalId, e,
      );
      return { outcome: "verifying", response: json(202, {
        error:
          "Your withdrawal was sent to the network but its confirmation is delayed — it is being verified, do not retry",
        withdrawal_id: args.withdrawalId,
        status: "verifying",
      }) };
    }
    console.error(
      "btc-onchain: reserved withdrawal failed before broadcast — refunding",
      args.withdrawalId, e,
    );
    const { error: refundErr } = await supabase.rpc("btc_fail_withdrawal", {
      p_withdrawal_id: args.withdrawalId,
      p_error: thrownMessage(e, "execution failed before broadcast").slice(0, 500),
    });
    if (refundErr) {
      // The reservation could not be released (e.g. the row already
      // left 'reserved'): never claim a refund that did not happen.
      console.error(
        "CRITICAL: pre-broadcast failure AND refund failed — withdrawal needs ops",
        args.withdrawalId, refundErr,
      );
      return { outcome: "unrecorded", response: json(500, {
        error: "Could not complete the withdrawal — support has been notified",
        withdrawal_id: args.withdrawalId,
      }) };
    }
    return { outcome: "failed", response: json(500, {
      error: "Could not complete the withdrawal; your balance was refunded",
    }) };
  }
}

async function executeReservedWithdrawalInner(
  supabase: any,
  args: ReservedWithdrawalArgs,
  state: { broadcastAttempted: boolean },
): Promise<ReservedWithdrawalResult> {
  const {
    userId, withdrawalId, toAddress, amountSats, feeRateSatVb, utxos,
    accountPriv, accountPub, maxDailySats, dayAgo, adjustFeeOnMismatch,
  } = args;
  const feeRate = feeRateSatVb;
  let effectiveFeeSats = args.reservedFeeSats;
  // The recipient script is derived HERE from the reserved row's
  // address — never inherited from a caller's scope. (The verbatim
  // extraction from send() originally referenced send()'s local
  // `recipient`, which does not exist in this function: every
  // instant send threw ReferenceError after reserving. Audit D1.)
  // A row whose address no longer validates fails pre-broadcast and
  // is refunded by the wrapper.
  const recipient = validateMainnetAddress(toAddress);
  // Allocate the change index now that a withdrawal row exists.
  const { data: changeIdx, error: changeErr } = await supabase.rpc("btc_next_change_index");
  if (changeErr) {
    await supabase.rpc("btc_fail_withdrawal", {
      p_withdrawal_id: withdrawalId,
      p_error: "change index allocation failed",
    });
    return { outcome: "failed", response: json(500, { error: "Could not prepare the withdrawal; your balance was refunded" }) };
  }
  const changeIndex = Number(changeIdx);

  // ── Concurrency hardening (audit M1) ─────────────────────────────────
  // Two sends racing through this function share one pooled UTXO set,
  // and both selected coins from the same pre-reservation snapshot.
  // The btc_withdrawals schema records no per-withdrawal input set,
  // so the committed set is reconstructed from what IS recorded: any
  // OTHER withdrawal in 'reserved' (broadcast outcome unresolved) or
  // 'broadcast' carrying a txid has a transaction on the network
  // whose inputs are spoken for. Exclude those outpoints and re-run
  // selection; if the spendable remainder no longer covers the
  // reserved amount at the reserved fee, fail honestly — still
  // pre-broadcast, so btc_fail_withdrawal refunds in full.
  const committed = await committedOutpoints(supabase, withdrawalId);
  const spendableUtxos = filterUncommittedUtxos(utxos, committed);
  const reselection = selectCoins(
    spendableUtxos, amountSats, feeRate, recipient.script, deriveScript(accountPub, 1, 0),
  );
  if (!reselection) {
    await supabase.rpc("btc_fail_withdrawal", {
      p_withdrawal_id: withdrawalId,
      p_error: "coin selection changed after reservation",
    });
    return { outcome: "failed", response: json(500, { error: "Could not prepare the withdrawal; your balance was refunded" }) };
  }
  if (reselection.feeSats !== effectiveFeeSats) {
    // Resume path only (migration 20261251): the fee rate may have
    // moved while the send waited for its bridge — true the
    // reservation up or down to the re-selected fee instead of
    // failing a send the user already waited for. send()'s own
    // race path (adjustFeeOnMismatch = false) keeps the proven
    // fail-on-mismatch behaviour exactly.
    let adjusted = false;
    if (adjustFeeOnMismatch) {
      const { error: adjErr } = await supabase.rpc("btc_adjust_withdrawal_fee", {
        p_withdrawal_id: withdrawalId,
        p_new_fee_sats: reselection.feeSats,
      });
      if (!adjErr) {
        effectiveFeeSats = reselection.feeSats;
        adjusted = true;
      } else {
        console.error("btc-onchain: resume fee adjustment failed", withdrawalId, adjErr);
      }
    }
    if (!adjusted) {
      await supabase.rpc("btc_fail_withdrawal", {
        p_withdrawal_id: withdrawalId,
        p_error: "coin selection changed after reservation",
      });
      return { outcome: "failed", response: json(500, { error: "Could not prepare the withdrawal; your balance was refunded" }) };
    }
  }

  // Build + sign. A build failure here is safe: nothing was broadcast, so
  // the reservation is refunded by btc_fail_withdrawal.
  let built;
  try {
    built = buildWithdrawalTx({
      accountPriv, accountPub, utxos: spendableUtxos,
      toAddress, amountSats, feeRateSatVb: feeRate, changeIndex,
    });
    if (built.feeSats !== effectiveFeeSats) {
      throw new Error("Fee mismatch between selection and built transaction");
    }
  } catch (e) {
    await supabase.rpc("btc_fail_withdrawal", {
      p_withdrawal_id: withdrawalId,
      p_error: e instanceof Error ? e.message : "build failed",
    });
    return { outcome: "failed", response: json(500, { error: "Could not build the withdrawal transaction; your balance was refunded" }) };
  }

  // ── Pre-broadcast re-validation (audit M1), the last free exit ──────
  // (a) Daily-cap re-check. The pre-reservation check ran against a
  // snapshot a concurrent send from the same user could also have
  // passed; this sum counts every 'reserved' row — this withdrawal
  // and any racer's — and a reservation cannot slip between the two
  // racers' re-checks uncounted: reservations precede re-checks, so
  // whoever re-checks with the higher total already on the books
  // fails their own withdrawal and is refunded here, pre-broadcast.
  const sentAfterReserve = await sumRecentWithdrawalSats(supabase, userId, dayAgo);
  if (sentAfterReserve > maxDailySats) {
    await supabase.rpc("btc_fail_withdrawal", {
      p_withdrawal_id: withdrawalId,
      p_error: "daily withdrawal limit exceeded",
    });
    return { outcome: "failed", response: json(400, { error: `Daily withdrawal limit is ${maxDailySats} sats` }) };
  }

  // (b) Input re-confirmation. Every input of the built transaction
  // must still be unspent. If a concurrent withdrawal won the race
  // to broadcast, the shared input disappears from the UTXO set once
  // the indexer sees its transaction; catching that here converts a
  // stuck 'reserved' row into a clean pre-broadcast refund. A lookup
  // failure proves nothing and blocks nothing (the broadcast
  // classification below remains the safety net), so errors are
  // logged and treated as "still unspent".
  const spentInput = await firstSpentInput(accountPub, reselection.selected);
  if (spentInput) {
    console.error(
      "btc-onchain send: built input already spent, refunding before broadcast",
      withdrawalId, spentInput.txid, spentInput.vout,
    );
    await supabase.rpc("btc_fail_withdrawal", {
      p_withdrawal_id: withdrawalId,
      p_error: "input already committed to another withdrawal",
    });
    return { outcome: "failed", response: json(409, {
      error: "Could not complete the withdrawal safely; your balance was refunded — please try again",
    }) };
  }

  // Broadcast. The outcome is classified by the pure policy in btc-core
  // (classifyBroadcastOutcome), which has NO refunding outcome: no
  // network response can prove the transaction was not accepted, so
  // anything short of positive confirmation leaves the withdrawal
  // 'reserved' for a human refund decision (runbook §8). Automatic
  // refunds happen only before this point, where non-broadcast is
  // proven by construction (reserve/build failures above).
  await markPoolUtxosSpent(supabase, reselection.selected);
  // From here on a throw must never auto-refund (wrapper contract).
  state.broadcastAttempted = true;
  const broadcast = await broadcastTx(built.hex, built.txid);
  if (broadcast.outcome === "unknown") {
    // The signed transaction MAY be on the network despite the ambiguous
    // answer. Refunding here is the one unforgivable outcome: if the tx
    // later confirms, the user would hold both the refund and the BTC.
    // Leave the row 'reserved' (no refund, no finalize) and log loudly
    // for manual reconciliation (runbook §8), mirroring the
    // finalize-failure path below. 202, not 5xx: the request was
    // accepted and its verification is ongoing — a failure status would
    // invite a retry, and a retry could pay out twice.
    // Record the txid on the row (status untouched — still
    // 'reserved', still no refund): reconciliation can then find
    // the transaction in the table rather than only in logs, and
    // later sends exclude this transaction's inputs from coin
    // selection via committedOutpoints above.
    await recordWithdrawalTxid(supabase, withdrawalId, built.txid);
    console.error(
      "CRITICAL: broadcast outcome unknown — withdrawal left 'reserved' for reconciliation (do NOT refund)",
      withdrawalId, built.txid, broadcast.detail,
    );
    return { outcome: "verifying", response: json(202, {
      error:
        "Your withdrawal was sent to the network but its confirmation is delayed — it is being verified, do not retry",
      txid: built.txid,
      withdrawal_id: withdrawalId,
      status: "verifying",
    }) };
  }

  const { error: finErr } = await supabase.rpc("btc_finalize_withdrawal", {
    p_withdrawal_id: withdrawalId,
    p_txid: built.txid,
  });
  if (finErr) {
    // The BTC has left the wallet but the ledger row is still 'reserved'.
    // Do NOT refund. Surface loudly for manual reconciliation (runbook §8).
    // Record the txid on the row first (status untouched) so the
    // transaction is findable in the table and its inputs are
    // excluded from later coin selections.
    await recordWithdrawalTxid(supabase, withdrawalId, built.txid);
    console.error("CRITICAL: broadcast succeeded but finalize failed", withdrawalId, built.txid, finErr);
    return { outcome: "unrecorded", response: json(500, {
      error: "Withdrawal broadcast but not yet recorded — support has the txid",
      txid: built.txid,
      withdrawal_id: withdrawalId,
    }) };
  }

  // Activity-feed ledger row (best-effort; btc_withdrawals is authoritative).
  const { error: txErr } = await supabase.from("transactions").insert({
    user_id: userId,
    amount: (amountSats + effectiveFeeSats) / 100_000_000,
    currency: "BTC",
    direction: "outgoing",
    payment_method: "bitcoin_onchain",
    status: "completed",
    description: "Bitcoin withdrawal (on-chain)",
    reference: built.txid,
    category: "btc_withdrawal",
    idempotency_key: `btc-wd:${withdrawalId}`,
    // sats = the row's true total (amount + fee), matching the batch
    // writer's convention (migration 20261253): the amount column is
    // numeric(12,2) BTC and rounds this to 0.00, so history renders
    // from metadata.sats.
    metadata: { type: "withdrawal", txid: built.txid, fee_sats: effectiveFeeSats, sats: amountSats + effectiveFeeSats },
  });
  if (txErr) console.error("Withdrawal ledger row failed:", txErr);

  return { outcome: "broadcast", response: json(200, {
    withdrawal_id: withdrawalId,
    txid: built.txid,
    amount_sats: amountSats,
    fee_sats: effectiveFeeSats,
    status: "broadcast",
  }) };
}


// ── send helpers (audit M1) ──────────────────────────────────────────────

/**
 * Sum of a user's withdrawals in the window across every status that
 * still commits funds ('reserved' included, so a freshly created
 * reservation counts the moment it exists). Used by both the
 * pre-reservation cap check and the pre-broadcast re-check.
 */
async function sumRecentWithdrawalSats(supabase: any, userId: string, sinceIso: string): Promise<number> {
  const { data: recent } = await supabase
    .from("btc_withdrawals")
    .select("amount_sats")
    .eq("user_id", userId)
    .in("status", ["reserved", "broadcast", "confirmed", "queued", "batched"])
    .gte("created_at", sinceIso);
  return (recent ?? []).reduce((s: number, r: any) => s + Number(r.amount_sats), 0);
}

/**
 * Outpoints already committed to OTHER in-flight withdrawals: every
 * 'reserved' (broadcast outcome unresolved), 'broadcast', or 'batched'
 * row that carries a txid has a transaction on the network, and its
 * inputs are spoken for. Batched members carry the batch's txid
 * (written by btc_record_batch_txid) once the batch has broadcast, so
 * the same esplora resolution covers them. The txids are resolved
 * through esplora; a lookup failure is logged and skipped — the UTXO
 * endpoint the caller gathered from is the same provider, and the
 * broadcast classification remains the safety net for anything
 * missed here.
 */
async function committedOutpoints(supabase: any, excludeWithdrawalId: string): Promise<Outpoint[]> {
  const { data: rows } = await supabase
    .from("btc_withdrawals")
    .select("id, txid")
    .in("status", ["reserved", "broadcast", "batched"])
    .not("txid", "is", null)
    .neq("id", excludeWithdrawalId);
  const out: Outpoint[] = [];
  for (const row of rows ?? []) {
    if (!row.txid) continue;
    try {
      const res = await esplora(`/tx/${row.txid}`);
      if (!res.ok) {
        console.error(
          "btc-onchain: could not fetch in-flight withdrawal tx for coin exclusion",
          row.id, row.txid, res.status,
        );
        continue;
      }
      out.push(...spentOutpointsFromTx(await res.json()));
    } catch (e) {
      console.error("btc-onchain: coin exclusion lookup failed", row.id, row.txid, e);
    }
  }
  return out;
}

/**
 * The first of `selected` that esplora no longer lists as an unspent
 * output of its address, or null when all are still unspent. Per-input
 * lookup errors are logged and treated as "still unspent": a failed
 * lookup proves nothing, and the broadcast classification below —
 * never this check — is what guards the money.
 */
async function firstSpentInput(accountPub: any, selected: Utxo[]): Promise<Utxo | null> {
  for (const u of selected) {
    try {
      const address = deriveAddress(accountPub, u.chain, u.index);
      const res = await esplora(`/address/${address}/utxo`);
      if (!res.ok) {
        console.error("btc-onchain: input re-check UTXO fetch failed", address, res.status);
        continue;
      }
      const entries = await res.json();
      const stillUnspent = (entries ?? []).some(
        (e: any) => e.txid === u.txid && Number(e.vout) === u.vout,
      );
      if (!stillUnspent) return u;
    } catch (e) {
      console.error("btc-onchain: input re-check failed", u.txid, u.vout, e);
    }
  }
  return null;
}

/**
 * Best-effort: record a broadcast transaction's txid on its
 * withdrawal row WITHOUT changing the row's status. Only used on
 * paths where the row deliberately stays 'reserved' (unknown
 * broadcast outcome, finalize failure) — the recorded txid lets
 * reconciliation find the transaction in the table instead of only
 * in logs, and lets later sends exclude its inputs via
 * committedOutpoints. A failed write changes nothing about the
 * outcome returned to the user.
 */
async function recordWithdrawalTxid(supabase: any, withdrawalId: string, txid: string): Promise<void> {
  const { error } = await supabase
    .from("btc_withdrawals")
    .update({ txid, updated_at: new Date().toISOString() })
    .eq("id", withdrawalId);
  if (error) {
    console.error("CRITICAL: could not record txid on withdrawal row", withdrawalId, txid, error);
  }
}

/**
 * The pool's confirmed UTXO set (liquidity research step 1): read
 * from the persisted set in Postgres (btc_pool_utxos) while it is
 * fresh — deposit credits and broadcast spend-marks keep it current
 * incrementally — and fall back to a full explorer rescan only when
 * it is stale (btc-core utxoSetStale policy). The persisted set can
 * briefly include inputs committed to an in-flight withdrawal;
 * committedOutpoints + the post-reservation reselection remain the
 * precise net, exactly as they were when every gather was a rescan,
 * and the TTL rescan reconciles any drift.
 */
async function gatherUtxos(supabase: any, accountPub: any): Promise<Utxo[]> {
  const { data: state } = await supabase
    .from("btc_pool_sync_state")
    .select("last_utxo_refresh_at")
    .eq("id", true)
    .maybeSingle();
  const lastMs = state?.last_utxo_refresh_at
    ? Date.parse(state.last_utxo_refresh_at)
    : null;
  if (!utxoSetStale(lastMs, Date.now())) {
    const { data: rows } = await supabase
      .from("btc_pool_utxos")
      .select("txid, vout, value_sats, chain, derivation_index")
      .eq("status", "confirmed");
    return (rows ?? []).map((r: any) => ({
      txid: r.txid as string,
      vout: Number(r.vout),
      value: Number(r.value_sats),
      chain: Number(r.chain) as 0 | 1,
      index: Number(r.derivation_index),
    }));
  }
  // Stale set: rescan the explorers. An explorer outage (429, 5xx,
  // network failure) must never surface as a raw 500 naming the
  // upstream: fall back to the persisted set (stale but spendable —
  // committedOutpoints + post-reservation reselection still net out
  // in-flight inputs), and only fail when there is nothing at all
  // to fall back to, with a sentinel the top-level handler maps to
  // a crafted 503.
  try {
    return await refreshPoolUtxos(supabase, accountPub);
  } catch (e) {
    console.error("btc-onchain: explorer UTXO scan failed, using persisted set:", e);
    const { data: rows } = await supabase
      .from("btc_pool_utxos")
      .select("txid, vout, value_sats, chain, derivation_index")
      .eq("status", "confirmed");
    const persisted = (rows ?? []).map((r: any) => ({
      txid: r.txid as string,
      vout: Number(r.vout),
      value: Number(r.value_sats),
      chain: Number(r.chain) as 0 | 1,
      index: Number(r.derivation_index),
    }));
    if (persisted.length > 0) return persisted;
    throw new Error("UTXO_SCAN_UNAVAILABLE");
  }
}

/** Crafted 503 for an explorer outage with no persisted UTXO set. */
const UTXO_SCAN_UNAVAILABLE_MESSAGE =
  "Bitcoin network data is temporarily unavailable. Please try again in a few minutes — no funds have moved.";

/** Full rescan + persist: upsert what the scan found, retire what it no longer sees, stamp the sync state. Best-effort — the scan result is authoritative for the caller either way. */
async function refreshPoolUtxos(supabase: any, accountPub: any): Promise<Utxo[]> {
  const utxos = await scanPoolUtxos(supabase, accountPub);
  const nowIso = new Date().toISOString();
  try {
    if (utxos.length > 0) {
      const rows = utxos.map((u) => ({
        txid: u.txid,
        vout: u.vout,
        value_sats: u.value,
        chain: u.chain,
        derivation_index: u.index,
        address: deriveAddress(accountPub, u.chain, u.index),
        status: "confirmed",
        updated_at: nowIso,
      }));
      const { error } = await supabase
        .from("btc_pool_utxos")
        .upsert(rows, { onConflict: "txid,vout" });
      if (error) console.error("btc-onchain: pool UTXO persist failed:", error);
    }
    const found = new Set(utxos.map((u) => `${u.txid}:${u.vout}`));
    const { data: existing } = await supabase
      .from("btc_pool_utxos")
      .select("txid, vout")
      .eq("status", "confirmed");
    for (const r of existing ?? []) {
      if (!found.has(`${r.txid}:${r.vout}`)) {
        await supabase
          .from("btc_pool_utxos")
          .update({ status: "spent", updated_at: nowIso })
          .eq("txid", r.txid)
          .eq("vout", r.vout);
      }
    }
    await supabase.from("btc_pool_sync_state").upsert(
      {
        id: true,
        last_utxo_refresh_at: nowIso,
        last_refresh_reason: "full_scan",
        updated_at: nowIso,
      },
      { onConflict: "id" },
    );
  } catch (e) {
    console.error("btc-onchain: pool UTXO persist failed:", e);
  }
  return utxos;
}

/** Incremental insert: a deposit UTXO the moment it is credited. Best-effort. */
async function notePoolUtxo(
  supabase: any,
  u: { txid: string; vout: number; value: number; chain: 0 | 1; index: number; address: string },
): Promise<void> {
  const { error } = await supabase.from("btc_pool_utxos").upsert(
    {
      txid: u.txid,
      vout: u.vout,
      value_sats: u.value,
      chain: u.chain,
      derivation_index: u.index,
      address: u.address,
      status: "confirmed",
      updated_at: new Date().toISOString(),
    },
    { onConflict: "txid,vout" },
  );
  if (error) console.error("btc-onchain: pool UTXO note failed:", error);
}

/** Incremental spend-mark: inputs of a transaction about to broadcast. Best-effort; the TTL rescan reconciles any miss. */
async function markPoolUtxosSpent(supabase: any, inputs: Utxo[]): Promise<void> {
  const nowIso = new Date().toISOString();
  for (const u of inputs) {
    const { error } = await supabase
      .from("btc_pool_utxos")
      .update({ status: "spent", updated_at: nowIso })
      .eq("txid", u.txid)
      .eq("vout", u.vout);
    if (error) console.error("btc-onchain: pool UTXO spend-mark failed:", error);
  }
}

/** The full explorer rescan (the pre-persistence gatherUtxos body). */
async function scanPoolUtxos(supabase: any, accountPub: any): Promise<Utxo[]> {
  const { data: maxRow } = await supabase
    .from("btc_address_assignments")
    .select("derivation_index")
    .order("derivation_index", { ascending: false })
    .limit(1)
    .maybeSingle();
  let maxExternal = maxRow ? Number(maxRow.derivation_index) : -1;

  // Chain-0 indices also come from the SAME sequence for payment-link
  // attempt addresses and consolidation outputs (protection P2b) —
  // their UTXOs are pooled funds too and must stay spendable, so the
  // scan bound covers the highest index any of the three has used.
  const { data: maxAttempt } = await supabase
    .from("payment_link_btc_attempts")
    .select("derivation_index")
    .not("derivation_index", "is", null)
    .order("derivation_index", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (maxAttempt) maxExternal = Math.max(maxExternal, Number(maxAttempt.derivation_index));
  const { data: maxCons } = await supabase
    .from("btc_consolidation_runs")
    .select("output_derivation_index")
    .not("output_derivation_index", "is", null)
    .order("output_derivation_index", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (maxCons) maxExternal = Math.max(maxExternal, Number(maxCons.output_derivation_index));
  // Platform treasury addresses (migration 20261251 — the Coinos
  // bridge destination) draw from the same sequence; their UTXOs are
  // pooled funds and must stay inside the scan bound too.
  const { data: maxPlatform } = await supabase
    .from("btc_platform_addresses")
    .select("derivation_index")
    .order("derivation_index", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (maxPlatform) maxExternal = Math.max(maxExternal, Number(maxPlatform.derivation_index));

  // Change outputs can only live at indices the allocator
  // (btc_change_index_seq, behind btc_next_change_index) has actually
  // handed out — one per solo send and one per FORMED batch — so the
  // scan bound is the allocator's high-water mark, read via
  // btc_change_index_high_water (migration 20261249). The previous
  // bound counted btc_withdrawal_batches ROWS, but that table also
  // holds one audit row per run_batch invocation: the 5-minute
  // batcher cron's never-broadcast `skipped_empty` rows (2,588 by
  // 2026-11-04, zero batches ever formed) pushed the computed bound
  // past MAX_SCAN_ADDRESSES and broke EVERY on-chain send. The plan
  // itself is the pure planUtxoScan policy in btc-core.
  const { data: highWater, error: hwErr } = await supabase
    .rpc("btc_change_index_high_water");
  if (hwErr) throw hwErr;
  const highestChange = highWater === null || highWater === undefined
    ? -1
    : Number(highWater);
  const scan = planUtxoScan({
    highestExternalIndex: maxExternal,
    highestAllocatedChangeIndex: highestChange,
    maxScanAddresses: MAX_SCAN_ADDRESSES,
  });

  const targets: Array<{ chain: 0 | 1; index: number }> = [];
  for (let i = 0; i <= scan.maxExternalIndex; i++) targets.push({ chain: 0, index: i });
  for (let i = 0; i <= scan.maxChangeIndex; i++) targets.push({ chain: 1, index: i });
  if (!scan.withinLimit) {
    throw new Error("Wallet UTXO scan limit reached — see custody runbook (scaling)");
  }

  const utxos: Utxo[] = [];
  const BATCH = 8;
  for (let i = 0; i < targets.length; i += BATCH) {
    const batch = targets.slice(i, i + BATCH);
    const results = await Promise.all(batch.map(async (t) => {
      const address = deriveAddress(accountPub, t.chain, t.index);
      const res = await esplora(`/address/${address}/utxo`);
      if (!res.ok) throw new Error(`Esplora UTXO fetch failed for ${address}: ${res.status}`);
      const entries = await res.json();
      return entries
        .filter((e: any) => e.status?.confirmed && e.value > 0)
        .map((e: any) => ({
          txid: e.txid as string,
          vout: Number(e.vout),
          value: Number(e.value),
          chain: t.chain,
          index: t.index,
        }));
    }));
    for (const r of results) utxos.push(...r);
  }
  return utxos;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Whether the network already holds this exact transaction. */
async function lookupTx(txid: string): Promise<boolean> {
  const res = await esplora(`/tx/${txid}`).catch(() => null);
  return res !== null && res.ok;
}

type BroadcastResult =
  | { outcome: "confirmed" }
  | { outcome: "unknown"; detail: string };

/**
 * Broadcast a signed withdrawal and classify what the network proved.
 *
 * The DECISION — above all, that no network observation may authorise
 * a refund — is the pure classifyBroadcastOutcome policy in btc-core;
 * this function only gathers observations: one POST /tx, then
 * GET /tx/{txid} lookups for OUR txid (never the txid a response
 * happened to name). An UNKNOWN verdict is double-checked with two
 * more lookups a short interval apart (indexing lag is seconds-scale)
 * before it is returned — the lookups hunt for positive confirmation;
 * their absence proves nothing and refunds nothing.
 */
async function broadcastTx(hex: string, expectedTxid: string): Promise<BroadcastResult> {
  let postStatus: number | null = null;
  let postBody = "";
  let postTxid: string | null = null;
  let postError: string | null = null;
  try {
    const res = await esplora("/tx", {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: hex,
    });
    postStatus = res.status;
    const text = await res.text().catch(() => "");
    if (res.ok) {
      postTxid = text.trim() || null;
    } else {
      postBody = text;
    }
  } catch (e) {
    // Timeout / network error: the POST may still have landed.
    postError = e instanceof Error ? e.message : String(e);
  }

  const classify = (lookupFound: boolean): BroadcastClassification =>
    classifyBroadcastOutcome({ postStatus, postBody, postTxid, lookupFound }, expectedTxid);

  // A txid match on the POST settles it without any lookup. Anything
  // else — rejection, timeout, unexpected txid — is checked against
  // the network before it is believed.
  let cls = classify(false);
  let lookupFound = false;
  if (cls.outcome !== "confirmed") {
    lookupFound = await lookupTx(expectedTxid);
    cls = classify(lookupFound);
  }
  if (cls.outcome === "confirmed") return { outcome: "confirmed" };

  // UNKNOWN: bounded double-check — two further lookups ~1.5s apart
  // (~3s total) — before the withdrawal is left reserved for
  // reconciliation. Classification is recomputed from the same POST
  // observation; only the lookup evidence can change the verdict.
  for (let i = 0; i < 2 && !lookupFound; i++) {
    await sleep(1500);
    lookupFound = await lookupTx(expectedTxid);
  }
  cls = classify(lookupFound);
  if (cls.outcome === "confirmed") return { outcome: "confirmed" };
  const postDesc = postStatus === null
    ? `no response (${postError ?? "request failed"})`
    : `HTTP ${postStatus}${postTxid ? ` txid ${postTxid}` : ""}${postBody ? ` ${postBody.slice(0, 200)}` : ""}`;
  return {
    outcome: "unknown",
    detail: `broadcast unconfirmed after re-checks: ${cls.reason}; POST ${postDesc}`,
  };
}
