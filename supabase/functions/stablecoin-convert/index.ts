// stablecoin-convert: persisted-quote convert across
// BTC / USDT / USDC / USD / ZMW (stream B, migration 20261294).
//
// POST { action: "quote",   from_asset, to_asset, amount, idempotency_key }
// POST { action: "execute", quote_id, idempotency_key }
//
// The quote row (rate, fee %, gross/net, expiry, slippage limit) is
// created by stable_create_quote; execution re-fetches the live rate
// for the slippage check and stable_execute_convert re-validates
// expiry, slippage, balances and pool/float backing atomically.
// Convert only ever settles against real pool/float — insufficient
// backing is an honest refusal, never a fake balance.
//
// Ships DISABLED (stable_config.convert_enabled=false): quote and
// execute both answer not_enabled until XPUBs + funded pools/float
// exist and the super_admin enables it. No keys/secrets here.
//
// Auth: user JWT. KYC + not-frozen for execute.

import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { requireAuth } from "../_shared/auth.ts";
import {
  ACCOUNT_FROZEN_MESSAGE,
  assertAccountNotFrozen,
} from "../_shared/account-freeze.ts";
import { publicErrorMessage, throwRpcError } from "../_shared/public-error.ts";
import {
  ASSET_DECIMALS,
  LEDGER_ASSETS,
  type AssetRates,
  type LedgerAsset,
} from "../_shared/stablecoin-ledger-core.ts";
import {
  adminClient,
  assertKycVerified,
  corsHeaders,
  fetchLiveRates,
  json,
} from "../_shared/usdt-server.ts";

const CRAFTED = [
  ACCOUNT_FROZEN_MESSAGE,
  "Identity verification is required",
  "Choose two different assets.",
  "idempotency_key must be a string of at least 8 characters",
  "Unknown action.",
  "Live",
  "No live USD/ZMW",
  "refusing",
  "Amount",
  "supports at most",
  "quote_id required",
];

/** USDC/USD with the same Coinbase+Kraken cross-check as USDT/USD. */
async function fetchUsdcUsd(): Promise<{ price: number; source: string }> {
  const attempts: Array<Promise<{ price: number; source: string } | null>> = [
    (async () => {
      try {
        const res = await fetch(
          "https://api.coinbase.com/v2/prices/USDC-USD/spot",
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
          "https://api.kraken.com/0/public/Ticker?pair=USDCUSD",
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
    throw new Error("Live USDC/USD price unavailable; refusing to guess.");
  }
  if (results.length === 2) {
    const [a, b] = results;
    if (Math.abs(a.price - b.price) / a.price > 0.01) {
      throw new Error("USDC/USD sources diverge; refusing to quote.");
    }
    return { price: (a.price + b.price) / 2, source: "coinbase+kraken" };
  }
  return results[0];
}

async function fetchRates(
  admin: ReturnType<typeof adminClient>,
): Promise<{ rates: AssetRates; asOf: string; source: string }> {
  const [live, usdc] = await Promise.all([
    fetchLiveRates(admin),
    fetchUsdcUsd(),
  ]);
  return {
    rates: {
      BTC: live.btcUsd,
      USDT: live.usdtUsd,
      USDC: usdc.price,
      USD: 1,
      ZMW: 1 / live.usdZmw,
    },
    asOf: live.asOf,
    source: `${live.source} usdc:${usdc.source}`,
  };
}

function parseAmount(asset: LedgerAsset, input: unknown): bigint {
  const decimals = ASSET_DECIMALS[asset];
  const trimmed = String(input ?? "").trim();
  if (!/^\d+(\.\d+)?$/.test(trimmed)) {
    throw new Error("Amount must be a plain positive number.");
  }
  const [whole, fraction = ""] = trimmed.split(".");
  if (fraction.length > decimals) {
    throw new Error(`${asset} supports at most ${decimals} decimal places.`);
  }
  const minor = BigInt(whole) * 10n ** BigInt(decimals) +
    (fraction ? BigInt(fraction.padEnd(decimals, "0")) : 0n);
  if (minor === 0n) throw new Error("Amount must be greater than zero.");
  return minor;
}

function requireIdempotencyKey(body: Record<string, unknown>): string {
  if (typeof body?.idempotency_key !== "string" || body.idempotency_key.length < 8) {
    throw new Error("idempotency_key must be a string of at least 8 characters");
  }
  return body.idempotency_key;
}

/** RPC refusals carry a machine code prefix ("pool_insufficient: …");
 *  users see the sentence, clients can branch on `code`. */
function refusal(e: unknown): { error: string; code: string | null } {
  const raw = publicErrorMessage(e, "Conversion failed.", CRAFTED);
  const m = raw.match(/^([a-z][a-z0-9_]*): (.+)$/);
  return m ? { error: m[2], code: m[1] } : { error: raw, code: null };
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
    // Fail closed on unreadable/disabled config before any rate fetch.
    const { data: config } = await admin
      .from("stable_config")
      .select("convert_enabled, convert_fee_bps, quote_ttl_seconds, max_slippage_bps")
      .eq("id", 1)
      .maybeSingle();
    if (!config?.convert_enabled) {
      return json({
        status: "not_enabled",
        code: "not_enabled",
        error:
          "Convert is not enabled yet. It opens once the stablecoin pools and float are funded so every conversion is backed.",
      }, 409);
    }

    if (action === "quote") {
      const from = String(body?.from_asset ?? "") as LedgerAsset;
      const to = String(body?.to_asset ?? "") as LedgerAsset;
      if (!LEDGER_ASSETS.includes(from) || !LEDGER_ASSETS.includes(to) || from === to) {
        throw new Error("Choose two different assets.");
      }
      const fromMinor = parseAmount(from, body?.amount);
      const idempotencyKey = requireIdempotencyKey(body);
      const { rates, asOf, source } = await fetchRates(admin);
      const rate = rates[from] / rates[to];
      const { data, error } = await admin.rpc("stable_create_quote", {
        p_user_id: user.id,
        p_from_asset: from,
        p_to_asset: to,
        p_from_minor: fromMinor.toString(),
        p_rate: rate,
        p_rate_source: source,
        p_rate_as_of: asOf,
        p_idempotency_key: idempotencyKey,
      });
      if (error) throwRpcError(error, "Conversion failed.");
      return json({ quote: data });
    }

    // execute
    const quoteId = String(body?.quote_id ?? "");
    if (!quoteId) throw new Error("quote_id required");
    const idempotencyKey = requireIdempotencyKey(body);
    await assertAccountNotFrozen(admin, user.id);
    await assertKycVerified(admin, user.id);
    const { data: quote, error: quoteError } = await admin
      .from("stable_quotes")
      .select("from_asset, to_asset")
      .eq("id", quoteId)
      .eq("user_id", user.id)
      .maybeSingle();
    if (quoteError || !quote) {
      return json({ error: "Quote not found.", code: "quote_not_found" }, 404);
    }
    const { rates } = await fetchRates(admin);
    const currentRate = rates[quote.from_asset as LedgerAsset] /
      rates[quote.to_asset as LedgerAsset];
    const { data, error } = await admin.rpc("stable_execute_convert", {
      p_user_id: user.id,
      p_quote_id: quoteId,
      p_current_rate: currentRate,
      p_idempotency_key: idempotencyKey,
    });
    if (error) throwRpcError(error, "Conversion failed.");
    return json({ conversion: data });
  } catch (e) {
    const { error, code } = refusal(e);
    return json({ error, code }, 400);
  }
});
