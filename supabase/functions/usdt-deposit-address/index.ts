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
  adminClient,
  chainMeta,
  corsHeaders,
  ensureUsdtDepositAddresses,
  evmXpubConfigured,
  json,
  loadUsdtConfig,
  tronXpubConfigured,
} from "../_shared/usdt-server.ts";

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
      config.deposits_enabled ? ensureUsdtDepositAddresses(admin, user.id, "evm") : Promise.resolve(notEnabled),
      config.deposits_enabled ? ensureUsdtDepositAddresses(admin, user.id, "tron") : Promise.resolve(notEnabled),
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
