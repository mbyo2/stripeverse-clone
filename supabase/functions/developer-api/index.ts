// developer-api: the unified public developer API for BMaGlass Pay.
//
// Auth: API key only — header `X-Api-Key: <key>` (or
// `Authorization: Bearer <key>`). Keys live in public.api_keys as
// SHA-256 hashes (created by generate-api-key, shown once, rotated by
// rotate-api-key, revoked by revoke-api-key). Scopes on the key gate
// each route; an empty scope list grants nothing (re-issue the key
// with explicit scopes).
//
// Routing: the resource is the path segment after the function name,
// e.g. POST /functions/v1/developer-api/transfers. A `?resource=`
// query parameter is also accepted (used by the docs playground). An
// optional leading /v1 segment is accepted and ignored, so the
// connector config endpoint answers at both /connector/config and
// /v1/connector/config.
//
// ENVIRONMENTS (CEO-approved design, 2026-11-09): every key belongs
// to exactly one environment, derived ONLY from the key itself —
// never from a request parameter, header or plugin setting.
//   production — keys bmg_live_… (legacy bmp_live_…): real money.
//   sandbox    — keys bmg_sandbox_… (legacy bmp_test_…): mainnet
//                formats, simulated money. Sandbox writes are real
//                API writes against segregated sandbox objects
//                (invoices, payment links, webhooks carry an
//                environment marker and are never listed across
//                environments); a sandbox payment is driven to
//                paid/settled only through the simulate-payment
//                endpoints, which fire the normal webhook flow
//                flagged as sandbox. Sandbox activity never touches
//                a real wallet, ledger or chain. Real-money transfers
//                stay production-only: a sandbox key attempting one
//                answers 403 { error: "test_mode_read_only" }.
// Legacy bmp_test_ keys are sandbox keys under this model: they keep
// working and gain the sandbox simulation flows (an upgrade from the
// historical read-only test mode, which no longer exists).
//
// CONNECTOR CONFIG: GET /connector/config is authenticated by the
// pasted key alone and returns everything a plugin/SDK renders from:
// the environment, the business's country/currency/status, feature
// states (including the Zambia-gated mobile_money feature) and the
// settlement type — never balances, destinations or personal data.
// Gates are re-checked server-side on every money call regardless of
// what any client rendered.
//
// Webhooks: developers register endpoints (POST /webhooks, stamped
// with the registering key's environment; sandbox events only reach
// sandbox endpoints); the signing secret is returned exactly once.
// Events that really occur today:
//   transaction.completed — a production API transfer settled
//   payment_link.created  — an API payment link was created
//   payment_link.paid     — a payment link was paid (production:
//                           the payment-link-checkout settlement path;
//                           sandbox: the simulate-payment endpoint)
//   invoice.created       — an API invoice was created
//   invoice.paid          — a sandbox invoice was simulated to paid
//   mobile_money.collection.completed
//                         — a mobile-money collection created via
//                           this API settled (announced exactly once,
//                           when the create or a status poll through
//                           this API observes the settlement)
//   stablecoin.deposit.credited    — watcher credited a deposit
//   stablecoin.withdrawal.queued   — withdrawal reserved + queued
//   stablecoin.withdrawal.confirmed / .failed — admin outcome
//   stablecoin.convert.completed   — atomic convert executed
//   webhook.test          — sent by POST /webhooks/{id}/test
//
// Stablecoins (stream F, 2026-12-20): custodial USDT only (no USDC
// balance exists). Scopes stablecoins:read/deposit/convert/withdraw
// are never in the default key set; convert/withdraw are warned
// money scopes like transfers:write. Sandbox keys get simulated-
// empty reads and 403 on every money move / deposit address — the
// real pool is production-only. Production answers the honest gate
// (not_configured / not_enabled, HTTP 409) until xpubs + pool +
// usdt_config flags are in place; no address or balance is invented.
// Withdrawals queue for admin approval + CEO hot-wallet signing,
// exactly like the app — an API key can never broadcast.
// Deliveries are signed HMAC-SHA256 over `<t>.<body>` (header
// X-BMaGlass-Signature: t=<unix>,v1=<hex>; receivers reject t outside
// a 5-minute window) and every attempt is logged
// in public.developer_webhook_deliveries. The dispatcher itself lives
// in ../_shared/developer-webhooks.ts so every emitter signs, filters
// subscriptions and logs identically.
//
// Fee-bearer (2026-10-26): who funds the payment-link platform fee —
// the seller or the buyer — is the merchant's account setting in
// BMaGlass Pay (dashboard Settings → Payment), exposed read-only here
// as GET /settings so a connected plugin/SDK learns it from the
// merchant's key instead of asking again. Link create accepts an
// optional per-link fee_payer; when omitted it resolves from that
// account default. Plugins get NO fee-bearer setting of their own —
// they inherit. Link responses carry the resolved fee_payer plus the
// computed fee_amount / buyer_total / seller_receives (shared
// _shared/fee-math.ts — the same rule settlement charges), and
// settlement is enforced server-side from the link's stored value.

import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.119.0";
import {
  dispatchEvent,
  dispatchStablecoinEvent,
  KNOWN_DEVELOPER_EVENTS,
} from "../_shared/developer-webhooks.ts";
import { stablecoinGate, type StablecoinGateFacts } from "../_shared/stablecoin-api.ts";
import {
  ASSET_DECIMALS,
  type ConvertAsset,
  convertMinor,
  formatAssetMinor,
  formatMicroUsdt,
  isValidDestination,
  parseAssetAmount,
  parseUsdtAmount,
  usdtChain,
} from "../_shared/usdt-core.ts";
import {
  assertKycVerified,
  chainMeta,
  ensureUsdtDepositAddresses,
  evmXpubConfigured,
  fetchLiveRates,
  loadUsdtConfig,
  tronXpubConfigured,
} from "../_shared/usdt-server.ts";
import { publicErrorMessage, throwRpcError } from "../_shared/public-error.ts";
import { notifyMerchantMomoOutcome } from "../_shared/merchant-webhooks.ts";
import { linkFeeRateForMethod, paymentLinkAmounts, type FeePayer } from "../_shared/fee-math.ts";
import {
  buildConnectorConfig,
  countryToIso,
  isApiKeyShape,
  modeToEnvironment,
  type BusinessFacts,
  type Environment,
} from "../_shared/connector-config.ts";
import { validateFiatAmount } from "../_shared/fiat-amount.ts";
import { assertSafeWebhookUrl } from "../_shared/url-guard.ts";
import { withinLimit } from "../_shared/rate-limit.ts";
import {
  MOMO_NOT_CONFIGURED_MESSAGE,
  detectOperator,
  generateCollectionReference,
  isValidZmPhone,
  platformChargeFor,
} from "../_shared/momo-rail.ts";
import {
  loadConnection,
  refreshCollectionFromRail,
  startCollection,
} from "../_shared/momo-rail-server.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-api-key, idempotency-key",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
};

