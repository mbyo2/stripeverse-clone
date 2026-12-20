// usdt-admin: admin/super-admin operations for the custodial USDT
// and USDC (EVM) pools + the unsigned sweep / offline-sign queue. Money release (withdrawal approve/broadcast/confirm) is a
// governance surface: super_admin only, per the 2026-11-19 role split
// (admin = day-to-day monitoring; super_admin = treasury/money
// release). Pool overview is readable by admin + super_admin.
//
// POST { action: "overview" }
// POST { action: "queue" }                       queued withdrawals
// POST { action: "withdrawal", withdrawal_id, transition:
//        approve|reject|broadcast|confirm|fail, tx_hash?, note? }
// POST { action: "set_hot_wallet", asset?, chain, address }
// POST { action: "set_cold_wallet", asset?, chain, address }
// POST { action: "set_fee", asset?, chain, fee_micro }
// POST { action: "update_config", patch: {...} }  USDT + USDC keys
// POST { action: "sweep_list" }
// POST { action: "sweep_create", kind, asset, chain, from_address,
//        to_address, amount_micro, withdrawal_id?, idempotency_key? }
// POST { action: "sweep_approve", sweep_id }     gas estimate+reserve
// POST { action: "sweep_build_unsigned", sweep_id }
// POST { action: "sweep_broadcast", sweep_id, tx_hash }
// POST { action: "sweep_settle", sweep_id }      verify on-chain, settle
// POST { action: "sweep_abandon", sweep_id, transition: fail|cancel|expire }
//
// Signing itself never happens here: the queue builds UNSIGNED txs
// for the CEO to sign offline; broadcast only RECORDS the tx hash,
// and settle verifies the exact transfer on-chain first.

