// usdt-convert: real, atomic convert between BTC / USDT / USD / ZMW
// balances (not quote-only). Rates are resolved live server-side:
// BTC/USD 3-source median index, USDT/USD Coinbase+Kraken cross-check,
// USD/ZMW from stored exchange_rates (live-window resolution, branch
// H truth). The executed rate, source and timestamp are stored on
// usdt_convert_transactions. Pool backing is enforced in the RPC:
// converting into USDT needs observed pool cover, into BTC needs
// treasury float — honest refusal, never a fake balance.
//
// POST { action: "quote", from_asset, to_asset, amount }
// POST { action: "execute", from_asset, to_asset, amount,
//        expected_rate?, idempotency_key }
// Auth: user JWT. KYC + not-frozen for execute.

import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { requireAuth } from "../_shared/auth.ts";
import {
  ACCOUNT_FROZEN_MESSAGE,
  assertAccountNotFrozen,
} from "../_shared/account-freeze.ts";
import { publicErrorMessage, throwRpcError } from "../_shared/public-error.ts";
import { dispatchStablecoinEvent } from "../_shared/developer-webhooks.ts";
import {
  ASSET_DECIMALS,
  type ConvertAsset,
  convertMinor,
  formatAssetMinor,
  parseAssetAmount,
} from "../_shared/usdt-core.ts";
import {
  adminClient,
  assertKycVerified,
  corsHeaders,
  fetchLiveRates,
  json,
  loadUsdtConfig,
} from "../_shared/usdt-server.ts";

const ASSETS: ConvertAsset[] = ["BTC", "USDT", "USD", "ZMW"];
const CRAFTED = [
  ACCOUNT_FROZEN_MESSAGE,
  "Identity verification is required",
  "Choose two different assets.",
  "idempotency_key must be a string of at least 8 characters",
  "Unknown action.",
  "Live",
  "No live USD/ZMW",
  "Price sources",
  "refusing",
  "Amount",
  "supports at most",
  "The rate moved",
  "too small",
];

function parseAssets(body: Record<string, unknown>) {
  const from = String(body?.from_asset ?? "") as ConvertAsset;
  const to = String(body?.to_asset ?? "") as ConvertAsset;
  if (!ASSETS.includes(from) || !ASSETS.includes(to) || from === to) {
    throw new Error("Choose two different assets.");
  }
  const parsed = parseAssetAmount(from, String(body?.amount ?? ""));
  if (!parsed.ok) throw new Error(parsed.error);
  return { from, to, fromMinor: parsed.minor };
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
    const body = await req.json().catch(() => ({}));
    const action = body?.action;
    if (action !== "quote" && action !== "execute") {
      throw new Error("Unknown action.");
    }
    const { from, to, fromMinor } = parseAssets(body);
    const config = await loadUsdtConfig(admin);
    if (!config.convert_enabled) {
      return json({
        status: "not_enabled",
        error:
          "Convert is not enabled yet. It opens once the USDT pool is funded so every conversion is backed.",
      }, 409);
    }
    const rates = await fetchLiveRates(admin);
    const { toMinor, rate } = convertMinor(
      from,
      to,
      fromMinor,
      rates,
      config.convert_spread_bps,
    );
    if (toMinor <= 0n) {
      throw new Error("Amount is too small to convert at the live rate.");
    }
    const quote = {
      from_asset: from,
      to_asset: to,
      from_minor: fromMinor.toString(),
      to_minor: toMinor.toString(),
      from_display: `${formatAssetMinor(from, fromMinor)} ${from}`,
      to_display: `${formatAssetMinor(to, toMinor)} ${to}`,
      rate,
      rate_as_of: rates.asOf,
      rate_source: rates.source,
      spread_bps: config.convert_spread_bps,
      decimals: ASSET_DECIMALS,
    };
    if (action === "quote") return json({ quote });

    if (
      typeof body?.idempotency_key !== "string" ||
      body.idempotency_key.length < 8
    ) {
      throw new Error(
        "idempotency_key must be a string of at least 8 characters",
      );
    }
    // Slippage guard: if the UI showed a rate and live has moved >2%,
    // refuse and let the user re-quote (same rule as currency-convert).
    const expected = Number(body?.expected_rate);
    if (Number.isFinite(expected) && expected > 0) {
      if (Math.abs(rate - expected) / expected > 0.02) {
        throw new Error(
          "The rate moved more than 2% since your quote. Please review the new rate and confirm again.",
        );
      }
    }
    await assertAccountNotFrozen(admin, user.id);
    await assertKycVerified(admin, user.id);
    const { data, error } = await admin.rpc("usdt_execute_convert", {
      p_user_id: user.id,
      p_from_asset: from,
      p_to_asset: to,
      p_from_minor: fromMinor.toString(),
      p_to_minor: toMinor.toString(),
      p_rate: rate,
      p_rate_source: rates.source,
      p_rate_as_of: rates.asOf,
      p_spread_bps: config.convert_spread_bps,
      p_idempotency_key: body.idempotency_key,
    });
    if (error) throwRpcError(error, "Conversion failed.");
    if (data?.id && !data.idempotent_replay) {
      await dispatchStablecoinEvent(admin, user.id, "stablecoin.convert.completed", {
        convert_id: data.id, ...quote, source: "app",
      }, data.id);
    }
    return json({ ...data, quote });
  } catch (e) {
    return json(
      { error: publicErrorMessage(e, "Conversion failed.", CRAFTED) },
      400,
    );
  }
});
