// Typed client for stablecoin POS + payment-link checkout
// (Stream E, 2026-12-20). BACKEND CONTRACT: PROPOSED, not yet live.
//
// Custodial USDT is built-but-disabled (docs/CUSTODIAL-USDT.md) and
// no edge function advertises stablecoin checkout today. This
// client therefore follows the hide-unfinished rule strictly:
//
//   * A stablecoin option is rendered ONLY when the server's own
//     payload advertises it (`stablecoin` capability object below).
//   * Nothing here fabricates availability, addresses, quotes or
//     payment states. Mocks exist in tests only, never in prod.
//   * When the backend ships, it must implement exactly these
//     shapes (see ~/workspace/bmaglass-custodial-p2p-global-
//     2026-12-20/05-p2p-frontend.md for the full contract):
//
//   payment-link-checkout  { action: "describe" }  →
//     { ..., stablecoin: StablecoinCapability | null }
//   payment-link-checkout  { action: "stablecoin_intent",
//       link_code, asset, chain, amount?, email?,
//       idempotency_key } → { intent: StablecoinIntent }
//   payment-link-checkout  { action: "stablecoin_status",
//       intent_id } → { intent: StablecoinIntent }
//   pos  { action: "stablecoin_capabilities" } →
//     { stablecoin: StablecoinCapability | null }
//   pos  { action: "create_stablecoin_request", asset, chain,
//       amount_micro | fiat_amount_zmw, merchant_reference,
//       expiry_minutes, idempotency_key } → { request: ... }
//   pos  { action: "stablecoin_request_status", request_id }
//
//   p2p  { action: "rate_counterparty", order_id, stars (1-5),
//       comment?, idempotency_key }   (ratings; gated the same way
//       via describe-style flag on the order payload — see
//       fetchRatingCapability in p2pService additions)

import { supabase } from "@/integrations/supabase/client";
import { toUserFacingError } from "@/utils/userFacingError";

export type StablecoinAsset = "USDT" | "USDC";

export interface StablecoinChainOption {
  chain: string;
  label: string;
  /** Exact token contract the payer must send — wrong-contract
   *  sends are not credited (CUSTODIAL-USDT.md). */
  contract: string;
  decimals: number;
  required_confirmations: number;
}

export interface StablecoinAssetOption {
  asset: StablecoinAsset;
  chains: StablecoinChainOption[];
  /** Platform fee in basis points, server-set. */
  fee_bps: number;
  fee_bearer: "buyer" | "seller";
  min_amount_micro: number;
  max_amount_micro: number | null;
}

export interface StablecoinCapability {
  assets: StablecoinAssetOption[];
}

export type StablecoinIntentStatus =
  | "awaiting_payment"
  | "detected"
  | "confirming"
  | "paid"
  | "underpaid"
  | "overpaid"
  | "expired"
  | "cancelled";

export interface StablecoinIntent {
  id: string;
  asset: StablecoinAsset;
  chain: string;
  /** Address the payer sends to (per-intent or per-merchant). */
  deposit_address: string;
  contract: string;
  /** Exact amount to send, micro-units, fee included per bearer. */
  amount_due_micro: number;
  price_micro: number;
  fee_micro: number;
  fee_bearer: "buyer" | "seller";
  status: StablecoinIntentStatus;
  confirmations: number;
  required_confirmations: number;
  tx_hash: string | null;
  expires_at: string;
  created_at: string;
}

/**
 * Parse a capability payload defensively. Anything malformed,
 * empty, or for an asset/chain we cannot present safely reads as
 * "not available" — the tile simply does not render.
 */
