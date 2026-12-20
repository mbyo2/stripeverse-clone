// usdt-withdraw: user-facing custodial USDT + USDC (EVM) withdrawals.
// Reserve-first + queued (see migration 20261284): the balance is
// reserved at request time, an admin approves, the CEO hot-wallet
// signer broadcasts, settlement posts on confirmation. When the
// observed pool cannot cover a withdrawal it queues as queued_pool —
// honestly labelled and cancellable — never silently promised.
//
// POST { action: "create", asset?, chain, to_address, amount,
//        idempotency_key }   asset defaults USDT; USDC is EVM-only
// POST { action: "cancel", withdrawal_id }
// POST { action: "list" }
// Auth: user JWT. KYC verified + account not frozen for create.

import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { requireAuth } from "../_shared/auth.ts";
import {
  ACCOUNT_FROZEN_MESSAGE,
  assertAccountNotFrozen,
} from "../_shared/account-freeze.ts";
import { publicErrorMessage, throwRpcError } from "../_shared/public-error.ts";
import { dispatchStablecoinEvent } from "../_shared/developer-webhooks.ts";
import {
  formatMicroUsdt,
  parseUsdtAmount,
} from "../_shared/usdt-core.ts";
import {
  classifyStableDestination,
  stableChainView,
} from "../_shared/stablecoin-sweep-core.ts";
import {
  adminClient,
  assertKycVerified,
  corsHeaders,
  json,
  loadStableConfig,
  loadUsdtConfig,
} from "../_shared/usdt-server.ts";

const CRAFTED = [
  ACCOUNT_FROZEN_MESSAGE,
  "Identity verification is required",
  "Unknown network.",
  "That destination address is not valid for this network.",
  "That is a Tron (TRC-20) address",
  "That is an EVM (0x…) address",
  "That looks like a Bitcoin address",
  "That is the zero address",
  "That is the USDT contract address itself",
  "That is the USDC contract address itself",
  "USDC on Tron (TRC-20) is not supported",
  "Unknown asset.",
  "Enter a destination address.",
  "Maximum withdrawal is",
  "idempotency_key must be a string of at least 8 characters",
  "withdrawal_id required",
  "Unknown action.",
];

serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }
  const auth = await requireAuth(req, corsHeaders);
  if ("response" in auth && auth.response) return auth.response;
  const user = (auth as { user: { id: string } }).user;
  const admin = adminClient();
  try {
    const body = await req.json().catch(() => ({}));
    const action = body?.action;

    if (action === "list") {
      const { data } = await admin
        .from("usdt_withdrawals")
        .select(
          "id, asset, chain, to_address, amount_micro, fee_micro, status, pool_covered, tx_hash, created_at, decided_at, broadcast_at, confirmed_at",
        )
        .eq("user_id", user.id)
        .order("created_at", { ascending: false })
        .limit(50);
      return json({ withdrawals: data ?? [] });
    }

    if (action === "cancel") {
      if (!body?.withdrawal_id) throw new Error("withdrawal_id required");
      const { data, error } = await admin.rpc("usdt_cancel_withdrawal", {
        p_user_id: user.id,
        p_withdrawal_id: body.withdrawal_id,
      });
      if (error) throwRpcError(error, "Could not cancel the withdrawal.");
      return json(data);
    }

    if (action === "create") {
      const asset = String(body?.asset ?? "USDT").trim().toUpperCase();
      if (asset !== "USDT" && asset !== "USDC") {
        throw new Error("Unknown asset.");
      }
      const chainId = String(body?.chain ?? "");
      const view = stableChainView(asset, chainId);
      if (!view.ok) throw new Error(view.error);
      const chain = view.chain;
      const toAddress = String(body?.to_address ?? "").trim();
      const verdict = classifyStableDestination(asset, chainId, toAddress);
      if (!verdict.ok) {
        throw new Error(
          verdict.error ??
            "That destination address is not valid for this network.",
        );
      }
      const parsed = parseUsdtAmount(String(body?.amount ?? ""));
      if (!parsed.ok) throw new Error(parsed.error);
      if (
        typeof body?.idempotency_key !== "string" ||
        body.idempotency_key.length < 8 ||
        body.idempotency_key.length > 128
      ) {
        throw new Error(
          "idempotency_key must be a string of at least 8 characters",
        );
      }
      const config = asset === "USDC"
        ? await (async () => {
          const c = await loadStableConfig(admin);
          return {
            withdrawals_enabled: c.usdc_withdrawals_enabled,
            min_withdraw_micro: c.usdc_min_withdraw_micro,
            max_withdraw_micro: c.usdc_max_withdraw_micro,
          };
        })()
        : await loadUsdtConfig(admin);
      if (!config.withdrawals_enabled) {
        return json({
          status: "not_enabled",
          error:
            `${asset} withdrawals are not enabled yet. Your balance is safe and visible; withdrawals open once the pool is funded.`,
        }, 409);
      }
      if (parsed.micro < BigInt(config.min_withdraw_micro)) {
        throw new Error(
          `Minimum withdrawal is ${formatMicroUsdt(BigInt(config.min_withdraw_micro))} ${asset}.`,
        );
      }
      if (
        config.max_withdraw_micro !== null &&
        parsed.micro > BigInt(config.max_withdraw_micro)
      ) {
        throw new Error(
          `Maximum withdrawal is ${formatMicroUsdt(BigInt(config.max_withdraw_micro))} ${asset}.`,
        );
      }
      await assertAccountNotFrozen(admin, user.id);
      await assertKycVerified(admin, user.id);
      const { data, error } = await admin.rpc("usdt_reserve_withdrawal", {
        p_user_id: user.id,
        p_chain: chain.id,
        p_to_address: toAddress,
        p_amount_micro: parsed.micro.toString(),
        p_idempotency_key: body.idempotency_key,
        p_asset: asset,
      });
      if (error) throwRpcError(error, "Withdrawal could not be queued.");
      if (data?.id && !data.idempotent_replay) {
        await dispatchStablecoinEvent(admin, user.id, "stablecoin.withdrawal.queued", {
          withdrawal_id: data.id, asset, chain: chain.id, to_address: toAddress,
          amount_micro: Number(data.amount_micro), fee_micro: Number(data.fee_micro),
          status: data.status, pool_covered: !!data.pool_covered, source: "app",
        }, data.id);
      }
      return json({
        ...data,
        message: data?.status === "queued_pool"
          ? "Queued. The withdrawal pool on this network is being funded; you can cancel any time before approval for a full refund to your balance."
          : "Queued for approval. You will see the transaction hash here once it is broadcast.",
      });
    }

    throw new Error("Unknown action.");
  } catch (e) {
    return json(
      { error: publicErrorMessage(e, "Withdrawal request failed.", CRAFTED) },
      400,
    );
  }
});