const KNOWN_EVENTS = KNOWN_DEVELOPER_EVENTS;

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}
function err(status: number, code: string, message: string) {
  return json(status, { error: code, message });
}
async function sha256Hex(input: string): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return Array.from(new Uint8Array(hash)).map((b) => b.toString(16).padStart(2, "0")).join("");
}
function admin() {
  return createClient(Deno.env.get("SUPABASE_URL") ?? "", Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "", {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

interface ApiKeyRow {
  id: string; user_id: string; key_prefix: string; scopes: string[];
  is_active: boolean; expires_at: string | null; mode: string | null;
}

async function authenticate(req: Request, db: any): Promise<ApiKeyRow | Response> {
  const raw = req.headers.get("x-api-key") ||
    (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  if (!raw || !isApiKeyShape(raw)) {
    return authFail(db, req, 401, "invalid_api_key", "Send your API key in the X-Api-Key header (bmg_live_…, bmg_sandbox_…, or a legacy bmp_ key).");
  }
  const hash = await sha256Hex(raw);
  const { data, error } = await db.from("api_keys").select("*").eq("key_hash", hash).maybeSingle();
  if (error || !data) return authFail(db, req, 401, "invalid_api_key", "That API key was not recognised.");
  if (!data.is_active) return authFail(db, req, 401, "api_key_revoked", "That API key has been revoked.");
  if (data.expires_at && new Date(data.expires_at).getTime() < Date.now()) {
    return authFail(db, req, 401, "api_key_expired", "That API key has expired.");
  }
  await db.from("api_keys").update({ last_used_at: new Date().toISOString() }).eq("id", data.id);
  return data as ApiKeyRow;
}

// Workstream E (security audit 2026-11-15): failed API-key
// authentications were never throttled — live-proven 30/30 invalid-key
// calls in 27s, 0x429, each costing a SHA-256 + DB lookup. The per-key
// 600/hr limiter below only counts calls AFTER a key authenticates, so
// it cannot see this path.
//
// Corrected same day: the first attempt keyed failures per source IP,
// but x-forwarded-for[0] at the Supabase edge is a rotating Cloudflare
// address (one flood produced ~20 distinct 104.29.x.x identifiers), so
// a per-IP bucket never fills. Failed attempts are therefore throttled
// on a GLOBAL bucket (30/min). A legitimate client that mistypes a key
// is unaffected unless an attack is actively running — and a correct
// key never touches this path at all. Fail-open on limiter error.
// (A distributed flood still needs gateway-level controls, a CEO call.)
async function authFail(db: any, req: Request, status: number, code: string, message: string): Promise<Response> {
  const ok = await withinLimit(db, "global", "developer_api_auth_fail", 30, 1);
  if (!ok) {
    return err(429, "rate_limited", "Too many failed authentication attempts. Please wait a moment and try again.");
  }
  return err(status, code, message);
}

function modeOf(key: ApiKeyRow): "test" | "live" {
  if (key.mode === "live" || key.mode === "test") return key.mode;
  return key.key_prefix.includes("live") ? "live" : "test";
}
/** The public environment name, derived only from the key record. */
function envOf(key: ApiKeyRow): Environment {
  return modeToEnvironment(modeOf(key), key.key_prefix);
}
function scopesOf(key: ApiKeyRow): string[] {
  // An empty/missing scope list grants NOTHING. It used to mean the
  // legacy read set (wallets/transactions/payment_links/bitcoin),
  // which turned a malformed mint (scopes: [123] -> []) into read
  // access to real balances. Minting now rejects malformed scopes
  // whole (sanitizeScopes), and any pre-existing empty-scope key
  // must be re-issued with explicit scopes.
  return Array.isArray(key.scopes) ? key.scopes : [];
}
function requireScope(key: ApiKeyRow, scope: string): Response | null {
  const held = scopesOf(key);
  // "webhooks:manage" is the legacy umbrella scope issued to keys
  // before the read/write split (it is still in the default set):
  // it grants both webhook reads and writes.
  if (scope.startsWith("webhooks:") && held.includes("webhooks:manage")) return null;
  if (!held.includes(scope)) {
    return err(403, "insufficient_scope", `This key does not have the ${scope} scope.`);
  }
  return null;
}
/** Sandbox keys never read production money data. Read surfaces that
 *  have no sandbox object store (wallets, transactions, bitcoin)
 *  answer with the simulated empty shape instead of real rows. */
function isSandbox(key: ApiKeyRow): boolean {
  return modeOf(key) === "test";
}
function requireLive(key: ApiKeyRow): Response | null {
  if (modeOf(key) === "test") {
    return err(403, "test_mode_read_only",
      "Sandbox keys can't move real money. In the sandbox, payments settle through invoice or payment-link simulation; use a production key for real transfers.");
  }
  return null;
}

// ── Idempotency for API creates ──────────────────────────────────────
// Payment links and invoices had no dedupe: a client that retried a
// create after a 503 (CEO decision 2026-11-15: SDKs retry transient
// 502/503/504) would mint a second object. The SDKs send one
// Idempotency-Key per logical create (auto-generated UUID when the
// caller supplies none); the server honours the header (or
// body.idempotency_key) and replays the original row instead of
// creating again. Scoped to (user_id, environment, key) — the same
// scoping as every other developer-API object — and backstopped by a
// partial unique index (migration 20261272), so a concurrent
// double-submit trips 23505 and the handler returns the winning row.
function readIdempotencyKey(req: Request, body: any): string | Response | null {
  const raw = req.headers.get("idempotency-key") ||
    (typeof body?.idempotency_key === "string" ? body.idempotency_key : null);
  if (!raw) return null;
  if (raw.length < 8 || raw.length > 128) {
    return err(400, "invalid_request", "idempotency_key must be between 8 and 128 characters.");
  }
  return raw;
}

// ── Business facts: the authoritative record every gate reads ──────
// (merchant_accounts + the profile freeze flag). Re-loaded at call
// time on every money-creating route — never cached from a config
// fetch, never trusted from the client.
// deno-lint-ignore no-explicit-any
async function businessFacts(db: any, userId: string, environment: Environment): Promise<BusinessFacts> {
  const [{ data: merchant }, { data: profile }, { data: momoConnection }, usdtConfig] = await Promise.all([
    db.from("merchant_accounts")
      .select("business_name, address, status, mobile_money_enabled, momo_fee_bearer")
      .eq("user_id", userId).maybeSingle(),
    db.from("profiles").select("first_name, last_name, is_frozen").eq("id", userId).maybeSingle(),
    // The connection is PER ENVIRONMENT: a sandbox connection must
    // not make a production key's config claim mobile money is
    // connected (or the reverse) — the merchant connects each
    // environment separately, and the config tells the truth for
    // THIS key's environment only.
    db.from("merchant_momo_connections")
      .select("id").eq("user_id", userId).eq("status", "connected")
      .eq("environment", environment)
      .limit(1).maybeSingle(),
    loadUsdtConfig(db),
  ]);
  const profileName = [profile?.first_name, profile?.last_name].filter(Boolean).join(" ").trim();
  return {
    hasBusinessRecord: !!merchant,
    displayName: merchant?.business_name ?? (profileName || null),
    // deno-lint-ignore no-explicit-any
    countryIso: countryToIso((merchant?.address as any)?.country),
    businessStatus: merchant ? (merchant.status ?? "pending") : "not_set_up",
    frozen: !!profile?.is_frozen,
    mobileMoneyToggleOn: !!merchant?.mobile_money_enabled,
    mobileMoneyConnected: !!momoConnection,
    feeBearer: merchant?.momo_fee_bearer === "buyer" ? "buyer" : "seller",
    stablecoins: {
      depositsEnabled: !!usdtConfig.deposits_enabled,
      withdrawalsEnabled: !!usdtConfig.withdrawals_enabled,
      convertEnabled: !!usdtConfig.convert_enabled,
      evmConfigured: evmXpubConfigured(),
      tronConfigured: tronXpubConfigured(),
    },
  };
}

// deno-lint-ignore no-explicit-any
async function frozenGuard(db: any, userId: string): Promise<Response | null> {
  const { data } = await db.from("profiles").select("is_frozen").eq("id", userId).maybeSingle();
  if (data?.is_frozen) {
    return err(403, "business_inactive",
      "This account is frozen, so it can't take payments right now. Please contact support to restore it.");
  }
  return null;
}

// ── Mobile money collections (the merchant's own connected account) ──
// Connector-created collections run through the SAME rail path as the
// first-party flow: _shared/momo-rail-server.ts (ledger-first begin →
// rail call → shared refresh/settle funnel). The ledger's source enum
// is 'direct' | 'payment_link', so API rows are written as 'direct'
// and told apart by their idempotency key, namespaced per merchant:
//   api:<userId>:<the merchant's own reference>
// The namespace matters twice over: the ledger's idempotency key is
// globally unique, so the merchant id prevents cross-merchant
// collisions, and the prefix is how merchant statements (and this
// API's status lookup by merchant reference) recognise connector
// collections. The status route accepts either the platform
// reference (BMG-…) or the merchant's own reference.
const MOMO_COLLECTION_EVENT = "mobile_money.collection.completed";
const MOMO_COLUMNS =
  "id, reference, idempotency_key, transaction_id, wallet_id, amount, base_amount, currency, operator, phone, status, failure_reason, environment, settled_at, created_at";

// deno-lint-ignore no-explicit-any
function momoMerchantReference(row: any, userId: string): string | null {
  const prefix = `api:${userId}:`;
  const key = row?.idempotency_key;
  if (typeof key !== "string" || !key.startsWith(prefix)) return null;
  const rest = key.slice(prefix.length);
  // The default key embeds the platform reference itself — that is
  // "no merchant reference was supplied", not a merchant reference.
  return rest === row.reference ? null : rest;
}

// deno-lint-ignore no-explicit-any
function momoCollectionOut(row: any, userId: string, walletBalance: number | null) {
  // amount is the total the buyer is charged; base_amount is the
  // product amount the 1% service charge is computed on. They are
  // equal in seller mode; in buyer mode amount = base + charge and
  // the seller receives exactly base_amount. fee_bearer is derived
  // from the row itself so the output can never disagree with the
  // ledger that settled it.
  const baseAmount = row.base_amount != null ? Number(row.base_amount) : Number(row.amount);
  const feeBearer = Number(row.amount) > baseAmount ? "buyer" : "seller";
  return {
    reference: row.reference,
    merchant_reference: momoMerchantReference(row, userId),
    collection_id: row.id,
    transaction_id: row.transaction_id ?? null,
    amount: Number(row.amount),
    base_amount: baseAmount,
    service_charge: platformChargeFor(baseAmount),
    fee_bearer: feeBearer,
    currency: row.currency,
    operator: row.operator,
    phone: row.phone,
    status: row.status,
    failure_reason: row.status === "failed" ? (row.failure_reason ?? null) : null,
    environment: row.environment,
    livemode: row.environment === "production",
    wallet_balance: walletBalance,
    settled_at: row.settled_at ?? null,
    created_at: row.created_at,
  };
}

/**
 * Announce a settled connector collection exactly once
 * (mobile_money.collection.completed), claimed on the settlement's
 * ledger transaction id in developer_event_dispatches — the
 * transaction.completed pattern. Dispatched only to webhook
 * endpoints registered in the collection's own environment.
 * Settlements that land through the rail webhook / requery poller
 * are announced when the connector next polls the collection's
 * status through this API (the settle funnel itself is shared with
 * the first-party flow and stays untouched).
 */
// deno-lint-ignore no-explicit-any
async function dispatchMomoCollectionSettled(db: any, userId: string, row: any): Promise<void> {
  const txId = row?.transaction_id;
  if (!txId || row.status !== "successful") return;
  let claimed = true;
  const { error: claimError } = await db
    .from("developer_event_dispatches")
    .insert({ event_key: `${MOMO_COLLECTION_EVENT}:${txId}`, user_id: userId });
  if (claimError) {
    if ((claimError as { code?: string }).code === "23505") {
      claimed = false; // Already announced — a replay stays silent.
    } else {
      console.error("momo dispatch claim failed:", claimError.message ?? claimError);
      claimed = false; // Fail closed — never risk a duplicate event.
    }
  }
  if (!claimed) return;
  const baseAmount = row.base_amount != null ? Number(row.base_amount) : Number(row.amount);
  await dispatchEvent(db, userId, MOMO_COLLECTION_EVENT, {
    reference: row.reference,
    merchant_reference: momoMerchantReference(row, userId),
    collection_id: row.id,
    transaction_id: txId,
    amount: Number(row.amount),
    base_amount: baseAmount,
    service_charge: platformChargeFor(baseAmount),
    fee_bearer: Number(row.amount) > baseAmount ? "buyer" : "seller",
    currency: row.currency,
    operator: row.operator,
    status: "successful",
    environment: row.environment,
    settled_at: row.settled_at ?? null,
  }, row.environment === "production" ? "live" : "test").catch(() => []);
  // The merchant's own webhook hears about the same settlement:
  // a mobile-money payment settles through the rail requery path,
  // never through transaction-webhook, so without this call a
  // merchant webhook could never fire for a momo collection.
  await notifyMerchantMomoOutcome(db, {
    merchantUserId: userId, transactionUuid: txId, status: "completed",
  }).catch(() => []);
}

// ── Router ───────────────────────────────────────────────────────────
serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  const db = admin();
  try {
    const url = new URL(req.url);
    const segments = url.pathname.split("/").filter(Boolean);
    const fnIdx = segments.indexOf("developer-api");
    let parts = fnIdx >= 0 ? segments.slice(fnIdx + 1) : [];
    if (parts.length === 0) {
      const r = url.searchParams.get("resource");
      if (r) parts = r.split("/").filter(Boolean);
    }
    // Optional version segment: /v1/connector/config ≡ /connector/config.
    if (parts[0] === "v1") parts = parts.slice(1);
    const resource = parts[0] ?? "";
    const sub = parts[1] ?? "";
    const method = req.method.toUpperCase();

    // Public meta route (no key): what this API honestly is.
    if (resource === "" || resource === "meta") {
      return json(200, {
        name: "BMaGlass Pay Developer API",
        version: "1",
        mode_note: "Production keys (bmg_live_…, legacy bmp_live_…) move real money. Sandbox keys (bmg_sandbox_…, legacy bmp_test_…) run on mainnet formats with simulated money: segregated sandbox objects, simulation-only settlement, no real wallet, ledger or chain activity.",
        resources: ["connector/config", "wallets", "transactions", "transfers", "invoices", "payment-links", "mobile-money", "settings", "bitcoin", "stablecoins", "webhooks", "webhook-deliveries"],
        unavailable: ["moonpay", "card-issuing", "usdc"],
        stablecoins_note: "Custodial USDT only, production keys only for money movement, gated by pool configuration (see GET /stablecoins). USDC is not offered.",
      });
    }

    const keyOrRes = await authenticate(req, db);
    if (keyOrRes instanceof Response) return keyOrRes;
    const key = keyOrRes;
    const userId = key.user_id;

    // Per-key rate limit (600/hr): a leaked or abused key cannot
    // hammer the API, and the limiter logs the excess server-side.
    const { data: keyWithin } = await db.rpc("check_advanced_rate_limit", {
      p_identifier: `apikey:${key.id}`,
      p_action: "developer_api",
      p_max_attempts: 600,
      p_window_minutes: 60,
    });
    if (keyWithin === false) {
      return err(429, "rate_limited", "Too many API requests for this key. Please slow down and try again later.");
    }

    const body = method === "POST" ? await req.json().catch(() => ({})) : {};

    // The merchant's fee-bearer truth: their account default (set in
    // the BMaGlass dashboard — the source of truth) and the platform's
    // current payment-link fee rate, resolved together.
    const feeContext = async () => {
      const [{ data: settings }, { data: profile }] = await Promise.all([
        db.from("platform_settings").select("split_platform_fee_percent, paypal_platform_fee_percent").eq("id", true).maybeSingle(),
        db.from("profiles").select("payment_link_fee_payer").eq("id", userId).maybeSingle(),
      ]);
      const feePayerDefault: FeePayer =
        profile?.payment_link_fee_payer === "buyer" ? "buyer" : "seller";
      return {
        feePayerDefault,
        rate: settings?.split_platform_fee_percent ?? null,
        paypalRate: linkFeeRateForMethod("paypal", settings),
      };
    };
    // Merge the computed money picture into a link row. Amount fields
    // are null when the link has no fixed price (or the rate is
    // somehow unavailable): the client can then compute from
    // fee_payer + the rate exposed by GET /settings.
    const withAmounts = (
      row: Record<string, unknown>,
      rate: number | string | null,
    ): Record<string, unknown> => {
      const feePayer: FeePayer = row.fee_payer === "buyer" ? "buyer" : "seller";
      if (row.amount == null || rate === null) {
        return { ...row, fee_payer: feePayer, fee_amount: null, buyer_total: null, seller_receives: null };
      }
      const a = paymentLinkAmounts(Number(row.amount), String(rate), feePayer);
      return {
        ...row,
        fee_payer: feePayer,
        fee_amount: a.fee_amount,
        buyer_total: a.buyer_total,
        seller_receives: a.seller_receives,
      };
    };

    // ── Connector config: everything a plugin/SDK renders from ──
    // Authenticated by the key alone — no business parameter exists,
    // so a key can only ever describe its own business. Returns the
    // environment (from the key), business facts from the
    // authoritative record, feature states and settlement type. No
    // balances, no destinations, no personal data.
    if (resource === "connector" && sub === "config" && method === "GET") {
      if (!scopesOf(key).includes("config:read")) {
        return err(403, "insufficient_scope", "This key does not have the config:read scope.");
      }
      const facts = await businessFacts(db, userId, envOf(key));
      const config = buildConnectorConfig({
        environment: envOf(key),
        keyId: key.id,
        keyScopes: scopesOf(key),
        facts,
      });
      const configVersion = (await sha256Hex(JSON.stringify(config))).slice(0, 16);
      const etag = `"${configVersion}"`;
      const configHeaders = {
        ...corsHeaders,
        "Content-Type": "application/json",
        "ETag": etag,
        "Cache-Control": "private, max-age=300",
      };
      if (req.headers.get("if-none-match") === etag) {
        return new Response(null, { status: 304, headers: configHeaders });
      }
      return new Response(
        JSON.stringify({ data: { ...config, config_version: configVersion }, mode: modeOf(key) }),
        { status: 200, headers: configHeaders },
      );
    }

    // ── Settings (read-only): the merchant's fee-bearer default ──
    // The setting itself is changed in the BMaGlass dashboard
    // (Settings → Payment); this read exists so a connected plugin,
    // extension or SDK learns it from the merchant's key the moment
    // it connects. Plugins have no fee-bearer setting of their own.
    if (resource === "settings" && method === "GET") {
      const { feePayerDefault, rate, paypalRate } = await feeContext();
      const facts = await businessFacts(db, userId, envOf(key));
      return json(200, {
        data: {
          fee_payer_default: feePayerDefault,
          platform_fee_percent: rate === null ? null : Number(rate),
          paypal_platform_fee_percent: paypalRate,
          // The merchant's mobile-money fee-bearer choice (their
          // dashboard setting): who funds the 1% momo service
          // charge, 'seller' (default) or 'buyer'. A connector
          // learns it here instead of discovering it from a
          // collection's fee_bearer after the fact.
          momo_fee_bearer: facts.feeBearer,
          note: "fee_payer_default decides who funds the payment-link platform fee: 'seller' — the fee comes out of what the seller receives; 'buyer' — the fee is added on top of the price and the seller receives the full price. It is set in the BMaGlass Pay dashboard (Settings → Payment) and can be overridden per payment link at creation. Settlement always follows the link's stored fee_payer. Payments collected through PayPal carry the PayPal platform fee (paypal_platform_fee_percent) instead of the payment-link rate, on payment links and checkout payments alike.",
        },
        mode: modeOf(key), environment: envOf(key),
      });
    }

    // ── Wallets ──
    if (resource === "wallets" && method === "GET") {
      const denied = requireScope(key, "wallets:read"); if (denied) return denied;
      if (isSandbox(key)) {
        return json(200, { data: [], mode: modeOf(key), environment: envOf(key), simulated: true,
          note: "Sandbox keys never read production wallets. Sandbox money moves only through invoice/payment-link simulation." });
      }
      const { data, error } = await db.from("wallets").select("id, currency, balance, status, created_at, updated_at").eq("user_id", userId);
      if (error) throw error;
      return json(200, { data, mode: modeOf(key), environment: envOf(key) });
    }

    // ── Transactions ──
    if (resource === "transactions" && method === "GET") {
      const denied = requireScope(key, "transactions:read"); if (denied) return denied;
      if (isSandbox(key)) {
        return json(200, { data: [], mode: modeOf(key), environment: envOf(key), simulated: true,
          note: "Sandbox keys never read production transactions." });
      }
      const limit = Math.min(Math.max(Number(url.searchParams.get("limit")) || 25, 1), 100);
      let q = db.from("transactions")
        .select("uuid_id, amount, currency, direction, status, description, recipient_name, fee_amount, created_at")
        .eq("user_id", userId).order("created_at", { ascending: false }).limit(limit);
      if (sub) q = q.eq("uuid_id", sub);
      const { data, error } = await q;
      if (error) throw error;
      return json(200, { data, mode: modeOf(key), environment: envOf(key) });
    }

    // ── Transfers (live only; 1.5% transfer fee via the app RPC) ──
    if (resource === "transfers" && method === "POST") {
      const denied = requireScope(key, "transfers:write"); if (denied) return denied;
      const ro = requireLive(key); if (ro) return ro;
      const frozen = await frozenGuard(db, userId); if (frozen) return frozen;
      const { to_user_id, amount, currency, description, recipient_name } = body;
      if (!to_user_id || typeof to_user_id !== "string") return err(400, "invalid_request", "to_user_id is required.");
      // Whole-ngwee validation, same as every other fiat entry point:
      // a 3-decimal amount must be refused, never rounded into a
      // balance-corrupting transfer.
      const amtCheck = validateFiatAmount(amount);
      if (!amtCheck.ok) return err(400, "invalid_request", amtCheck.error);
      const amt = amtCheck.amount;
      const transferCurrency = typeof currency === "string" ? currency.toUpperCase() : "ZMW";
      if (transferCurrency !== "ZMW" && transferCurrency !== "USD") {
        return err(400, "invalid_request", "currency must be 'ZMW' or 'USD'.");
      }
      if (to_user_id === userId) return err(400, "invalid_request", "Cannot transfer to yourself.");
      // Idempotency-Key is REQUIRED: the server used to invent a
      // random one, so a client retry after a timeout double-paid.
      const idem = readIdempotencyKey(req, body);
      if (idem instanceof Response) return idem;
      if (!idem) {
        return err(400, "idempotency_key_required",
          "Send an Idempotency-Key header (8-128 characters), unique per logical transfer. Retries with the same key replay the original transfer instead of paying twice.");
      }
      const idempotencyKey = idem;
      const { data, error } = await db.rpc("execute_transfer_with_fee", {
        p_from_user_id: userId, p_to_user_id: to_user_id, p_amount: amt,
        p_currency: transferCurrency,
        p_reference_id: null, p_idempotency_key: `api:${idempotencyKey}`,
        p_description: description ?? null, p_recipient_name: recipient_name ?? null,
        p_payment_method: "wallet",
      });
      if (error) return err(422, "transfer_failed", publicErrorMessage(error, "Transfer failed"));
      const row = Array.isArray(data) ? data[0] : data;
      // Announce exactly once. The transfer RPC is idempotent: a
      // replayed request returns the SAME transaction_id and moves
      // no money, so the announcement is claimed against that id
      // (developer_event_dispatches, the payment_link.paid pattern)
      // before dispatching — a 23505 conflict means this transfer
      // was already announced and the replay stays silent.
      const txId = row?.transaction_id ?? null;
      let claimed = true;
      if (txId) {
        const { error: claimError } = await db
          .from("developer_event_dispatches")
          .insert({ event_key: `transaction.completed:${txId}`, user_id: userId });
        if (claimError) {
          if ((claimError as { code?: string }).code === "23505") {
            claimed = false;
          } else {
            // Fail closed: dispatching on a failed claim risks a
            // duplicate transaction.completed precisely when the DB
            // is unhealthy. Money already moved; a missed event
            // beats a duplicate for accounting consumers.
            console.error("transfer dispatch claim failed:", claimError.message ?? claimError);
            claimed = false;
          }
        }
      }
      if (claimed) {
        await dispatchEvent(db, userId, "transaction.completed", {
          transaction_id: txId, amount: amt,
          currency: transferCurrency, to_user_id,
        }, "live").catch(() => []);
      }
      return json(201, { data: row, mode: "live" });
    }

    // ── Payment link Bitcoin attempts (read) ──
    // "Pay with Bitcoin" attempts created on the hosted pay page:
    // merchants and shop connectors poll these to see a guest's
    // Bitcoin payment progress (waiting → detected → settled /
    // underpaid / expired). Settlements themselves are announced by
    // the payment_link.paid webhook (payment_method
    // bitcoin_onchain / bitcoin_lightning).
    if (resource === "payment-links" && sub && parts[2] === "attempts" && method === "GET") {
      const denied = requireScope(key, "payment_links:read"); if (denied) return denied;
      const { data: linkRow } = await db.from("payment_links")
        .select("id, environment").eq("id", sub).eq("user_id", userId).maybeSingle();
      if (!linkRow) return err(404, "not_found", "Payment link not found.");
      if (linkRow.environment !== modeOf(key)) {
        return err(404, "not_found", "Payment link not found in this environment.");
      }
      const { data, error } = await db.from("payment_link_btc_attempts")
        .select("id, fiat_amount, fiat_currency, fee_payer, fee_percent, fee_sats, amount_sats, required_sats, seen_sats, received_sats, status, onchain_address, lightning_invoice, expires_at, settled_at, created_at")
        .eq("link_id", sub).order("created_at", { ascending: false }).limit(100);
      if (error) throw error;
      return json(200, { data, mode: modeOf(key), environment: envOf(key) });
    }

    // ── Payment links (segregated per environment) ──
    // Sandbox links live in the same table with environment='test':
    // they are never listed to a production key (or vice versa), the
    // hosted checkout refuses them, and the only way one collects is
    // the simulate-payment endpoint below.
    // deno-lint-ignore no-explicit-any
    const linkOut = (row: any, rate: number | string | null) => {
      const out = withAmounts(row as Record<string, unknown>, rate);
      return {
        ...out,
        environment: modeToEnvironment(row.environment as string, null),
        livemode: row.environment === "live",
      };
    };
    // GET /payment-links/{id} — one link by UUID id or link_code.
    // The list endpoint caps at 100 (newest first), so a shop
    // reconciler cannot verify a link older than the 100 newest from
    // the list alone. This read is scoped to the key's owner +
    // environment, like every other read: another merchant's link, or
    // a link from the other environment, answers 404.
    if (resource === "payment-links" && sub && !parts[2] && method === "GET") {
      const denied = requireScope(key, "payment_links:read"); if (denied) return denied;
      const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(sub);
      let q = db.from("payment_links")
        .select("id, title, description, amount, currency, link_code, status, fee_payer, payment_count, total_collected, expires_at, redirect_url, metadata, environment, created_at")
        .eq("user_id", userId).eq("environment", modeOf(key));
      q = isUuid ? q.eq("id", sub) : q.eq("link_code", sub);
      const { data, error } = await q.maybeSingle();
      if (error) throw error;
      if (!data) return err(404, "not_found", "Payment link not found.");
      const { rate } = await feeContext();
      return json(200, { data: linkOut(data, rate), mode: modeOf(key), environment: envOf(key) });
    }
    if (resource === "payment-links" && method === "GET") {
      const denied = requireScope(key, "payment_links:read"); if (denied) return denied;
      const { data, error } = await db.from("payment_links")
        .select("id, title, description, amount, currency, link_code, status, fee_payer, payment_count, total_collected, expires_at, redirect_url, metadata, environment, created_at")
        .eq("user_id", userId).eq("environment", modeOf(key)).order("created_at", { ascending: false }).limit(100);
      if (error) throw error;
      const { rate } = await feeContext();
      return json(200, {
        data: (data ?? []).map((row) => linkOut(row, rate)),
        mode: modeOf(key), environment: envOf(key),
      });
    }
    if (resource === "payment-links" && method === "POST" && !sub) {
      const denied = requireScope(key, "payment_links:write"); if (denied) return denied;
      const frozen = await frozenGuard(db, userId); if (frozen) return frozen;
      const { title, description, amount, currency, expires_at, fee_payer, redirect_url } = body;
      if (!title || typeof title !== "string") return err(400, "invalid_request", "title is required.");
      if (fee_payer !== undefined && fee_payer !== "seller" && fee_payer !== "buyer") {
        return err(400, "invalid_request", "fee_payer must be 'seller' or 'buyer'.");
      }
      // Currency is ZMW or USD only — wallets are ZMW/USD and every doc
      // says so. The API used to accept any string (EUR/GBP/XXX links
      // were created live 2026-11-15) and the hosted pay page cannot
      // settle them. Reject before insert.
      const linkCurrency = typeof currency === "string" ? currency.toUpperCase() : "ZMW";
      if (linkCurrency !== "ZMW" && linkCurrency !== "USD") {
        return err(400, "invalid_request", "currency must be 'ZMW' or 'USD'.");
      }
      // A fixed amount must be greater than zero. Omitted amount stays
      // an any-amount link (computed amounts null). Zero/negative amounts
      // created live 2026-11-15 (buyer_total -5) and can never settle.
      if (amount != null && (!Number.isFinite(Number(amount)) || Number(amount) <= 0)) {
        return err(400, "invalid_request", "amount must be greater than zero.");
      }
      // Optional merchant metadata (e.g. { reference: "Order #1042" }):
      // stored on the link and returned on payment_link.paid so an
      // automation can match the payment to the order. The column exists
      // and the real paid dispatcher reads link.metadata.reference, but
      // the API used to drop metadata silently — API-created links could
      // never carry a reference. Cap the size so a link row stays small.
      let linkMetadata: Record<string, unknown> | null = null;
      if (body.metadata !== undefined && body.metadata !== null) {
        if (typeof body.metadata !== "object" || Array.isArray(body.metadata)) {
          return err(400, "invalid_request", "metadata must be an object.");
        }
        if (JSON.stringify(body.metadata).length > 4096) {
          return err(400, "invalid_request", "metadata must be at most 4096 characters.");
        }
        linkMetadata = body.metadata as Record<string, unknown>;
      }
      // Resolution: explicit per-link choice > the merchant's
      // account default (their BMaGlass dashboard setting) > 'seller'.
      const { feePayerDefault, rate } = await feeContext();
      const resolvedFeePayer: FeePayer = fee_payer ?? feePayerDefault;
      // Optional buyer return context: after a completed payment the
      // hosted pay page offers "Return to store" pointing here.
      // Connectors may pass their order-received URL; omitted = the
      // buyer simply stays on the completion screen.
      let redirectUrl: string | null = null;
      if (redirect_url != null) {
        if (typeof redirect_url !== "string" || redirect_url.length > 2048) {
          return err(400, "invalid_request", "redirect_url must be a URL string of at most 2048 characters.");
        }
        try {
          const parsed = new URL(redirect_url);
          if (parsed.protocol !== "https:" && parsed.protocol !== "http:") throw new Error("protocol");
          redirectUrl = parsed.toString();
        } catch {
          return err(400, "invalid_request", "redirect_url must be a valid http(s) URL.");
        }
      }
      // Idempotency (CEO decision 2026-11-15): a retry of this create
      // with the same key returns the original link — no second link,
      // no second payment_link.created event. The unique index
      // (20261272) is the backstop; this lookup is the fast path.
      const idemKey = readIdempotencyKey(req, body);
      if (idemKey instanceof Response) return idemKey;
      if (idemKey) {
        const { data: existing } = await db.from("payment_links")
          .select("id, title, amount, currency, link_code, status, fee_payer, redirect_url, metadata, environment, created_at")
          .eq("user_id", userId).eq("environment", modeOf(key)).eq("idempotency_key", idemKey).maybeSingle();
        if (existing) {
          const { rate: replayRate } = await feeContext();
          return json(201, { data: linkOut(existing, replayRate), mode: modeOf(key), environment: envOf(key) });
        }
      }
      const { data, error } = await db.from("payment_links").insert({
        user_id: userId, title: title.slice(0, 200), description: description ?? null,
        amount: amount != null ? Number(amount) : null,
        currency: linkCurrency,
        expires_at: expires_at ?? null,
        fee_payer: resolvedFeePayer,
        redirect_url: redirectUrl,
        metadata: linkMetadata,
        environment: modeOf(key),
        idempotency_key: idemKey ?? null,
      }).select("id, title, amount, currency, link_code, status, fee_payer, redirect_url, metadata, environment, created_at").single();
      if (error) {
        // A concurrent create with the same key won the race: return
        // its row instead of a second link (see 20261272).
        if (idemKey && (error as { code?: string }).code === "23505") {
          const { data: winner } = await db.from("payment_links")
            .select("id, title, amount, currency, link_code, status, fee_payer, redirect_url, metadata, environment, created_at")
            .eq("user_id", userId).eq("environment", modeOf(key)).eq("idempotency_key", idemKey).maybeSingle();
          if (winner) {
            const { rate } = await feeContext();
            return json(201, { data: linkOut(winner, rate), mode: modeOf(key), environment: envOf(key) });
          }
        }
        throw error;
      }
      const out = linkOut(data, rate);
      await dispatchEvent(db, userId, "payment_link.created", out, modeOf(key)).catch(() => []);
      return json(201, { data: out, mode: modeOf(key), environment: envOf(key) });
    }
    if (resource === "payment-links" && sub && parts[2] === "simulate-payment" && method === "POST") {
      // Sandbox simulation for payment links: marks ONE simulated
      // payment on a sandbox link and fires payment_link.paid to the
      // business's sandbox webhook endpoints, flagged simulated.
      // Counters move only on the sandbox link row itself — no real
      // wallet, ledger or hosted-checkout state is touched.
      if (envOf(key) !== "sandbox") {
        return err(403, "simulation_not_available",
          "Simulation is a sandbox tool. Production links settle through real payments, never through this endpoint.");
      }
      const denied = requireScope(key, "payment_links:write"); if (denied) return denied;
      const { data: link, error: readErr } = await db.from("payment_links")
        .select("*").eq("id", sub).eq("user_id", userId).eq("environment", "test")
        .maybeSingle();
      if (readErr) throw readErr;
      if (!link) return err(404, "not_found", "Payment link not found in the sandbox environment.");
      if (link.status !== "active") {
        return err(400, "invalid_request", "Only an active sandbox link can receive a simulated payment.");
      }
      if (link.amount == null) {
        return err(400, "invalid_request", "This sandbox link has no fixed amount, so a payment can't be simulated on it. Create the link with an amount.");
      }
      const newCount = (link.payment_count ?? 0) + 1;
      const newTotal = Number(link.total_collected ?? 0) + Number(link.amount);
      const { data, error } = await db.from("payment_links")
        .update({ payment_count: newCount, total_collected: newTotal, updated_at: new Date().toISOString() })
        .eq("id", link.id)
        .select("id, title, amount, currency, link_code, status, fee_payer, redirect_url, metadata, environment, payment_count, total_collected, created_at")
        .single();
      if (error) throw error;
      const { rate } = await feeContext();
      const out = linkOut(data, rate);
      // The simulated payment must announce the SAME payment_link.paid
      // shape a real settlement does (see dispatchPaymentLinkPaid in
      // _shared/developer-webhooks.ts): automations are built and tested
      // against simulations, and the old payload was the bare link row —
      // no payment_link_id, no total_charged, no payment_method, no
      // reference/metadata — so a Zapier/Make mapping built on a
      // simulation broke on the first real payment. A simulation has no
      // settlement transaction: the ids are null and the method is
      // "simulated"; the flag marks it as a test.
      const simReference =
        data.metadata && typeof data.metadata.reference === "string"
          ? data.metadata.reference
          : null;
      await dispatchEvent(db, userId, "payment_link.paid", {
        payment_link_id: data.id,
        link_code: data.link_code,
        title: data.title,
        amount: data.amount,
        currency: data.currency,
        fee_payer: out.fee_payer,
        fee_amount: out.fee_amount,
        total_charged: out.buyer_total ?? data.amount,
        transaction_id: null,
        payer_transaction_id: null,
        payment_method: "simulated",
        payment_count: data.payment_count,
        total_collected: data.total_collected,
        reference: simReference,
        metadata: data.metadata ?? null,
        settled_at: new Date().toISOString(),
        simulated: true,
      }, "test").catch(() => []);
      return json(200, { data: out, mode: modeOf(key), environment: envOf(key), simulated: true });
    }

    // ── Bitcoin (custodial, read-only via API) ──
    if (resource === "bitcoin" && sub === "balance" && method === "GET") {
      const denied = requireScope(key, "bitcoin:read"); if (denied) return denied;
      if (isSandbox(key)) {
        return json(200, { data: [], mode: modeOf(key), environment: envOf(key), simulated: true,
          note: "Sandbox keys never read production Bitcoin balances." });
      }
      const { data, error } = await db.from("crypto_wallets")
        .select("asset, balance_sats, available_sats, updated_at").eq("user_id", userId);
      if (error) throw error;
      return json(200, { data, mode: modeOf(key), environment: envOf(key) });
    }
    if (resource === "bitcoin" && sub === "deposit-address" && method === "GET") {
      const denied = requireScope(key, "bitcoin:read"); if (denied) return denied;
      if (isSandbox(key)) {
        return err(403, "test_mode_read_only",
          "Sandbox keys never see the production Bitcoin deposit address — sending real Bitcoin to a sandbox flow would strand it. Use a production key for the real address.");
      }
      const { data, error } = await db.from("btc_deposit_addresses")
        .select("address, derivation_path, is_active, created_at")
        .eq("user_id", userId).eq("is_active", true)
        .order("created_at", { ascending: false }).limit(1).maybeSingle();
      if (error) throw error;
      if (!data) {
        return err(404, "no_deposit_address",
          "No custodial deposit address has been issued for this account yet. Issue one in the app's Bitcoin wallet first; the API does not derive addresses.");
      }
      return json(200, { data, mode: modeOf(key), environment: envOf(key) });
    }
    if (resource === "bitcoin" && sub === "quote" && method === "POST") {
      const denied = requireScope(key, "bitcoin:read"); if (denied) return denied;
      // Quotes are read-only price locks stored by the app; creating one
      // moves no money, so test keys may use it — it calls the same live
      // price sources as the btc-trade function.
      // DECISION (CEO, 2026-11-15 16:35): a raw caller that sends a
      // bad side gets 400 invalid_side — never a silently coerced
      // buy quote. A typo used to flip the money direction (any
      // non-"sell" side became "buy", live-proven 2026-11-16). The
      // SDKs already refuse bad sides client-side with invalid_side;
      // the server now agrees. Valid quotes are unchanged.
      if (body.side !== "buy" && body.side !== "sell") {
        return err(400, "invalid_side", "side must be 'buy' or 'sell'.");
      }
      const side = body.side;
      const amountZmw = Number(body.amount_zmw);
      const amountSats = Number(body.amount_sats);
      if (side === "buy" && !(amountZmw >= 10)) return err(400, "invalid_request", "amount_zmw must be at least 10 for a buy quote.");
      if (side === "sell" && !(amountSats >= 1000)) return err(400, "invalid_request", "amount_sats must be at least 1000 for a sell quote.");
      const [cbRes, krRes] = await Promise.all([
        fetch("https://api.coinbase.com/v2/prices/BTC-USD/spot", { signal: AbortSignal.timeout(8000) }),
        fetch("https://api.kraken.com/0/public/Ticker?pair=XBTUSD", { signal: AbortSignal.timeout(8000) }),
      ]);
      if (!cbRes.ok || !krRes.ok) return err(502, "price_source_failed", "A Bitcoin price source is unavailable right now.");
      const cb = Number((await cbRes.json())?.data?.amount);
      const kr = Number((await krRes.json())?.result?.XXBTZUSD?.c?.[0]);
      if (!(cb > 0) || !(kr > 0) || Math.abs(cb - kr) / cb > 0.03) {
        return err(502, "price_divergence", "Bitcoin price sources diverge — refusing to quote.");
      }
      const { data: rateRow } = await db.from("exchange_rates").select("rate")
        .eq("from_currency", "USD").eq("to_currency", "ZMW")
        .gt("valid_until", new Date().toISOString())
        .order("valid_from", { ascending: false }).limit(1).maybeSingle();
      let usdZmw = Number(rateRow?.rate);
      if (!(usdZmw > 0)) {
        const fx = await fetch("https://api.exchangerate-api.com/v4/latest/USD", { signal: AbortSignal.timeout(8000) });
        usdZmw = Number((await fx.json())?.rates?.ZMW);
      }
      if (!(usdZmw > 0)) return err(502, "fx_unavailable", "No USD/ZMW rate available.");
      const midZmwPerBtc = cb * usdZmw;
      const feeBps = 150;
      let sats: number; let zmw: number; let feeZmw: number;
      if (side === "buy") {
        zmw = amountZmw; feeZmw = (zmw * feeBps) / 10000;
        sats = Math.floor(((zmw - feeZmw) / midZmwPerBtc) * 1e8);
      } else {
        sats = amountSats; zmw = (sats / 1e8) * midZmwPerBtc; feeZmw = (zmw * feeBps) / 10000; zmw = zmw - feeZmw;
      }
      if (isSandbox(key)) {
        // Simulated quote: same live price maths, NO btc_quotes row —
        // a sandbox quote must never be executable in the app.
        return json(201, {
          data: {
            id: `sandbox_quote_${crypto.randomUUID()}`,
            side, amount_zmw: zmw, amount_sats: sats, fee_bps: feeBps,
            fee_zmw: feeZmw, mid_rate_zmw: midZmwPerBtc,
            expires_at: new Date(Date.now() + 60_000).toISOString(),
            created_at: new Date().toISOString(),
          },
          mode: modeOf(key), environment: envOf(key), simulated: true,
          note: "Sandbox quote only — nothing was stored and it cannot be executed. Production quotes execute in the app (btc-trade), not via the API.",
        });
      }
      const { data, error } = await db.from("btc_quotes").insert({
        user_id: userId, side, mid_rate_zmw: midZmwPerBtc, fee_bps: feeBps,
        fee_zmw: feeZmw, amount_zmw: side === "buy" ? zmw : zmw,
        amount_sats: sats, expires_at: new Date(Date.now() + 60_000).toISOString(),
      }).select("id, side, amount_zmw, amount_sats, fee_bps, fee_zmw, mid_rate_zmw, expires_at, created_at").single();
      if (error) throw error;
      return json(201, { data, mode: modeOf(key), environment: envOf(key), note: "Quote only — execution happens in the app (btc-trade), not via the API." });
    }

    // ── Stablecoins (custodial USDT only; stream F 2026-12-20) ──
    // Same ledger, RPCs and gates as the app (usdt-* functions):
    // usdt_config flags + watch-only xpubs + observed pool. Sandbox
    // segregation mirrors bitcoin/wallets: simulated-empty reads,
    // 403 on deposit address and every money move. Idempotency-Key
    // is REQUIRED for withdraw/convert (namespaced `api:` so an API
    // retry can never collide with an app-originated key).
    const stablecoinFacts = async (): Promise<{ config: Awaited<ReturnType<typeof loadUsdtConfig>>; facts: StablecoinGateFacts }> => {
      const config = await loadUsdtConfig(db);
      return {
        config,
        facts: {
          depositsEnabled: !!config.deposits_enabled,
          withdrawalsEnabled: !!config.withdrawals_enabled,
          convertEnabled: !!config.convert_enabled,
          evmConfigured: evmXpubConfigured(),
          tronConfigured: tronXpubConfigured(),
        },
      };
    };
    const gateResponse = (gate: ReturnType<typeof stablecoinGate>) =>
      json(409, {
        error: gate.reasonCode, status: gate.state, message: gate.message,
        mode: modeOf(key), environment: envOf(key),
      });
    const kycGuard = async (): Promise<Response | null> => {
      try {
        await assertKycVerified(db, userId);
        return null;
      } catch {
        return err(403, "kyc_required",
          "Identity verification is required for this. Complete KYC in the app, then try again.");
      }
    };

    if (resource === "stablecoins" && !sub && method === "GET") {
      const denied = requireScope(key, "stablecoins:read"); if (denied) return denied;
      const { config, facts } = await stablecoinFacts();
      const gates = {
        deposit: stablecoinGate("deposit", envOf(key), facts),
        withdraw: stablecoinGate("withdraw", envOf(key), facts),
        convert: stablecoinGate("convert", envOf(key), facts),
      };
      if (isSandbox(key)) {
        return json(200, {
          data: { asset: "USDT", chains: chainMeta(), gates, account: null },
          mode: modeOf(key), environment: envOf(key), simulated: true,
          note: "Sandbox keys never read the production stablecoin balance or pool.",
        });
      }
      const { data: account } = await db.from("usdt_accounts")
        .select("balance_micro, reserved_micro").eq("user_id", userId).maybeSingle();
      const balance = Number(account?.balance_micro ?? 0);
      const reserved = Number(account?.reserved_micro ?? 0);
      return json(200, {
        data: {
          asset: "USDT",
          chains: chainMeta(),
          gates,
          configured: { evm: facts.evmConfigured, tron: facts.tronConfigured },
          limits: {
            min_deposit_micro: config.min_deposit_micro,
            min_withdraw_micro: config.min_withdraw_micro,
            max_withdraw_micro: config.max_withdraw_micro,
            convert_spread_bps: config.convert_spread_bps,
          },
          account: {
            balance_micro: balance, reserved_micro: reserved,
            available_micro: balance - reserved,
            balance: formatMicroUsdt(BigInt(balance)),
            available: formatMicroUsdt(BigInt(balance - reserved)),
          },
        },
        mode: modeOf(key), environment: envOf(key),
      });
    }

    if (resource === "stablecoins" && sub === "deposit-address" && method === "GET") {
      const denied = requireScope(key, "stablecoins:deposit"); if (denied) return denied;
      if (isSandbox(key)) {
        return err(403, "test_mode_read_only",
          "Sandbox keys never see the production stablecoin deposit address — sending real USDT to a sandbox flow would strand it. Use a production key for the real address.");
      }
      const { facts } = await stablecoinFacts();
      const gate = stablecoinGate("deposit", envOf(key), facts);
      if (gate.state !== "enabled") return gateResponse(gate);
      const chainParam = url.searchParams.get("chain");
      const chain = chainParam ? usdtChain(chainParam) : undefined;
      if (chainParam && !chain) return err(400, "invalid_request", "Unknown network.");
      const families = chain
        ? { [chain.family]: await ensureUsdtDepositAddresses(db, userId, chain.family) }
        : {
          evm: await ensureUsdtDepositAddresses(db, userId, "evm"),
          tron: await ensureUsdtDepositAddresses(db, userId, "tron"),
        };
      const addresses = Object.values(families)
        .flatMap((f) => f.addresses)
        .filter((a) => !chain || a.chain === chain.id);
      return json(200, {
        data: { asset: "USDT", addresses, families, chains: chainMeta() },
        mode: modeOf(key), environment: envOf(key),
      });
    }

    if (resource === "stablecoins" && (sub === "deposits" || sub === "withdrawals") && method === "GET") {
      const denied = requireScope(key, "stablecoins:read"); if (denied) return denied;
      if (isSandbox(key)) {
        return json(200, { data: [], mode: modeOf(key), environment: envOf(key), simulated: true,
          note: "Sandbox keys never read production stablecoin history." });
      }
      const limit = Math.min(Math.max(Number(url.searchParams.get("limit")) || 25, 1), 100);
      const table = sub === "deposits" ? "usdt_deposits" : "usdt_withdrawals";
      const columns = sub === "deposits"
        ? "id, chain, tx_hash, amount_micro, confirmations, required_confirmations, status, created_at, credited_at"
        : "id, chain, to_address, amount_micro, fee_micro, status, pool_covered, tx_hash, created_at, decided_at, broadcast_at, confirmed_at";
      const { data, error } = await db.from(table).select(columns)
        .eq("user_id", userId).order("created_at", { ascending: false }).limit(limit);
      if (error) throw error;
      return json(200, { data, mode: modeOf(key), environment: envOf(key) });
    }

    if (resource === "stablecoins" && sub === "withdrawals" && method === "POST" && !parts[2]) {
      const denied = requireScope(key, "stablecoins:withdraw"); if (denied) return denied;
      const ro = requireLive(key); if (ro) return ro;
      const frozen = await frozenGuard(db, userId); if (frozen) return frozen;
      const { config, facts } = await stablecoinFacts();
      const gate = stablecoinGate("withdraw", envOf(key), facts);
      if (gate.state !== "enabled") return gateResponse(gate);
      const chain = usdtChain(String(body?.chain ?? ""));
      if (!chain) return err(400, "invalid_request", "Unknown network.");
      const toAddress = String(body?.to_address ?? "").trim();
      if (!isValidDestination(chain, toAddress)) {
        return err(400, "invalid_request", "That destination address is not valid for this network.");
      }
      const parsed = parseUsdtAmount(String(body?.amount ?? ""));
      if (!parsed.ok) return err(400, "invalid_request", parsed.error);
      if (parsed.micro < BigInt(config.min_withdraw_micro)) {
        return err(400, "invalid_request",
          `Minimum withdrawal is ${formatMicroUsdt(BigInt(config.min_withdraw_micro))} USDT.`);
      }
      if (config.max_withdraw_micro != null && parsed.micro > BigInt(config.max_withdraw_micro)) {
        return err(400, "invalid_request",
          `Maximum withdrawal is ${formatMicroUsdt(BigInt(config.max_withdraw_micro))} USDT.`);
      }
      const idem = readIdempotencyKey(req, body);
      if (idem instanceof Response) return idem;
      if (!idem) {
        return err(400, "idempotency_key_required",
          "Send an Idempotency-Key header (8-128 characters), unique per logical withdrawal. Retries with the same key replay the original withdrawal instead of reserving twice.");
      }
      const kyc = await kycGuard(); if (kyc) return kyc;
      const { data, error } = await db.rpc("usdt_reserve_withdrawal", {
        p_user_id: userId, p_chain: chain.id, p_to_address: toAddress,
        p_amount_micro: parsed.micro.toString(),
        p_idempotency_key: `api:${idem}`,
      });
      if (error) return err(422, "withdrawal_failed", publicErrorMessage(error, "Withdrawal could not be queued."));
      if (data?.id && !data.idempotent_replay) {
        await dispatchStablecoinEvent(db, userId, "stablecoin.withdrawal.queued", {
          withdrawal_id: data.id, chain: chain.id, to_address: toAddress,
          amount_micro: Number(data.amount_micro), fee_micro: Number(data.fee_micro),
          status: data.status, pool_covered: !!data.pool_covered, source: "api",
        }, data.id);
      }
      return json(201, {
        data: {
          ...data,
          message: data?.status === "queued_pool"
            ? "Queued. The withdrawal pool on this network is being funded; you can cancel any time before approval for a full refund to your balance."
            : "Queued for approval. The transaction hash appears here once it is broadcast.",
        },
        mode: modeOf(key), environment: envOf(key),
      });
    }

    if (resource === "stablecoins" && sub === "withdrawals" && parts[2] && parts[3] === "cancel" && method === "POST") {
      const denied = requireScope(key, "stablecoins:withdraw"); if (denied) return denied;
      const ro = requireLive(key); if (ro) return ro;
      const { data, error } = await db.rpc("usdt_cancel_withdrawal", {
        p_user_id: userId, p_withdrawal_id: parts[2],
      });
      if (error) return err(422, "withdrawal_failed", publicErrorMessage(error, "Could not cancel the withdrawal."));
      return json(200, { data, mode: modeOf(key), environment: envOf(key) });
    }

    if (resource === "stablecoins" && sub === "convert" && (method === "POST")) {
      const denied = requireScope(key, "stablecoins:convert"); if (denied) return denied;
      const isQuote = parts[2] === "quote";
      if (!isQuote && parts[2]) return err(404, "not_found", "Unknown stablecoin convert route.");
      const { config, facts } = await stablecoinFacts();
      const gate = stablecoinGate("convert", envOf(key), facts);
      // A sandbox quote is a price read (like bitcoin/quote): allowed
      // only when convert itself is enabled in production config,
      // flagged simulated, and never executable. Everything else
      // follows the gate exactly.
      if (gate.state === "sandbox_simulated") {
        if (!isQuote) return err(403, "test_mode_read_only", gate.message);
        if (!config.convert_enabled) {
          return gateResponse(stablecoinGate("convert", "production", facts));
        }
      } else if (gate.state !== "enabled") {
        return gateResponse(gate);
      }
      const ASSETS: ConvertAsset[] = ["BTC", "USDT", "USD", "ZMW"];
      const from = String(body?.from_asset ?? "") as ConvertAsset;
      const to = String(body?.to_asset ?? "") as ConvertAsset;
      if (!ASSETS.includes(from) || !ASSETS.includes(to) || from === to) {
        return err(400, "invalid_request", "Choose two different assets (BTC, USDT, USD, ZMW).");
      }
      const parsed = parseAssetAmount(from, String(body?.amount ?? ""));
      if (!parsed.ok) return err(400, "invalid_request", parsed.error);
      let rates;
      try {
        rates = await fetchLiveRates(db);
      } catch (e) {
        return err(502, "price_source_failed",
          e instanceof Error ? e.message : "Live rate unavailable; refusing to guess.");
      }
      const { toMinor, rate } = convertMinor(from, to, parsed.minor, rates, config.convert_spread_bps);
      if (toMinor <= 0n) return err(400, "invalid_request", "Amount is too small to convert at the live rate.");
      const quote = {
        from_asset: from, to_asset: to,
        from_minor: parsed.minor.toString(), to_minor: toMinor.toString(),
        from_display: `${formatAssetMinor(from, parsed.minor)} ${from}`,
        to_display: `${formatAssetMinor(to, toMinor)} ${to}`,
        rate, rate_as_of: rates.asOf, rate_source: rates.source,
        spread_bps: config.convert_spread_bps, decimals: ASSET_DECIMALS,
      };
      if (isQuote) {
        return json(200, { data: { quote }, mode: modeOf(key), environment: envOf(key),
          ...(isSandbox(key) ? { simulated: true, note: "Sandbox quote only — it cannot be executed with a sandbox key." } : {}) });
      }
      const ro = requireLive(key); if (ro) return ro;
      const frozen = await frozenGuard(db, userId); if (frozen) return frozen;
      const idem = readIdempotencyKey(req, body);
      if (idem instanceof Response) return idem;
      if (!idem) {
        return err(400, "idempotency_key_required",
          "Send an Idempotency-Key header (8-128 characters), unique per logical conversion. Retries with the same key replay the original conversion.");
      }
      const expected = Number(body?.expected_rate);
      if (Number.isFinite(expected) && expected > 0 && Math.abs(rate - expected) / expected > 0.02) {
        return err(409, "rate_moved", "The rate moved more than 2% since your quote. Please review the new rate and confirm again.");
      }
      const kyc = await kycGuard(); if (kyc) return kyc;
      const { data, error } = await db.rpc("usdt_execute_convert", {
        p_user_id: userId, p_from_asset: from, p_to_asset: to,
        p_from_minor: parsed.minor.toString(), p_to_minor: toMinor.toString(),
        p_rate: rate, p_rate_source: rates.source, p_rate_as_of: rates.asOf,
        p_spread_bps: config.convert_spread_bps,
        p_idempotency_key: `api:${idem}`,
      });
      if (error) return err(422, "convert_failed", publicErrorMessage(error, "Conversion failed."));
      if (data?.id && !data.idempotent_replay) {
        await dispatchStablecoinEvent(db, userId, "stablecoin.convert.completed", {
          convert_id: data.id, ...quote, source: "api",
        }, data.id);
      }
      return json(201, { data: { ...data, quote }, mode: modeOf(key), environment: envOf(key) });
    }

    // ── Invoices (developer_invoices; segregated per environment) ──
    // The API's invoice object. Production invoices are real payment
    // requests against the business; sandbox invoices settle only
    // through the simulation endpoint below. No invoice in either
    // environment ever writes to a wallet or ledger from this API.
    // deno-lint-ignore no-explicit-any
    const invoiceOut = (row: any) => ({
      id: row.id,
      amount: Number(row.amount),
      currency: row.currency,
      description: row.description,
      customer_email: row.customer_email,
      status: row.status,
      environment: modeToEnvironment(row.environment, null),
      livemode: row.environment === "live",
      metadata: row.metadata ?? {},
      paid_at: row.paid_at,
      created_at: row.created_at,
    });
    if (resource === "invoices" && method === "POST" && !sub) {
      const denied = requireScope(key, "invoices:create"); if (denied) return denied;
      const frozen = await frozenGuard(db, userId); if (frozen) return frozen;
      const amt = Number(body.amount);
      if (!amt || amt <= 0) return err(400, "invalid_request", "amount must be greater than zero.");
      // Invoices settle in ZMW/USD like payment links (the handler used
      // to accept any 3-letter code, e.g. EUR, which no wallet can hold).
      const invCurrency = typeof body.currency === "string" ? body.currency.toUpperCase() : "ZMW";
      if (invCurrency !== "ZMW" && invCurrency !== "USD") {
        return err(400, "invalid_request", "currency must be 'ZMW' or 'USD'.");
      }
      if (body.customer_email !== undefined && body.customer_email !== null &&
          (typeof body.customer_email !== "string" || !body.customer_email.includes("@"))) {
        return err(400, "invalid_request", "customer_email must be an email address.");
      }
      // Idempotency (CEO decision 2026-11-15): same rule as payment
      // links — a retry with the same key returns the original
      // invoice, never a second one. Backstopped by the unique index
      // (migration 20261272).
      const invIdemKey = readIdempotencyKey(req, body);
      if (invIdemKey instanceof Response) return invIdemKey;
      if (invIdemKey) {
        const { data: existingInv } = await db.from("developer_invoices")
          .select("*").eq("user_id", userId).eq("environment", modeOf(key))
          .eq("idempotency_key", invIdemKey).maybeSingle();
        if (existingInv) {
          return json(201, { data: invoiceOut(existingInv), mode: modeOf(key), environment: envOf(key) });
        }
      }
      const { data, error } = await db.from("developer_invoices").insert({
        user_id: userId,
        key_id: key.id,
        environment: modeOf(key),
        amount: amt,
        currency: invCurrency,
        description: typeof body.description === "string" ? body.description.slice(0, 500) : null,
        customer_email: typeof body.customer_email === "string" ? body.customer_email : null,
        metadata: body.metadata && typeof body.metadata === "object" ? body.metadata : {},
        idempotency_key: invIdemKey ?? null,
      }).select("*").single();
      if (error) {
        if (invIdemKey && (error as { code?: string }).code === "23505") {
          const { data: winnerInv } = await db.from("developer_invoices")
            .select("*").eq("user_id", userId).eq("environment", modeOf(key))
            .eq("idempotency_key", invIdemKey).maybeSingle();
          if (winnerInv) {
            return json(201, { data: invoiceOut(winnerInv), mode: modeOf(key), environment: envOf(key) });
          }
        }
        throw error;
      }
      const out = invoiceOut(data);
      await dispatchEvent(db, userId, "invoice.created", out, modeOf(key)).catch(() => []);
      return json(201, { data: out, mode: modeOf(key), environment: envOf(key) });
    }
    if (resource === "invoices" && method === "GET" && !sub) {
      const denied = requireScope(key, "invoices:read"); if (denied) return denied;
      const { data, error } = await db.from("developer_invoices")
        .select("*").eq("user_id", userId).eq("environment", modeOf(key))
        .order("created_at", { ascending: false }).limit(100);
      if (error) throw error;
      return json(200, { data: (data ?? []).map(invoiceOut), mode: modeOf(key), environment: envOf(key) });
    }
    if (resource === "invoices" && sub && method === "GET") {
      const denied = requireScope(key, "invoices:read"); if (denied) return denied;
      const { data, error } = await db.from("developer_invoices")
        .select("*").eq("id", sub).eq("user_id", userId).eq("environment", modeOf(key))
        .maybeSingle();
      if (error) throw error;
      if (!data) return err(404, "not_found", "Invoice not found in this environment.");
      return json(200, { data: invoiceOut(data), mode: modeOf(key), environment: envOf(key) });
    }
    if (resource === "invoices" && sub && parts[2] === "simulate-payment" && method === "POST") {
      // Sandbox simulation: the ONLY way a sandbox invoice settles.
      // Drives the invoice to paid and fires the normal webhook flow
      // (sandbox endpoints only, payload flagged simulated). No real
      // wallet, ledger or chain is touched — the effect is confined
      // to the developer_invoices row and the webhook delivery log.
      if (envOf(key) !== "sandbox") {
        return err(403, "simulation_not_available",
          "Simulation is a sandbox tool. Production invoices settle through real payments, never through this endpoint.");
      }
      const denied = requireScope(key, "invoices:create"); if (denied) return denied;
      const { data: inv, error: readErr } = await db.from("developer_invoices")
        .select("*").eq("id", sub).eq("user_id", userId).eq("environment", "test")
        .maybeSingle();
      if (readErr) throw readErr;
      if (!inv) return err(404, "not_found", "Invoice not found in the sandbox environment.");
      if (inv.status === "paid") {
        return json(200, { data: invoiceOut(inv), mode: modeOf(key), environment: envOf(key), simulated: true });
      }
      if (inv.status !== "open") {
        return err(400, "invalid_request", `A ${inv.status} invoice can't be paid.`);
      }
      const { data, error } = await db.from("developer_invoices")
        .update({ status: "paid", paid_at: new Date().toISOString(), updated_at: new Date().toISOString() })
        .eq("id", inv.id).select("*").single();
      if (error) throw error;
      const out = invoiceOut(data);
      await dispatchEvent(db, userId, "invoice.paid", { ...out, simulated: true }, "test").catch(() => []);
      return json(200, { data: out, mode: modeOf(key), environment: envOf(key), simulated: true });
    }

    // ── Mobile money collections (the merchant's own connected account) ──
    // The connector twin of the first-party collection flow: same
    // gates, same rail path, same settle funnel. The environment —
    // and therefore which of the merchant's connections is used —
    // comes ONLY from the key: a sandbox key runs against the
    // merchant's sandbox connection (the gateway's own test numbers;
    // no real phone is ever charged), a production key against the
    // production connection. Gate errors mirror the checkout's
    // truth: no business → business_not_set_up; not Zambian or the
    // toggle is off → not_entitled; entitled but nothing connected
    // for this environment → not_configured.
    if (resource === "mobile-money" && sub === "collections" && method === "POST" && !parts[2]) {
      const denied = requireScope(key, "mobile_money:create"); if (denied) return denied;
      const frozen = await frozenGuard(db, userId); if (frozen) return frozen;
      const environment = envOf(key);
      const { data: merchant } = await db.from("merchant_accounts")
        .select("address, mobile_money_enabled").eq("user_id", userId).maybeSingle();
      if (!merchant) {
        return err(400, "business_not_set_up",
          "Set up your business profile first — mobile money connects to your business.");
      }
      // deno-lint-ignore no-explicit-any
      if (countryToIso((merchant.address as any)?.country) !== "ZM") {
        return err(403, "not_entitled", "Mobile money is available to businesses registered in Zambia.");
      }
      if (!merchant.mobile_money_enabled) {
        return err(403, "not_entitled",
          "Mobile money isn't switched on for this business. It can be switched on in the business settings.");
      }
      if (body.currency !== undefined && body.currency !== null &&
        String(body.currency).toUpperCase() !== "ZMW") {
        return err(400, "invalid_request", "Mobile money collections are in ZMW.");
      }
      const amountCheck = validateFiatAmount(body.amount);
      if (!amountCheck.ok) return err(400, "invalid_request", amountCheck.error);
      const phone = typeof body.phone === "string" ? body.phone : "";
      if (!isValidZmPhone(phone)) {
        return err(400, "invalid_request", "Enter a valid Zambian mobile money number, like 0977123456.");
      }
      const operator = body.operator === "mtn" || body.operator === "airtel" || body.operator === "zamtel"
        ? body.operator
        : detectOperator(phone);
      if (!operator) {
        return err(400, "invalid_request", "That phone number doesn't look like an MTN, Airtel or Zamtel number.");
      }
      const connection = await loadConnection(db, userId, environment);
      if (!connection) return err(400, "not_configured", MOMO_NOT_CONFIGURED_MESSAGE);
      // The merchant's reference doubles as the idempotency key
      // (body.reference, body.idempotency_key, or the Idempotency-Key
      // header): replaying a create with the same reference returns
      // the original collection instead of charging the customer
      // twice.
      const clientKey =
        (typeof body.idempotency_key === "string" && body.idempotency_key) ||
        (typeof body.reference === "string" && body.reference) ||
        req.headers.get("idempotency-key") || "";
      if (clientKey && (clientKey.length < 8 || clientKey.length > 128)) {
        return err(400, "invalid_request", "reference / idempotency_key must be between 8 and 128 characters.");
      }
      const reference = generateCollectionReference();
      const result = await startCollection(db, connection, {
        merchantUserId: userId,
        accountId: null,
        amount: amountCheck.amount,
        phone,
        operator,
        environment,
        source: "direct",
        paymentLinkId: null,
        idempotencyKey: `api:${userId}:${clientKey || reference}`,
        reference,
      });
      if (result.kind === "conflict") return err(409, "idempotency_conflict", result.message);
      if (result.kind === "start_failed") return err(422, "collection_failed", result.message);
      const { data: row } = await db.from("momo_collections")
        .select(MOMO_COLUMNS).eq("reference", result.reference).maybeSingle();
      if (!row) throw new Error("collection row missing after start");
      if (row.status === "successful") await dispatchMomoCollectionSettled(db, userId, row);
      return json(result.kind === "existing" ? 200 : 201, {
        data: momoCollectionOut(row, userId, null),
        mode: modeOf(key), environment,
      });
    }

    // Collection status: accepts the platform reference (BMG-…) or
    // the merchant's own reference. Refreshes through the shared
    // helper — when the rail reports a terminal state the shared
    // settle funnel runs (wallet credited in full; the platform
    // charge recorded by the funnel, never by this endpoint) — and a
    // fresh settlement fires mobile_money.collection.completed once.
    if (resource === "mobile-money" && sub === "collections" && parts[2] && method === "GET") {
      const denied = requireScope(key, "mobile_money:read"); if (denied) return denied;
      const environment = envOf(key);
      const refParam = decodeURIComponent(parts[2]);
      let row = (await db.from("momo_collections")
        .select(MOMO_COLUMNS).eq("reference", refParam)
        .eq("user_id", userId).eq("environment", environment).maybeSingle()).data;
      if (!row) {
        row = (await db.from("momo_collections")
          .select(MOMO_COLUMNS).eq("idempotency_key", `api:${userId}:${refParam}`)
          .eq("user_id", userId).eq("environment", environment).maybeSingle()).data;
      }
      if (!row) return err(404, "not_found", "Mobile money collection not found in this environment.");
      let outcome;
      try {
        outcome = await refreshCollectionFromRail(db, row.reference);
      } catch {
        return err(502, "collection_status_unavailable",
          "We couldn't check that collection just now. Please try again in a moment.");
      }
      const fresh = (await db.from("momo_collections")
        .select(MOMO_COLUMNS).eq("id", row.id).maybeSingle()).data ?? row;
      if (outcome.just_settled) await dispatchMomoCollectionSettled(db, userId, fresh);
      if (outcome.just_failed && fresh.transaction_id) {
        // A failed collection is a failed payment: the merchant's
        // webhook hears payment_failed exactly once (claimed inside
        // the notifier, so a later poll stays silent).
        await notifyMerchantMomoOutcome(db, {
          merchantUserId: userId, transactionUuid: fresh.transaction_id, status: "failed",
        }).catch(() => []);
      }
      let walletBalance = outcome.wallet_balance;
      if (walletBalance === null && fresh.status !== "pending" && fresh.wallet_id) {
        const { data: wallet } = await db.from("wallets")
          .select("balance").eq("id", fresh.wallet_id).maybeSingle();
        walletBalance = wallet ? Number(wallet.balance) : null;
      }
      return json(200, {
        data: momoCollectionOut(fresh, userId, walletBalance),
        mode: modeOf(key), environment,
      });
    }

    // ── Webhooks (registered per environment; lists are segregated) ──
    // Registration is open to sandbox keys too: an endpoint created
    // with a sandbox key is stamped environment 'test' and can only
    // ever receive sandbox events (the dispatcher filters by
    // environment), which carry simulated money and no real data —
    // so pointing one at an attacker URL leaks nothing live. The
    // old requireLive gate made the documented sandbox webhook flow
    // unreachable: no sandbox endpoint could ever be registered
    // (and the dashboard insert stamps environment 'live' by
    // default), so simulate-payment and sandbox momo settlements
    // dispatched into the void (gate14, 2026-11-14). A production
    // key's endpoints still only ever receive live events.
    if (resource === "webhooks" && method === "GET") {
      const denied = requireScope(key, "webhooks:read"); if (denied) return denied;
      const { data, error } = await db.from("developer_webhooks")
        .select("id, url, events, is_active, environment, created_at").eq("user_id", userId)
        .eq("environment", modeOf(key))
        .order("created_at", { ascending: false });
      if (error) throw error;
      return json(200, {
        data: (data ?? []).map((h) => ({
          ...h,
          environment: modeToEnvironment(h.environment as string, null),
          livemode: h.environment === "live",
        })),
        mode: modeOf(key), environment: envOf(key),
      });
    }
    if (resource === "webhooks" && method === "POST" && !sub) {
      const denied = requireScope(key, "webhooks:write"); if (denied) return denied;
      const { url: hookUrl, events } = body;
      if (!hookUrl || typeof hookUrl !== "string") return err(400, "invalid_request", "url is required.");
      try { assertSafeWebhookUrl(hookUrl); } catch (e) {
        return err(400, "invalid_request",
          e instanceof Error && e.message.includes("HTTPS")
            ? "Webhook URLs must use HTTPS."
            : "Webhook URL host is not allowed (private, loopback and link-local addresses are refused).");
      }
      // Workstream E (security audit 2026-11-15): webhook registrations
      // were uncapped, and one test delivery fans out to EVERY active
      // endpoint (see dispatchEvent) — register N webhooks at a victim
      // URL and one /test call becomes N outbound POSTs. Cap: 20 active
      // endpoints per user per environment; deactivate one to add one.
      const { count: activeHooks } = await db.from("developer_webhooks")
        .select("id", { count: "exact", head: true })
        .eq("user_id", userId).eq("is_active", true).eq("environment", modeOf(key));
      if ((activeHooks ?? 0) >= 20) {
        return err(400, "webhook_limit_reached", "You already have 20 active webhook endpoints in this environment. Deactivate one before adding another.");
      }
      // Unknown event names are REJECTED whole, never filtered: the
      // old filter turned a typo-only subscription into [] — which
      // the dispatcher read as "all events". Omitted events means
      // all known events, stored explicitly.
      let evts: string[];
      if (events === undefined) {
        evts = [...KNOWN_EVENTS];
      } else if (!Array.isArray(events) || events.length === 0) {
        return err(400, "invalid_request",
          `events must be a non-empty array of event names. Known events: ${KNOWN_EVENTS.join(", ")}.`);
      } else {
        const unknown = events.filter(
          (e: unknown) => typeof e !== "string" || !KNOWN_EVENTS.includes(e as string),
        );
        if (unknown.length > 0) {
          return err(400, "unknown_event",
            `Unknown event name(s): ${unknown.map(String).join(", ")}. Known events: ${KNOWN_EVENTS.join(", ")}.`);
        }
        evts = [...new Set(events as string[])];
      }
      const secret = "whsec_" + Array.from(crypto.getRandomValues(new Uint8Array(24)))
        .map((b) => b.toString(16).padStart(2, "0")).join("");
      const { data, error } = await db.from("developer_webhooks").insert({
        user_id: userId, url: hookUrl, events: evts, secret, environment: modeOf(key),
      }).select("id, url, events, is_active, environment, created_at").single();
      if (error) throw error;
      return json(201, {
        data: {
          ...data, secret,
          environment: modeToEnvironment(data.environment as string, null),
          livemode: data.environment === "live",
        },
        mode: modeOf(key), environment: envOf(key),
        warning: "Copy the secret now — it will never be shown again." });
    }
    if (resource === "webhooks" && sub && method === "DELETE") {
      const denied = requireScope(key, "webhooks:write"); if (denied) return denied;
      const { data, error } = await db.from("developer_webhooks")
        .update({ is_active: false }).eq("id", sub).eq("user_id", userId)
        .eq("environment", modeOf(key)).select("id").single();
      if (error || !data) return err(404, "not_found", "Webhook endpoint not found in this environment.");
      return json(200, { data: { id: data.id, is_active: false } });
    }
    if (resource === "webhooks" && sub && parts[2] === "test" && method === "POST") {
      const denied = requireScope(key, "webhooks:write"); if (denied) return denied;
      // A sandbox key's test delivery only ever reaches its own
      // sandbox endpoints (the dispatcher filters by environment),
      // so it moves no live money and no live data. The delivery
      // must target one of THIS key's own endpoints: an id from
      // another merchant answers 404, never fires to a foreign URL.
      const { data: ownHook } = await db.from("developer_webhooks")
        .select("id").eq("id", sub).eq("user_id", userId)
        .eq("environment", modeOf(key)).maybeSingle();
      if (!ownHook) return err(404, "not_found", "Webhook endpoint not found in this environment.");
      // Workstream E (security audit 2026-11-15): test deliveries were
      // unthrottled (live-proven 8/8 in 15s, 0x429) and each one fans
      // out to every subscribed endpoint — a spam cannon against any
      // registered URL. 20 test pings per endpoint per hour is generous
      // for legitimate debugging; the per-key 600/hr cap still applies.
      const testOk = await withinLimit(db, `webhook_test:${sub}`, "webhook_test", 20, 60);
      if (!testOk) {
        return err(429, "rate_limited", "Too many test deliveries for this endpoint. Please wait a while before testing again.");
      }
      // Single-target delivery: a test ping fires ONLY the named
      // endpoint, never the account's whole fan-out (see dispatchEvent).
      const deliveries = await dispatchEvent(db, userId, "webhook.test", { ping: true, via: "developer-api" }, modeOf(key), sub);
      const mine = deliveries.filter((d: any) => d.webhook_id === sub);
      return json(200, { data: mine, mode: modeOf(key), environment: envOf(key) });
    }
    if (resource === "webhook-deliveries" && method === "GET") {
      const denied = requireScope(key, "webhooks:read"); if (denied) return denied;
      // Environment-segregated: a sandbox key sees only sandbox
      // deliveries, a production key only live ones. Filter on the
      // delivery's stamped environment, falling back to the owning
      // endpoint's environment for pre-20261290 rows.
      const { data: ownHooks } = await db.from("developer_webhooks")
        .select("id").eq("user_id", userId).eq("environment", modeOf(key));
      const ownHookIds = (ownHooks ?? []).map((h: any) => h.id);
      let q = db.from("developer_webhook_deliveries")
        .select("id, webhook_id, event_id, event_type, webhook_url, status, attempts, response_status, error_message, environment, created_at")
        .eq("user_id", userId).order("created_at", { ascending: false }).limit(100);
      q = ownHookIds.length > 0
        ? q.or(`environment.eq.${modeOf(key)},and(environment.is.null,webhook_id.in.(${ownHookIds.join(",")}))`)
        : q.eq("environment", modeOf(key));
      const { data, error } = await q;
      if (error) {
        // Pre-migration fallback: no environment column yet — the
        // endpoint-id filter alone still segregates.
        if (ownHookIds.length === 0) {
          return json(200, { data: [], mode: modeOf(key), environment: envOf(key) });
        }
        const { data: legacyData, error: legacyError } = await db
          .from("developer_webhook_deliveries")
          .select("id, webhook_id, event_id, event_type, webhook_url, status, attempts, response_status, error_message, created_at")
          .eq("user_id", userId).in("webhook_id", ownHookIds)
          .order("created_at", { ascending: false }).limit(100);
        if (legacyError) throw legacyError;
        return json(200, { data: legacyData, mode: modeOf(key), environment: envOf(key) });
      }
      return json(200, { data, mode: modeOf(key), environment: envOf(key) });
    }

    return err(404, "not_found", `No route for ${method} /${parts.join("/")}. See the OpenAPI spec for the shipped surface.`);
  } catch (e) {
    const message = publicErrorMessage(e, "Unexpected error", [
      "collection row missing after start",
    ]);
    return err(500, "internal_error", message);
  }
});
