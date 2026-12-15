// Bill payments via Lenco's Bill Payments API — GATED.
//
// Probed 2026-12-15: our Zambia Lenco key is refused bill-pay access
// (403, errorCode 13 "does not have permission to access bill
// payments"). This function therefore:
//   * catalogue / verify-customer: read-only proxies that answer
//     honestly (503 bill_payments_not_enabled) until Lenco grants
//     permission — they move no money;
//   * pay: refuses until LENCO_BILLPAY_ENABLED=true, which is only
//     set after permission + sandbox E2E proof + funded debit
//     account. The debit/refund flow is specified in
//     docs/bill-pay-design.md and is NOT implemented here, so no
//     unproven money path can ship.
//
// Secrets (names only): LENCO_BILLPAY_SECRET_KEY,
// LENCO_BILLPAY_ENVIRONMENT (sandbox|production),
// LENCO_BILLPAY_ACCOUNT_ID, LENCO_BILLPAY_ENABLED.
import { serve } from "https://deno.land/std@0.177.0/http/server.ts";
import { requireAuth } from "../_shared/auth.ts";
import {
  billPayGate,
  lencoBillsBaseUrl,
  mapLencoBillsError,
  validateCustomerId,
} from "../_shared/bill-payments.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });

async function lencoBills(path: string, secret: string, environment: string) {
  const res = await fetch(`${lencoBillsBaseUrl(environment)}${path}`, {
    headers: {
      Authorization: `Bearer ${secret}`,
      Accept: "application/json",
      "User-Agent": "BMaGlassPay/1.0",
    },
  });
  const body = await res.json().catch(() => null);
  return { status: res.status, body };
}

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  const auth = await requireAuth(req, corsHeaders);
  if ("response" in auth && !auth.user) return auth.response!;

  const body = await req.json().catch(() => null);
  const action = String(body?.action ?? "");
  if (!["catalogue", "verify-customer", "pay"].includes(action)) {
    return json({ error: "Unknown action" }, 400);
  }

  const secret = Deno.env.get("LENCO_BILLPAY_SECRET_KEY") ?? "";
  const environment = Deno.env.get("LENCO_BILLPAY_ENVIRONMENT") ?? "sandbox";
  const gate = billPayGate({
    secretConfigured: secret.length > 0,
    enabledFlag: Deno.env.get("LENCO_BILLPAY_ENABLED") === "true",
    action: action as "catalogue" | "verify-customer" | "pay",
  });
  if (gate.state !== "ready") {
    return json({ error: gate.message, code: `bill_payments_${gate.state}` }, 503);
  }

  if (action === "pay") {
    // Enabled flag is set but the money flow must be implemented and
    // sandbox-proven in the same change that flips it (design doc).
    return json(
      { error: "Bill payments are not live yet. No money will be taken.", code: "bill_payments_not_enabled" },
      503,
    );
  }

  if (action === "catalogue") {
    const { status, body: lencoBody } = await lencoBills("/bills/products", secret, environment);
    if (status !== 200 || !lencoBody?.status) {
      const mapped = mapLencoBillsError(status, lencoBody);
      return json({ error: mapped.message, code: mapped.code }, mapped.httpStatus);
    }
    return json({ products: lencoBody.data?.products ?? [] });
  }

  // verify-customer
  const customerId = validateCustomerId(body?.customerId);
  const productId = typeof body?.productId === "string" ? body.productId.trim() : "";
  if (!customerId || !productId) {
    return json({ error: "A valid account/meter/phone number and biller are required." }, 400);
  }
  const qs = new URLSearchParams({ customerId, productId });
  const { status, body: lencoBody } = await lencoBills(
    `/bills/verify-customer?${qs.toString()}`,
    secret,
    environment,
  );
  if (status !== 200 || !lencoBody?.status) {
    const mapped = mapLencoBillsError(status, lencoBody);
    return json({ error: mapped.message, code: mapped.code }, mapped.httpStatus);
  }
  return json({ customer: lencoBody.data ?? null });
});
