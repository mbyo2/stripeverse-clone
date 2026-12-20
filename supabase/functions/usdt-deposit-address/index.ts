// usdt-deposit-address: the signed-in user's custodial USDT deposit
// addresses, derived WATCH-ONLY from XPUB secrets
// (USDT_EVM_XPUB m/44'/60'/0', USDT_TRON_XPUB m/44'/195'/0'; user
// index at 0/<index>). No seed/private key exists on this server.
//
// Honest states, never fake addresses:
//   * xpub secret absent  -> { status: "not_configured" } per family
//   * deposits flag off   -> NO address is derived or returned
//     (status "not_enabled", addresses []). Showing a real address +
//     QR while withdrawals are disabled traps early senders' funds.
//     If funds arrive anyway (address known from before) the watcher
//     still credits them — money that arrived is never ignored
//     because a flag was off.
//
// POST {} (user JWT) ->
//   { config, chains, account: {balance_micro, reserved_micro,
//     available_micro}, families: { evm: {...}, tron: {...} } }

import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { requireAuth } from "../_shared/auth.ts";
import {
  deriveEvmDepositAddress,
  deriveTronDepositAddress,
  validateAccountXpub,
} from "../_shared/usdt-core.ts";
import {
  adminClient,
  chainMeta,
  corsHeaders,
  evmXpubConfigured,
  json,
  loadUsdtConfig,
  tronXpubConfigured,
} from "../_shared/usdt-server.ts";

async function familyAddresses(
  admin: ReturnType<typeof adminClient>,
  userId: string,
  family: "evm" | "tron",
) {
  const xpub = (Deno.env.get(
    family === "evm" ? "USDT_EVM_XPUB" : "USDT_TRON_XPUB",
  ) ?? "").trim();
  let fingerprintId: string;
  try {
    // Absent, garbage, xprv, or wrong-depth xpub all read the same
    // honest way to the user: not configured, no address generated.
    fingerprintId = validateAccountXpub(xpub).fingerprintId;
  } catch {
    return {
      status: "not_configured",
      message:
        "USDT deposits on this network are not configured yet. No address has been generated.",
      addresses: [],
    };
  }
  // Existing assignment first (stable address per user per family).
  const { data: existing } = await admin
    .from("usdt_deposit_addresses")
    .select("chain, address, derivation_index")
    .eq("user_id", userId)
    .eq("family", family)
    .order("chain");
  if (existing?.length) {
    return { status: "ready", addresses: existing };
  }
  // Allocate the next derivation index and derive. The unique
  // constraints make concurrent first-requests safe: the loser gets a
  // conflict and re-reads the winner's assignment.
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

serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }
  const auth = await requireAuth(req, corsHeaders);
  if ("response" in auth && auth.response) return auth.response;
  const user = (auth as { user: { id: string } }).user;
  const admin = adminClient();
  try {
    const config = await loadUsdtConfig(admin);
    const notEnabled = {
      status: "not_enabled",
      message:
        "USDT deposits are not open yet. No deposit address is shown until deposits are enabled — please do not send USDT yet.",
      addresses: [],
    };
    const [evm, tron, account] = await Promise.all([
      config.deposits_enabled ? familyAddresses(admin, user.id, "evm") : Promise.resolve(notEnabled),
      config.deposits_enabled ? familyAddresses(admin, user.id, "tron") : Promise.resolve(notEnabled),
      admin
        .from("usdt_accounts")
        .select("balance_micro, reserved_micro")
        .eq("user_id", user.id)
        .maybeSingle(),
    ]);
    const balance = Number(account.data?.balance_micro ?? 0);
    const reserved = Number(account.data?.reserved_micro ?? 0);
    return json({
      config,
      chains: chainMeta(),
      configured: { evm: evmXpubConfigured(), tron: tronXpubConfigured() },
      account: {
        balance_micro: balance,
        reserved_micro: reserved,
        available_micro: balance - reserved,
      },
      families: { evm, tron },
    });
  } catch (e) {
    console.error("usdt-deposit-address failed", e);
    return json({ error: "Could not load your USDT deposit details." }, 500);
  }
});
