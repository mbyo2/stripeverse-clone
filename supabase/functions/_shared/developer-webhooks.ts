// Developer webhook machinery — shared by the developer-api edge
// function (transfers / link creation / test pings) and the
// payment-link-checkout function (payment_link.paid on settlement).
//
// One implementation, deliberately free of Deno-specific APIs (only
// WebCrypto / fetch / AbortSignal, all present in Node ≥ 19 too) so
// the vitest suite can exercise the exact code the edge functions run.
//
// Delivery contract (hardened 2026-12-20, world-release fix wave D):
//   - Subscriptions live in public.developer_webhooks; an endpoint
//     receives an event ONLY when its `events` list names the event
//     type. An empty list means NO events — it used to mean "all",
//     which inverted a typo'd subscription into a firehose of live
//     payment data. Registration now rejects unknown event names.
//   - Every delivery is signed HMAC-SHA256 over `<t>.<body>` where t
//     is the unix send time (header X-BMaGlass-Signature:
//     t=<unix>,v1=<hex>, plus X-BMaGlass-Timestamp). Receivers MUST
//     reject deliveries whose t is outside a 5-minute window — a
//     captured delivery can no longer replay forever. One event id
//     per event, shared by every endpoint it reaches.
//   - The delivery row is ENQUEUED in
//     public.developer_webhook_deliveries (status 'pending') BEFORE
//     the first send attempt; a failed attempt schedules a retry
//     (status 'retrying', next_retry_at, exponential backoff, max 5
//     attempts) drained by process-webhook-retries. Delivery is
//     at-least-once: receivers dedupe on the event id.
//   - Endpoint URLs pass assertSafeWebhookUrl (SSRF) at registration
//     AND at every send, and fetches never follow redirects
//     (redirect: "manual" — a 30x to a private address is a failed
//     delivery, not a followed one).
//
// payment_link.paid exactly-once: settlement of a payment link is
// anchored to the owner-side ledger row the settlement RPC creates
// (transactions.uuid_id, stable across idempotent replays of the same
// settlement). dispatchPaymentLinkPaid claims that anchor in
// public.payment_link_paid_dispatches (PRIMARY KEY) before sending —
// only the first caller across any number of retries, replays or
// duplicate checkout invocations dispatches; everyone else is a no-op.

export const KNOWN_DEVELOPER_EVENTS = [
  "transaction.completed",
  "payment_link.created",
  "payment_link.paid",
  "invoice.created",
  "invoice.paid",
  "mobile_money.collection.completed",
  // Custodial stablecoin (USDT) lifecycle (stream F, 2026-12-20).
  // deposit.credited: watcher credited a confirmed deposit exactly
  // once. withdrawal.queued: a withdrawal reserved + queued (app or
  // API). withdrawal.confirmed/failed: admin recorded the broadcast
  // outcome. convert.completed: an atomic convert executed.
  "stablecoin.deposit.credited",
  "stablecoin.withdrawal.queued",
  "stablecoin.withdrawal.confirmed",
  "stablecoin.withdrawal.failed",
  "stablecoin.convert.completed",
  "webhook.test",
];

import { assertSafeWebhookUrl } from "./url-guard.ts";

export const WEBHOOK_MAX_ATTEMPTS = 5;
/** Receivers reject signatures older/newer than this (seconds). */
export const WEBHOOK_REPLAY_WINDOW_SECONDS = 300;

/** Exponential backoff before the next retry (attempt is 1-based count
 *  of attempts already made): 1m, 5m, 25m, ~2h. */
export function webhookRetryDelaySeconds(attemptsMade: number): number {
  return Math.min(60 * 5 ** Math.max(0, attemptsMade - 1), 2 * 60 * 60);
}

/** Timestamped signature header value: t=<unix>,v1=HMAC(secret, t.body). */
export async function webhookSignatureHeader(
  secret: string,
  body: string,
  unixSeconds: number,
): Promise<string> {
  const v1 = await hmacHex(secret, `${unixSeconds}.${body}`);
  return `t=${unixSeconds},v1=${v1}`;
}

