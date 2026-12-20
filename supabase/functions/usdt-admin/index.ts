// usdt-admin: admin/super-admin operations for the custodial USDT
// pool. Money release (withdrawal approve/broadcast/confirm) is a
// governance surface: super_admin only, per the 2026-11-19 role split
// (admin = day-to-day monitoring; super_admin = treasury/money
// release). Pool overview is readable by admin + super_admin.
//
// POST { action: "overview" }
// POST { action: "queue" }                       queued withdrawals
// POST { action: "withdrawal", withdrawal_id, transition:
//        approve|reject|broadcast|confirm|fail, tx_hash?, note? }
// POST { action: "set_hot_wallet", chain, address }
// POST { action: "set_cold_wallet", chain, address }
// POST { action: "set_fee", chain, fee_micro }
// POST { action: "update_config", patch: {...} }
// POST { action: "refresh_pools" }               trigger watcher scan
//
// Signing itself never happens here: broadcast only RECORDS the tx
// hash after the CEO hot-wallet signer has sent it.

import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { requireAdmin, requireSuperAdmin } from "../_shared/auth.ts";
import { publicErrorMessage, throwRpcError } from "../_shared/public-error.ts";
import { dispatchStablecoinEvent } from "../_shared/developer-webhooks.ts";
import { gasStatus, proofOfReserves } from "../_shared/stablecoin-api.ts";
import {
  baseUnitsToMicro,
  isValidDestination,
  usdtChain,
} from "../_shared/usdt-core.ts";
import {
  adminClient,
  corsHeaders,
  evmTxTransfers,
  evmXpubConfigured,
  json,
  tronTxState,
  tronXpubConfigured,
} from "../_shared/usdt-server.ts";

const CRAFTED = [
  "Cannot enable deposits: both USDT_EVM_XPUB and USDT_TRON_XPUB must be valid account-level xpubs (m/44'/coin'/account') first.",
  "Cannot enable withdrawals: at least one chain pool needs a hot wallet address, a non-zero withdraw fee and an observed balance above zero.",
  "Cannot enable convert: the observed USDT pool is empty.",
  "Unknown network.",
  "That hot wallet address is not valid for this network.",
  "That cold wallet address is not valid for this network.",
  "Unknown action.",
  "withdrawal_id and transition required",
  "Cannot confirm: the broadcast transaction could not be verified on-chain yet. Check the tx hash and retry.",
  "Cannot confirm: no matching on-chain transfer to the withdrawal address/amount was found for that tx hash.",
  "Unknown withdrawal transition.",
  "fee_micro must be a non-negative integer",
  "Config values must be",
];

serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }
  const admin = adminClient();
  try {
    const body = await req.json().catch(() => ({}));
    const action = body?.action;

    if (action === "overview" || action === "queue") {
      const auth = await requireAdmin(req, corsHeaders);
      if ("response" in auth && auth.response) return auth.response;
      if (action === "overview") {
        const { data, error } = await admin.rpc("usdt_pool_overview");
        if (error) throwRpcError(error, "Could not load pool overview.");
        const pools = (data?.pools ?? []) as Array<Record<string, unknown>>;
        const num = (v: unknown) => (v == null ? null : Number(v));
        const por = proofOfReserves({
          pools: pools.map((pool) => ({
            chain: String(pool.chain),
            // A pool never observed (observed_at null) is unknown,
            // not a zero balance — coverage stays null until the
            // watcher has actually seen every chain.
            observedMicro: pool.observed_at ? num(pool.observed_balance_micro) : null,
            hotMicro: num(pool.hot_balance_micro),
            unsweptMicro: num(pool.unswept_balance_micro),
            coldMicro: num(pool.cold_balance_micro),
            coldAddress: (pool.cold_wallet_address as string) ?? null,
            hotAddress: (pool.hot_wallet_address as string) ?? null,
            observedAt: (pool.observed_at as string) ?? null,
            gasNative: num(pool.gas_balance_native),
            gasObservedAt: (pool.gas_observed_at as string) ?? null,
          })),
          liabilitiesMicro: Number(data?.total_liabilities_micro ?? 0),
          reservedMicro: Number(data?.total_reserved_micro ?? 0),
          nowMs: Date.now(),
        });
        return json({
          ...data,
          pools: pools.map((pool) => ({
            ...pool,
            gas_status: gasStatus(
              String(pool.chain),
              num(pool.gas_balance_native),
              !!pool.hot_wallet_address,
            ),
          })),
          proof_of_reserves: por,
          configured: {
            evm_xpub: evmXpubConfigured(),
            tron_xpub: tronXpubConfigured(),
          },
        });
      }
      const { data } = await admin
        .from("usdt_withdrawals")
        .select(
          "id, user_id, chain, to_address, amount_micro, fee_micro, status, pool_covered, tx_hash, created_at",
        )
        .in("status", ["queued", "queued_pool", "approved", "broadcast"])
        .order("created_at", { ascending: true })
        .limit(200);
      return json({ withdrawals: data ?? [] });
    }

    // Everything below moves money or changes governance config.
    const auth = await requireSuperAdmin(req, corsHeaders);
    if ("response" in auth && auth.response) return auth.response;
    const adminUser = (auth as { user: { id: string } }).user;

    if (action === "withdrawal") {
      if (!body?.withdrawal_id || !body?.transition) {
        throw new Error("withdrawal_id and transition required");
      }
      if (
        !["approve", "reject", "broadcast", "confirm", "fail"].includes(
          String(body.transition),
        )
      ) {
        throw new Error("Unknown withdrawal transition.");
      }
      if (body.transition === "confirm") {
        // Never settle the ledger on an unverified tx hash: the chain
        // must show this exact transfer (EVM) / a canonical tx (Tron).
        const { data: w } = await admin
          .from("usdt_withdrawals")
          .select("chain, to_address, amount_micro, tx_hash, status")
          .eq("id", body.withdrawal_id)
          .maybeSingle();
        const chain = w ? usdtChain(w.chain) : undefined;
        if (!w || !chain || !w.tx_hash) {
          throw new Error(
            "Cannot confirm: the broadcast transaction could not be verified on-chain yet. Check the tx hash and retry.",
          );
        }
        if (chain.family === "evm") {
          const transfers = await evmTxTransfers(chain, w.tx_hash);
          if (transfers === null) {
            throw new Error(
              "Cannot confirm: the broadcast transaction could not be verified on-chain yet. Check the tx hash and retry.",
            );
          }
          const match = transfers.some((t) =>
            t.to.toLowerCase() === String(w.to_address).toLowerCase() &&
            baseUnitsToMicro(t.baseUnits, chain.decimals) ===
              BigInt(w.amount_micro)
          );
          if (!match) {
            throw new Error(
              "Cannot confirm: no matching on-chain transfer to the withdrawal address/amount was found for that tx hash.",
            );
          }
        } else {
          const state = await tronTxState(w.tx_hash);
          if (state === null) {
            throw new Error(
              "Cannot confirm: the broadcast transaction could not be verified on-chain yet. Check the tx hash and retry.",
            );
          }
          if (!state.exists) {
            throw new Error(
              "Cannot confirm: no matching on-chain transfer to the withdrawal address/amount was found for that tx hash.",
            );
          }
        }
      }
      const { data, error } = await admin.rpc("usdt_admin_withdrawal", {
        p_admin_id: adminUser.id,
        p_withdrawal_id: body.withdrawal_id,
        p_action: body.transition,
        p_tx_hash: body.tx_hash ?? null,
        p_note: body.note ?? null,
      });
      if (error) throwRpcError(error, "Withdrawal transition failed.");
      if (data?.status === "confirmed" || data?.status === "failed" || data?.status === "rejected") {
        const { data: row } = await admin.from("usdt_withdrawals")
          .select("id, user_id, chain, to_address, amount_micro, fee_micro, tx_hash")
          .eq("id", body.withdrawal_id).maybeSingle();
        if (row) {
          await dispatchStablecoinEvent(
            admin, row.user_id,
            data.status === "confirmed"
              ? "stablecoin.withdrawal.confirmed"
              : "stablecoin.withdrawal.failed",
            {
              withdrawal_id: row.id, chain: row.chain, to_address: row.to_address,
              amount_micro: Number(row.amount_micro), fee_micro: Number(row.fee_micro),
              status: data.status, tx_hash: row.tx_hash ?? null,
            },
            row.id,
          );
        }
      }
      return json(data);
    }

    if (action === "set_hot_wallet") {
      const chain = usdtChain(String(body?.chain ?? ""));
      if (!chain) throw new Error("Unknown network.");
      const address = String(body?.address ?? "").trim();
      if (!isValidDestination(chain, address)) {
        throw new Error(
          "That hot wallet address is not valid for this network.",
  "That cold wallet address is not valid for this network.",
        );
      }
      const { data: pool } = await admin
        .from("usdt_pools")
        .select("observed_balance_micro")
        .eq("chain", chain.id)
        .maybeSingle();
      const { data, error } = await admin.rpc("usdt_set_pool_observation", {
        p_chain: chain.id,
        p_hot_wallet_address: address,
        p_observed_balance_micro: pool?.observed_balance_micro ?? 0,
        p_source: "admin-set-hot-wallet",
      });
      if (error) throwRpcError(error, "Could not set hot wallet.");
      return json(data);
    }

    if (action === "set_cold_wallet") {
      const chain = usdtChain(String(body?.chain ?? ""));
      if (!chain) throw new Error("Unknown network.");
      const address = String(body?.address ?? "").trim();
      if (!isValidDestination(chain, address)) {
        throw new Error("That cold wallet address is not valid for this network.");
      }
      const { data: pool } = await admin
        .from("usdt_pools")
        .select("hot_wallet_address, observed_balance_micro, hot_balance_micro, unswept_balance_micro, gas_balance_native")
        .eq("chain", chain.id)
        .maybeSingle();
      const { data, error } = await admin.rpc("usdt_set_pool_observation_v2", {
        p_chain: chain.id,
        p_hot_wallet_address: pool?.hot_wallet_address ?? null,
        p_cold_wallet_address: address,
        p_observed_balance_micro: pool?.observed_balance_micro ?? 0,
        p_hot_balance_micro: pool?.hot_balance_micro ?? null,
        p_unswept_balance_micro: pool?.unswept_balance_micro ?? null,
        // Cold balance is unknown until the watcher observes it.
        p_cold_balance_micro: null,
        p_gas_balance_native: pool?.gas_balance_native ?? null,
        p_source: "admin-set-cold-wallet",
      });
      if (error) throwRpcError(error, "Could not set cold wallet.");
      return json(data);
    }

    if (action === "set_fee") {
      const chain = usdtChain(String(body?.chain ?? ""));
      if (!chain) throw new Error("Unknown network.");
      const feeMicro = Number(body?.fee_micro ?? 0);
      if (!Number.isSafeInteger(feeMicro) || feeMicro < 0) {
        throw new Error("fee_micro must be a non-negative integer (micro-USDT).");
      }
      const { data, error } = await admin.rpc("usdt_set_withdraw_fee", {
        p_chain: chain.id,
        p_fee_micro: feeMicro,
      });
      if (error) throwRpcError(error, "Could not set fee.");
      return json(data);
    }

    if (action === "update_config") {
      const patch = body?.patch ?? {};
      const allowed = [
        "deposits_enabled",
        "withdrawals_enabled",
        "convert_enabled",
        "min_deposit_micro",
        "min_withdraw_micro",
        "max_withdraw_micro",
        "convert_spread_bps",
        "daily_withdraw_limit_micro",
        "daily_withdraw_count_limit",
      ];
      const clean: Record<string, unknown> = {};
      for (const key of allowed) {
        if (key in patch) clean[key] = patch[key];
      }
      // Numeric config must be sane integers; the RPC re-checks
      // ranges and min<=max, this stops floats/strings reaching it.
      for (const key of [
        "min_deposit_micro",
        "min_withdraw_micro",
        "max_withdraw_micro",
        "convert_spread_bps",
        "daily_withdraw_limit_micro",
        "daily_withdraw_count_limit",
      ]) {
        const v = clean[key];
        if (v !== undefined && v !== null &&
            (!Number.isSafeInteger(v as number) || (v as number) < 0)) {
          throw new Error(
            `Config values must be non-negative integers (${key}).`,
          );
        }
      }
      for (const key of [
        "deposits_enabled",
        "withdrawals_enabled",
        "convert_enabled",
      ]) {
        if (clean[key] !== undefined && typeof clean[key] !== "boolean") {
          throw new Error(`Config values must be true or false (${key}).`);
        }
      }
      // Enable-flag preconditions (fat-finger guardrails): flipping a
      // flag on must never outrun the machinery behind it. Turning a
      // flag OFF is always allowed.
      if (clean.deposits_enabled === true && !(evmXpubConfigured() && tronXpubConfigured())) {
        throw new Error(
          "Cannot enable deposits: both USDT_EVM_XPUB and USDT_TRON_XPUB must be valid account-level xpubs (m/44'/coin'/account') first.",
        );
      }
      if (clean.withdrawals_enabled === true || clean.convert_enabled === true) {
        const { data: pools } = await admin
          .from("usdt_pools")
          .select("chain, hot_wallet_address, observed_balance_micro, withdraw_fee_micro");
        const rows = pools ?? [];
        if (clean.withdrawals_enabled === true) {
          const ready = rows.some((r: any) =>
            r.hot_wallet_address &&
            Number(r.withdraw_fee_micro) > 0 &&
            Number(r.observed_balance_micro) > 0
          );
          if (!ready) {
            throw new Error(
              "Cannot enable withdrawals: at least one chain pool needs a hot wallet address, a non-zero withdraw fee and an observed balance above zero.",
            );
          }
        }
        if (clean.convert_enabled === true) {
          const totalObserved = rows.reduce(
            (sum: number, r: any) => sum + Number(r.observed_balance_micro ?? 0), 0,
          );
          if (!(totalObserved > 0)) {
            throw new Error("Cannot enable convert: the observed USDT pool is empty.");
          }
        }
      }
      const { data, error } = await admin.rpc("usdt_update_config", {
        p_patch: clean,
      });
      if (error) throwRpcError(error, "Could not update config.");
      return json(data);
    }

    throw new Error("Unknown action.");
  } catch (e) {
    return json(
      { error: publicErrorMessage(e, "USDT admin action failed.", CRAFTED) },
      400,
    );
  }
});