import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { requireAdmin, requireSuperAdmin } from "../_shared/auth.ts";
import { publicErrorMessage, throwRpcError } from "../_shared/public-error.ts";
import { dispatchStablecoinEvent } from "../_shared/developer-webhooks.ts";
import { gasStatus, proofOfReserves } from "../_shared/stablecoin-api.ts";
import {
  baseUnitsToMicro,
  isValidDestination,
  microToBaseUnits,
  usdtChain,
} from "../_shared/usdt-core.ts";
import {
  assessGas,
  buildUnsignedTransferTx,
  erc20TransferCalldata,
  stableChainView,
  unsignedTxCanonical,
  verifyTransferMatch,
  type StablecoinAsset,
} from "../_shared/stablecoin-sweep-core.ts";
import {
  adminClient,
  corsHeaders,
  evmEstimateGas,
  evmFeeData,
  evmNativeBalanceWei,
  evmNonce,
  evmTxReceipt,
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
  "Cannot enable USDC deposits: USDT_EVM_XPUB must be a valid account-level xpub (m/44'/60'/account') first.",
  "Cannot enable USDC withdrawals: at least one USDC chain pool needs a hot wallet address, a non-zero withdraw fee and an observed balance above zero.",
  "USDC on Tron (TRC-20) is not supported",
  "sweep_id required",
  "Sweep gas refusal:",
  "Cannot settle sweep: the broadcast transaction could not be verified on-chain yet. Check the tx hash and retry.",
  "Cannot settle sweep: no exact on-chain transfer matching the approved sweep was found for that tx hash.",
  "Unknown sweep transition.",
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
        const { data: usdc } = await admin.rpc("stable_usdc_overview");
        return json({
          ...data,
          usdc: usdc ?? null,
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
          "id, user_id, asset, chain, to_address, amount_micro, fee_micro, status, pool_covered, tx_hash, created_at",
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
          .select("asset, chain, to_address, amount_micro, tx_hash, status")
          .eq("id", body.withdrawal_id)
          .maybeSingle();
        const view = w
          ? stableChainView(String(w.asset ?? "USDT"), w.chain)
          : null;
        const chain = view?.ok ? view.chain : undefined;
        if (!w || !chain || !w.tx_hash) {
          throw new Error(
            "Cannot confirm: the broadcast transaction could not be verified on-chain yet. Check the tx hash and retry.",
          );
        }
        if (chain.family === "evm") {
          const transfers = await evmTxTransfers(chain, w.tx_hash, chain.contract);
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
          .select("id, user_id, asset, chain, to_address, amount_micro, fee_micro, tx_hash")
          .eq("id", body.withdrawal_id).maybeSingle();
        if (row) {
          await dispatchStablecoinEvent(
            admin, row.user_id,
            data.status === "confirmed"
              ? "stablecoin.withdrawal.confirmed"
              : "stablecoin.withdrawal.failed",
            {
              withdrawal_id: row.id, asset: row.asset, chain: row.chain,
              to_address: row.to_address,
              amount_micro: Number(row.amount_micro), fee_micro: Number(row.fee_micro),
              status: data.status, tx_hash: row.tx_hash ?? null,
            },
            row.id,
          );
        }
      }
      return json(data);
    }

    if (action === "set_hot_wallet" || action === "set_cold_wallet" ||
        action === "set_fee") {
      const asset = String(body?.asset ?? "USDT").trim().toUpperCase();
      if (asset === "USDC") {
        const view = stableChainView("USDC", String(body?.chain ?? ""));
        if (!view.ok) throw new Error(view.error);
        const address = String(body?.address ?? "").trim();
        if (action !== "set_fee" && !isValidDestination(view.chain, address)) {
          throw new Error(action === "set_hot_wallet"
            ? "That hot wallet address is not valid for this network."
            : "That cold wallet address is not valid for this network.");
        }
        const feeMicro = Number(body?.fee_micro ?? 0);
        if (action === "set_fee" &&
            (!Number.isSafeInteger(feeMicro) || feeMicro < 0)) {
          throw new Error("fee_micro must be a non-negative integer (micro-USDT).");
        }
        const { data, error } = await admin.rpc("stable_admin_set_pool", {
          p_admin_id: adminUser.id,
          p_asset: "USDC",
          p_chain: view.chain.id,
          p_hot_wallet_address: action === "set_hot_wallet" ? address : null,
          p_cold_wallet_address: action === "set_cold_wallet" ? address : null,
          p_withdraw_fee_minor: action === "set_fee" ? feeMicro : null,
          p_sweep_threshold_micro: null,
          p_hot_target_micro: null,
        });
        if (error) throwRpcError(error, "Could not update USDC pool.");
        return json(data);
      }
    }

    if (action === "set_hot_wallet") {
      const chain = usdtChain(String(body?.chain ?? ""));
      if (!chain) throw new Error("Unknown network.");
      const address = String(body?.address ?? "").trim();
      if (!isValidDestination(chain, address)) {
        throw new Error(
          "That hot wallet address is not valid for this network.",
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
      // USDC keys live in stable_config, not usdt_config.
      const usdcAllowed = [
        "usdc_deposits_enabled",
        "usdc_withdrawals_enabled",
        "usdc_min_deposit_micro",
        "usdc_min_withdraw_micro",
        "usdc_max_withdraw_micro",
        "usdc_daily_withdraw_limit_micro",
        "usdc_daily_withdraw_count_limit",
        "ack_xpub_and_float",
      ];
      const usdcClean: Record<string, unknown> = {};
      for (const key of usdcAllowed) {
        if (key in patch) usdcClean[key] = patch[key];
      }
      for (const key of usdcAllowed.filter((k) => k.includes("micro") || k.includes("limit"))) {
        const v = usdcClean[key];
        if (v !== undefined && v !== null &&
            (!Number.isSafeInteger(v as number) || (v as number) < 0)) {
          throw new Error(
            `Config values must be non-negative integers (${key}).`,
          );
        }
      }
      for (const key of ["usdc_deposits_enabled", "usdc_withdrawals_enabled"]) {
        if (usdcClean[key] !== undefined &&
            typeof usdcClean[key] !== "boolean") {
          throw new Error(`Config values must be true or false (${key}).`);
        }
      }
      if (usdcClean.usdc_deposits_enabled === true && !evmXpubConfigured()) {
        throw new Error(
          "Cannot enable USDC deposits: USDT_EVM_XPUB must be a valid account-level xpub (m/44'/60'/account') first.",
        );
      }
      if (usdcClean.usdc_withdrawals_enabled === true) {
        const { data: pools } = await admin
          .from("stable_asset_pools")
          .select("chain, hot_wallet_address, observed_minor, withdraw_fee_minor")
          .eq("asset", "USDC");
        const ready = (pools ?? []).some((r: any) =>
          r.hot_wallet_address &&
          Number(r.withdraw_fee_minor) > 0 &&
          Number(r.observed_minor) > 0
        );
        if (!ready) {
          throw new Error(
            "Cannot enable USDC withdrawals: at least one USDC chain pool needs a hot wallet address, a non-zero withdraw fee and an observed balance above zero.",
          );
        }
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
      let usdtResult: unknown = null;
      if (Object.keys(clean).length) {
        const { data, error } = await admin.rpc("usdt_update_config", {
          p_patch: clean,
        });
        if (error) throwRpcError(error, "Could not update config.");
        usdtResult = data;
      }
      let usdcResult: unknown = null;
      if (Object.keys(usdcClean).length) {
        const { data, error } = await admin.rpc("stable_update_config", {
          p_actor_id: adminUser.id,
          p_patch: usdcClean,
        });
        if (error) throwRpcError(error, "Could not update USDC config.");
        usdcResult = data;
      }
      return json(
        usdcResult === null
          ? usdtResult
          : { usdt: usdtResult, stable: usdcResult },
      );
    }


    // ── Offline-sign queue (sweeps + withdrawal signing) ──────────
    // Admin approve -> unsigned tx -> CEO signs OFFLINE -> broadcast
    // hash -> on-chain verify -> settle. No signing here, ever.
    if (action === "sweep_list") {
      const { data } = await admin
        .from("stablecoin_sweeps")
        .select("*")
        .order("created_at", { ascending: false })
        .limit(200);
      return json({ sweeps: data ?? [] });
    }

    if (action === "sweep_create") {
      const amountMicro = Number(body?.amount_micro ?? 0);
      if (!Number.isSafeInteger(amountMicro) || amountMicro <= 0) {
        throw new Error("Config values must be non-negative integers (amount_micro).");
      }
      const { data, error } = await admin.rpc("stable_sweep_create", {
        p_admin_id: adminUser.id,
        p_kind: String(body?.kind ?? ""),
        p_asset: String(body?.asset ?? "USDT"),
        p_chain: String(body?.chain ?? ""),
        p_from_address: String(body?.from_address ?? ""),
        p_to_address: String(body?.to_address ?? ""),
        p_amount_micro: amountMicro,
        p_withdrawal_id: body?.withdrawal_id ?? null,
        p_derivation_index: body?.derivation_index ?? null,
        p_xpub_fingerprint: body?.xpub_fingerprint ?? null,
        p_idempotency_key: body?.idempotency_key ?? null,
        p_note: body?.note ?? null,
      });
      if (error) throwRpcError(error, "Could not queue sweep.");
      return json(data);
    }

    if (action === "sweep_approve" || action === "sweep_build_unsigned" ||
        action === "sweep_broadcast" || action === "sweep_settle" ||
        action === "sweep_abandon") {
      if (!body?.sweep_id) throw new Error("sweep_id required");
      const { data: sweep } = await admin
        .from("stablecoin_sweeps")
        .select("*")
        .eq("id", body.sweep_id)
        .maybeSingle();
      if (!sweep) throw new Error("sweep_id required");
      const view = stableChainView(String(sweep.asset), String(sweep.chain));
      if (!view.ok) throw new Error(view.error);
      const chain = view.chain;
      const weiToNative = (wei: bigint) => {
        const whole = wei / 10n ** 18n;
        const frac = (wei % 10n ** 18n).toString().padStart(18, "0")
          .replace(/0+$/, "");
        return frac ? `${whole}.${frac}` : whole.toString();
      };

      if (action === "sweep_broadcast") {
        const { data, error } = await admin.rpc(
          "stable_sweep_record_broadcast",
          {
            p_admin_id: adminUser.id,
            p_sweep_id: sweep.id,
            p_tx_hash: String(body?.tx_hash ?? ""),
          },
        );
        if (error) throwRpcError(error, "Could not record broadcast.");
        return json(data);
      }

      if (action === "sweep_abandon") {
        const transition = String(body?.transition ?? "");
        if (!["fail", "cancel", "expire"].includes(transition)) {
          throw new Error("Unknown sweep transition.");
        }
        const { data, error } = await admin.rpc("stable_sweep_abandon", {
          p_admin_id: adminUser.id,
          p_sweep_id: sweep.id,
          p_action: transition,
          p_note: body?.note ?? null,
        });
        if (error) throwRpcError(error, "Could not abandon sweep.");
        return json(data);
      }

      if (action === "sweep_settle") {
        if (!sweep.tx_hash) {
          throw new Error(
            "Cannot settle sweep: the broadcast transaction could not be verified on-chain yet. Check the tx hash and retry.",
          );
        }
        const transfers = await evmTxTransfers(chain, sweep.tx_hash, chain.contract);
        const receipt = await evmTxReceipt(chain, sweep.tx_hash);
        if (transfers === null || receipt === null) {
          throw new Error(
            "Cannot settle sweep: the broadcast transaction could not be verified on-chain yet. Check the tx hash and retry.",
          );
        }
        const expectedBase = microToBaseUnits(
          BigInt(sweep.amount_micro),
          chain.decimals,
        );
        const verdict = verifyTransferMatch({
          transfers,
          fromAddress: String(sweep.from_address),
          toAddress: String(sweep.to_address),
          amountBaseUnits: expectedBase,
        });
        if (!verdict.matched || receipt.status === "0x0") {
          throw new Error(
            "Cannot settle sweep: no exact on-chain transfer matching the approved sweep was found for that tx hash.",
          );
        }
        const gasSpentWei = receipt.gasUsed !== null &&
            receipt.effectiveGasPriceWei !== null
          ? receipt.gasUsed * receipt.effectiveGasPriceWei
          : null;
        const { data, error } = await admin.rpc("stable_sweep_settle", {
          p_admin_id: adminUser.id,
          p_sweep_id: sweep.id,
          p_verification: {
            matched: true,
            reason: verdict.reason,
            tx_hash: sweep.tx_hash,
            block_number: receipt.blockNumber,
            amount_base_units: expectedBase.toString(),
            contract: chain.contract,
            verified_by: "usdt-admin",
          },
          p_gas_spent_native: gasSpentWei !== null
            ? weiToNative(gasSpentWei)
            : null,
        });
        if (error) throwRpcError(error, "Could not settle sweep.");
        return json(data);
      }

      // approve + build_unsigned share live gas estimation. A source
      // address with no native gas (fresh deposit address) refuses
      // here: fund gas from hot first, then approve/build.
      const amountMicro = BigInt(sweep.amount_micro);
      const calldata = erc20TransferCalldata(
        String(sweep.to_address),
        microToBaseUnits(amountMicro, chain.decimals),
      );
      const [estimate, fee, nativeBalance] = await Promise.all([
        evmEstimateGas(chain, String(sweep.from_address), chain.contract, calldata),
        evmFeeData(chain),
        evmNativeBalanceWei(chain, String(sweep.from_address)),
      ]);
      const feeCap = chain.id === "bsc"
        ? fee.gasPriceWei
        : fee.maxFeePerGasWei;
      if (estimate === null || feeCap === null) {
        throw new Error(
          "Sweep gas refusal: gas estimation or fee data unavailable for this chain; refusing to queue a transaction that may not be minable.",
        );
      }
      const assessment = assessGas({
        estimateGas: estimate,
        feeCapWei: feeCap,
        nativeBalanceWei: nativeBalance,
        amountMicro,
      });
      if (!assessment.ok) {
        throw new Error(
          `Sweep gas refusal: ${assessment.refusals.join(" ")}`,
        );
      }

      if (action === "sweep_approve") {
        const { data, error } = await admin.rpc("stable_sweep_approve", {
          p_admin_id: adminUser.id,
          p_sweep_id: sweep.id,
          p_estimated_gas_native: weiToNative(assessment.maxGasCostWei),
        });
        if (error) throwRpcError(error, "Could not approve sweep.");
        return json({
          ...data,
          gas_estimate: estimate.toString(),
          gas_limit: assessment.gasLimit.toString(),
          max_gas_cost_wei: assessment.maxGasCostWei.toString(),
        });
      }

      // sweep_build_unsigned
      const nonce = await evmNonce(chain, String(sweep.from_address));
      if (nonce === null) {
        throw new Error(
          "Sweep gas refusal: source nonce could not be read; refusing to build an unsigned transaction.",
        );
      }
      const unsigned = buildUnsignedTransferTx({
        asset: String(sweep.asset) as StablecoinAsset,
        chainId: chain.id,
        fromAddress: String(sweep.from_address),
        toAddress: String(sweep.to_address),
        amountMicro,
        nonce,
        gasLimit: assessment.gasLimit,
        maxFeePerGasWei: fee.maxFeePerGasWei ?? undefined,
        maxPriorityFeePerGasWei: fee.maxPriorityFeePerGasWei ?? undefined,
        gasPriceWei: fee.gasPriceWei ?? undefined,
      });
      const { data, error } = await admin.rpc(
        "stable_sweep_attach_unsigned",
        {
          p_admin_id: adminUser.id,
          p_sweep_id: sweep.id,
          p_unsigned_tx: unsigned,
          p_unsigned_canonical: unsignedTxCanonical(unsigned),
          p_fingerprint: unsigned.fingerprint,
          p_signing_hash: unsigned.signingHash,
          p_nonce: unsigned.nonce,
          p_gas_limit: unsigned.gasLimit,
          p_fee_cap_wei: feeCap.toString(),
          p_expires_at: new Date(Date.now() + 24 * 60 * 60 * 1000)
            .toISOString(),
        },
      );
      if (error) throwRpcError(error, "Could not attach unsigned transaction.");
      return json({
        ...data,
        unsigned_tx: unsigned,
        signing_instructions:
          "Sign signing_hash offline (hardware/air-gapped) with the source address key, broadcast the signed transaction yourself, then record the tx hash with sweep_broadcast. Never enter a seed or private key here.",
      });
    }

    throw new Error("Unknown action.");
  } catch (e) {
    return json(
      { error: publicErrorMessage(e, "USDT admin action failed.", CRAFTED) },
      400,
    );
  }
});