export async function hmacHex(secret: string, body: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(body));
  return Array.from(new Uint8Array(sig)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

// deno-lint-ignore no-explicit-any
type Db = any;

export interface WebhookDispatchResult {
  webhook_id: string;
  delivery_id: string | null;
  status: string;
  response_status: number | null;
}

/** Sign + deliver one event to every subscribed active endpoint of the
 *  account, logging each attempt. Mirrors the behaviour the
 *  developer-api shipped with; never throws for a failed delivery
 *  (a dead endpoint is a logged "failed" row, not an exception).
 *
 *  `onlyWebhookId` (workstream E, 2026-11-15): when set, deliver ONLY
 *  to that endpoint. The developer-api /test route passes it so a test
 *  ping can never fan out to the account's whole endpoint list — the
 *  fan-out made one test call N outbound POSTs (spam cannon). All
 *  settlement emitters omit it and keep the full fan-out. */
export async function dispatchEvent(
  db: Db,
  userId: string,
  eventType: string,
  // deno-lint-ignore no-explicit-any
  data: any,
  // Environment segregation (2026-11-09): when given ('test' |
  // 'live'), only endpoints registered in that environment receive
  // the event. Omitted = legacy behaviour (all of the account's
  // endpoints), used by production settlement paths whose endpoints
  // predate environments.
  environment?: string,
  onlyWebhookId?: string,
): Promise<WebhookDispatchResult[]> {
  const { data: hooks } = await db.from("developer_webhooks")
    .select("*").eq("user_id", userId).eq("is_active", true);
  // One event, one id — every endpoint (and every retry) carries the
  // same id so receivers can dedupe at-least-once delivery.
  const event = {
    id: `evt_${crypto.randomUUID()}`,
    type: eventType,
    created: new Date().toISOString(),
    data,
  };
  const body = JSON.stringify(event);
  const targets = (hooks ?? []).filter((hook: any) => {
    if (onlyWebhookId && hook.id !== onlyWebhookId) return false;
    if (environment && hook.environment && hook.environment !== environment) return false;
    // Empty/missing events = subscribed to NOTHING (never "all").
    if (!Array.isArray(hook.events) || !hook.events.includes(eventType)) return false;
    return true;
  });
  // Parallel with a bounded fan-out: one dead endpoint (10s timeout)
  // must not stall the payer's checkout behind every other endpoint.
  return await Promise.all(targets.map(async (hook: any): Promise<WebhookDispatchResult> => {
    // ── Enqueue first ─────────────────────────────────────────────
    // The pending row IS the retry queue entry: if this process dies
    // after the claim (payment_link.paid) but before/without a
    // successful send, process-webhook-retries still delivers.
    const enqueue = {
      webhook_id: hook.id, user_id: userId, event_id: event.id, event_type: eventType,
      webhook_url: hook.url, payload: event, status: "pending", attempts: 0,
      environment: hook.environment ?? environment ?? null,
      next_retry_at: new Date().toISOString(),
    };
    let { data: logRow, error: enqueueError } = await db
      .from("developer_webhook_deliveries").insert(enqueue).select("id").single();
    if (enqueueError) {
      // Pre-migration fallback (20261290 adds environment/next_retry_at):
      // log with the legacy column set so delivery still happens; the
      // retry queue lights up once the migration lands.
      const legacy = { ...enqueue } as Record<string, unknown>;
      delete legacy.environment; delete legacy.next_retry_at;
      ({ data: logRow, error: enqueueError } = await db
        .from("developer_webhook_deliveries").insert(legacy).select("id").single());
    }
    if (enqueueError || !logRow?.id) {
      throw new Error(
        `webhook delivery enqueue failed: ${enqueueError?.message ?? enqueueError ?? "no row"}`,
      );
    }
    const deliveryId = logRow.id as string;

    let status = "failed";
    let responseStatus: number | null = null;
    let errorMessage: string | null = null;
    try {
      assertSafeWebhookUrl(hook.url);
      const t = Math.floor(Date.now() / 1000);
      const signature = await webhookSignatureHeader(hook.secret, body, t);
      const res = await fetch(hook.url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-BMaGlass-Signature": signature,
          "X-BMaGlass-Timestamp": String(t),
          "X-BMaGlass-Event": eventType,
          "X-BMaGlass-Delivery": event.id,
        },
        body,
        redirect: "manual",
        signal: AbortSignal.timeout(10_000),
      });
      responseStatus = res.status;
      await res.text().catch(() => "");
      // res.ok is false for 30x under redirect:"manual" in Deno/Node —
      // a redirect is a failed delivery, never followed to a private host.
      status = res.ok ? "delivered" : "failed";
      if (!res.ok) errorMessage = `HTTP ${res.status}`;
    } catch (e) {
      errorMessage = e instanceof Error ? e.message : "network error";
    }
    const attempts = 1;
    const finalStatus = status === "delivered"
      ? "delivered"
      : attempts >= WEBHOOK_MAX_ATTEMPTS ? "failed" : "retrying";
    const update: Record<string, unknown> = {
      status: finalStatus, attempts,
      response_status: responseStatus, error_message: errorMessage,
      last_attempt_at: new Date().toISOString(),
      next_retry_at: finalStatus === "retrying"
        ? new Date(Date.now() + webhookRetryDelaySeconds(attempts) * 1000).toISOString()
        : null,
    };
    const { error: updateError } = await db.from("developer_webhook_deliveries")
      .update(update).eq("id", deliveryId);
    if (updateError) {
      // Legacy column set fallback; if even that fails the row stays
      // 'pending' and the retry cron redelivers (at-least-once).
      const legacy = { ...update };
      delete legacy.last_attempt_at; delete legacy.next_retry_at;
      await db.from("developer_webhook_deliveries")
        .update(legacy).eq("id", deliveryId).then(() => {}, () => {});
    }
    return { webhook_id: hook.id, delivery_id: deliveryId, status: finalStatus, response_status: responseStatus };
  }));
}