export function parseStablecoinCapability(
  raw: unknown,
): StablecoinCapability | null {
  if (!raw || typeof raw !== "object") return null;
  const assetsRaw = (raw as { assets?: unknown }).assets;
  if (!Array.isArray(assetsRaw)) return null;
  const assets: StablecoinAssetOption[] = [];
  for (const a of assetsRaw) {
    if (!a || typeof a !== "object") continue;
    const rec = a as Record<string, unknown>;
    if (rec.asset !== "USDT" && rec.asset !== "USDC") continue;
    if (!Array.isArray(rec.chains)) continue;
    const chains: StablecoinChainOption[] = [];
    for (const c of rec.chains) {
      if (!c || typeof c !== "object") continue;
      const cr = c as Record<string, unknown>;
      if (
        typeof cr.chain !== "string" ||
        typeof cr.contract !== "string" ||
        !cr.contract
      ) {
        continue;
      }
      chains.push({
        chain: cr.chain,
        label: typeof cr.label === "string" ? cr.label : cr.chain,
        contract: cr.contract,
        decimals: typeof cr.decimals === "number" ? cr.decimals : 6,
        required_confirmations:
          typeof cr.required_confirmations === "number"
            ? cr.required_confirmations
            : 1,
      });
    }
    if (chains.length === 0) continue;
    assets.push({
      asset: rec.asset,
      chains,
      fee_bps: typeof rec.fee_bps === "number" ? rec.fee_bps : 0,
      fee_bearer: rec.fee_bearer === "buyer" ? "buyer" : "seller",
      min_amount_micro:
        typeof rec.min_amount_micro === "number" ? rec.min_amount_micro : 0,
      max_amount_micro:
        typeof rec.max_amount_micro === "number" ? rec.max_amount_micro : null,
    });
  }
  return assets.length > 0 ? { assets } : null;
}

async function invoke<T>(
  fn: string,
  body: Record<string, unknown>,
  fallback: string,
): Promise<T> {
  const { data, error } = await supabase.functions.invoke(fn, { body });
  if (error) {
    const context = (error as { context?: Response }).context;
    if (context) {
      try {
        const parsed = await context.clone().json();
        if (parsed?.error) throw new Error(toUserFacingError(parsed.error, fallback));
      } catch (e) {
        if (e instanceof Error && e.message) throw e;
      }
    }
    throw new Error(toUserFacingError(error.message, fallback));
  }
  if (data?.error) throw new Error(toUserFacingError(data.error, fallback));
  return data as T;
}

/** POS capability probe. Silent-null on ANY failure: today the
 *  action does not exist, and "not advertised" is the truth. */
export async function fetchPosStablecoinCapability(): Promise<StablecoinCapability | null> {
  try {
    const data = await invoke<{ stablecoin?: unknown }>(
      "pos",
      { action: "stablecoin_capabilities" },
      "Stablecoin POS is not available.",
    );
    return parseStablecoinCapability(data?.stablecoin);
  } catch {
    return null;
  }
}

export interface PosStablecoinRequest extends StablecoinIntent {
  merchant_reference: string;
}

export async function createPosStablecoinRequest(input: {
  asset: StablecoinAsset;
  chain: string;
  amountMicro: number;
  merchantReference: string;
  expiryMinutes: number;
  idempotencyKey: string;
}): Promise<PosStablecoinRequest> {
  const data = await invoke<{ request: PosStablecoinRequest }>(
    "pos",
    {
      action: "create_stablecoin_request",
      asset: input.asset,
      chain: input.chain,
      amount_micro: input.amountMicro,
      merchant_reference: input.merchantReference,
      expiry_minutes: input.expiryMinutes,
      idempotency_key: input.idempotencyKey,
    },
    "We couldn't create the stablecoin request. Please try again.",
  );
  return data.request;
}

export async function createLinkStablecoinIntent(input: {
  linkCode: string;
  asset: StablecoinAsset;
  chain: string;
  /** Fiat amount for any-amount links; omitted for fixed links. */
  amount?: number;
  email?: string;
  idempotencyKey: string;
}): Promise<StablecoinIntent> {
  const data = await invoke<{ intent: StablecoinIntent }>(
    "payment-link-checkout",
    {
      action: "stablecoin_intent",
      link_code: input.linkCode,
      asset: input.asset,
      chain: input.chain,
      ...(input.amount !== undefined ? { amount: input.amount } : {}),
      ...(input.email ? { email: input.email } : {}),
      idempotency_key: input.idempotencyKey,
    },
    "We couldn't start the stablecoin payment. Please try again.",
  );
  return data.intent;
}

export async function fetchLinkStablecoinIntent(
  intentId: string,
): Promise<StablecoinIntent> {
  const data = await invoke<{ intent: StablecoinIntent }>(
    "payment-link-checkout",
    { action: "stablecoin_status", intent_id: intentId },
    "We couldn't check the payment status.",
  );
  return data.intent;
}