export interface PaymentLinkPaidSettlement {
  /** Owner-side ledger row (transactions.uuid_id) created by the
   *  settlement — the exactly-once anchor. */
  ownerTransactionId: string;
  /** Payer-side ledger row, when the payer has one (wallet payments). */
  payerTransactionId?: string | null;
  /** The link's price — what the payment was FOR. */
  amount: number;
  currency: string;
  paymentMethod: string;
  /** Who bore the platform fee: the link's stored choice, enforced
   *  server-side at settlement (seller | buyer). */
  feePayer: string;
  /** The platform fee the settlement actually took. */
  feeAmount: number;
  /** What the buyer actually paid in total: the price when the
   *  seller bore the fee, price + fee when the buyer did. Lets a
   *  shop connector reconcile the buyer's paid total against its
   *  order total (+ the fee it added at checkout, where it did). */
  totalCharged: number;
  /** ISO timestamp of the settlement. */
  settledAt: string;
}

export interface PaymentLinkPaidLink {
  id: string;
  link_code: string;
  title: string;
  user_id: string;
  payment_count?: number | null;
  total_collected?: number | string | null;
  // deno-lint-ignore no-explicit-any
  metadata?: Record<string, any> | null;
}

export interface PaymentLinkPaidOutcome {
  dispatched: boolean;
  /** True when this call lost the claim (a previous call already
   *  dispatched for this settlement) — the expected replay outcome. */
  alreadyDispatched: boolean;
  deliveries: WebhookDispatchResult[];
}

/**
 * Emit `payment_link.paid` for one settled payment link — exactly once
 * per settlement, however many times the settlement is replayed.
 *
 * The payload `data` mirrors payment_link.created's link fields and
 * adds the settlement facts a shop connector needs to complete an
 * order immediately: the link's public code (order identity is the
 * merchant's link ↔ order mapping), the amount and currency, the
 * fee truth (fee_payer, fee_amount, and total_charged — what the
 * buyer actually paid), the owner-side transaction id, and the
 * link's merchant-supplied `reference`/`metadata` when present.
 */
export async function dispatchPaymentLinkPaid(
  db: Db,
  link: PaymentLinkPaidLink,
  settlement: PaymentLinkPaidSettlement,
): Promise<PaymentLinkPaidOutcome> {
  // ── Exactly-once claim ──────────────────────────────────────────
  // INSERT against the PRIMARY KEY anchor; a conflict (Postgres
  // 23505, surfaced by PostgREST in error.code) means this settlement
  // was already dispatched — by an earlier invocation, a retry, or an
  // idempotent replay of the settlement itself.
  const { error: claimError } = await db
    .from("payment_link_paid_dispatches")
    .insert({
      owner_transaction_id: settlement.ownerTransactionId,
      link_id: link.id,
      user_id: link.user_id,
    });
  if (claimError) {
    if ((claimError as { code?: string }).code === "23505") {
      return { dispatched: false, alreadyDispatched: true, deliveries: [] };
    }
    throw new Error(`payment_link.paid claim failed: ${claimError.message ?? claimError}`);
  }

  const reference =
    link.metadata && typeof link.metadata.reference === "string"
      ? link.metadata.reference
      : null;
  const data = {
    payment_link_id: link.id,
    link_code: link.link_code,
    title: link.title,
    amount: settlement.amount,
    currency: settlement.currency,
    fee_payer: settlement.feePayer,
    fee_amount: settlement.feeAmount,
    total_charged: settlement.totalCharged,
    transaction_id: settlement.ownerTransactionId,
    payer_transaction_id: settlement.payerTransactionId ?? null,
    payment_method: settlement.paymentMethod,
    payment_count: link.payment_count != null ? Number(link.payment_count) : null,
    total_collected: link.total_collected != null ? Number(link.total_collected) : null,
    reference,
    metadata: link.metadata ?? null,
    settled_at: settlement.settledAt,
  };

  try {
    // Live settlement: sandbox ('test') endpoints must never receive
    // live payment data; legacy endpoints with no environment still do.
    const deliveries = await dispatchEvent(db, link.user_id, "payment_link.paid", data, "live");
    return { dispatched: true, alreadyDispatched: false, deliveries };
  } catch (e) {
    // Dispatch blew up before any delivery row was written (e.g. the
    // subscriptions read failed). Release the claim so a later
    // invocation of the same settlement can retry the event, then
    // propagate — the caller decides whether to swallow (the checkout
    // does: money already moved; the event is best-effort there).
    await db.from("payment_link_paid_dispatches")
      .delete().eq("owner_transaction_id", settlement.ownerTransactionId)
      .then(() => {}, () => {});
    throw e;
  }
}

/**
 * Claim an exactly-once developer-event announcement in
 * public.developer_event_dispatches. Returns true only for the first
 * caller; a 23505 conflict (already announced) and any other claim
 * error both return false — fail closed, a missed event beats a
 * duplicate for accounting consumers. Money has already moved by the
 * time emitters call this; the event is best-effort on top.
 */
export async function claimEventDispatch(
  db: Db,
  eventKey: string,
  userId: string,
): Promise<boolean> {
  const { error } = await db
    .from("developer_event_dispatches")
    .insert({ event_key: eventKey, user_id: userId });
  if (!error) return true;
  if ((error as { code?: string }).code !== "23505") {
    console.error("event dispatch claim failed:", error.message ?? error);
  }
  return false;
}

/** Claim + dispatch a stablecoin lifecycle event exactly once.
 *  Production only: sandbox keys never create real stablecoin
 *  objects, so there is no sandbox variant of these events. */
export async function dispatchStablecoinEvent(
  db: Db,
  userId: string,
  eventType: string,
  // deno-lint-ignore no-explicit-any
  data: any,
  anchorId: string,
): Promise<boolean> {
  const claimed = await claimEventDispatch(db, `${eventType}:${anchorId}`, userId);
  if (!claimed) return false;
  await dispatchEvent(db, userId, eventType, data, "live").catch(() => []);
  return true;
}
