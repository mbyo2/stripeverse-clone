// Bill-aggregator adapter — provider interface front door, GATED.
//
// Providers:
//   * lenco     — Lenco Bill Payments API behind the existing
//                 permission gate (our Zambia key was refused with
//                 errorCode 13 on 2026-12-15). Catalogue/verify are
//                 read-only probes; pay/refund stay refused until
//                 LENCO_BILLPAY_ENABLED=true + funded lenco_zmw
//                 float + sandbox E2E proof.
//   * aggregator— generic stub (Kazang/Sampay/Ontech-class). Refuses
//                 not_configured: no contract, no credentials, no
//                 fake success. A real client replaces the stub
//                 only after a CEO contract (BILL-AGGREGATOR.md).
//
// Enablement (all required for pay/refund): credentials secret +
// enable flag + float_check(rail) configured with balance > 0.
// This function never debits a user wallet; the wallet debit/refund
// flow ships in the same change that first enables pay, sandbox-
// proven (docs/float-and-bill-aggregator.md).
//
// Secrets (names only): BILL_AGGREGATOR_PROVIDER (lenco|aggregator),
// LENCO_BILLPAY_SECRET_KEY / _ENVIRONMENT / _ACCOUNT_ID / _ENABLED,
// BILL_AGGREGATOR_API_KEY, BILL_AGGREGATOR_ENABLED.
import { serve } from "https://deno.land/std@0.177.0/http/server.ts";
import { requireAuth } from "../_shared/auth.ts";
import { getServiceRoleClient } from "../_shared/supabase-client.ts";
import {
  lencoBillsBaseUrl,
  mapBillStatus,
  mapLencoBillsError,
  validateCustomerId,
} from "../_shared/bill-payments.ts";
import {
  BillAggregatorNotConfigured,
  billAggregatorGate,
  billProviderFloatRail,
  createUnconfiguredProvider,
  mapLencoProduct,
  type BillAggregatorAction,
  type BillAggregatorProvider,
} from "../_shared/bill-aggregator.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });

function lencoProvider(secret: string, environment: string): BillAggregatorProvider {
  const call = async (path: string, init?: RequestInit) => {
    const res = await fetch(`${lencoBillsBaseUrl(environment)}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${secret}`,
        Accept: "application/json",
        "Content-Type": "application/json",
        "User-Agent": "BMaGlassPay/1.0",
      },
    });
    const body = await res.json().catch(() => null);
    if (res.status !== 200 || !body?.status) {
      const mapped = mapLencoBillsError(res.status, body);
      throw Object.assign(new Error(mapped.message), { code: mapped.code, httpStatus: mapped.httpStatus });
    }
    return body.data ?? {};
  };
  return {
    name: "lenco",
    async catalogue() {
      const data = await call("/bills/products");
      const products = Array.isArray(data.products) ? data.products : [];
      return products.map((p: Record<string, unknown>) => mapLencoProduct(p));
    },
    async verifyCustomer(productId, customerId) {
      const qs = new URLSearchParams({ customerId, productId });
      const data = await call(`/bills/verify-customer?${qs.toString()}`);
      return {
        customerId,
        customerName: typeof data.customerName === "string" ? data.customerName : null,
        balanceMinor: data.balance == null ? null : Math.round(Number(data.balance) * 100),
      };
    },
    async pay(req) {
      const accountId = Deno.env.get("LENCO_BILLPAY_ACCOUNT_ID") ?? "";
      const data = await call("/bills", {
        method: "POST",
        body: JSON.stringify({
          productId: req.productId,
          customerId: req.customerId,
          debitAccountId: accountId,
          amount: req.amountMinor / 100,
          reference: req.reference,
        }),
      });
      return {
        providerReference: String(data.reference ?? req.reference),
        status: mapBillStatus(data.status) === "refunded" ? "failed" : mapBillStatus(data.status),
        token: typeof data.instructions === "string" ? data.instructions : null,
        commissionMinor: data.commission == null ? null : Math.round(Number(data.commission) * 100),
      };
    },
    async status(providerReference) {
      const data = await call(`/bills/status/${encodeURIComponent(providerReference)}`);
      return {
        providerReference,
        status: mapBillStatus(data.status) === "refunded" ? "failed" : mapBillStatus(data.status),
        token: typeof data.instructions === "string" ? data.instructions : null,
        commissionMinor: data.commission == null ? null : Math.round(Number(data.commission) * 100),
      };
    },
    async refund() {
      // Lenco bills have no documented refund endpoint; a failed bill
      // is refunded to the user wallet by our own ledger flow, never
      // claimed as a provider refund.
      throw Object.assign(
        new Error("Provider refunds are not available for this biller. No money has moved."),
        { code: "refund_not_supported", httpStatus: 501 },
      );
    },
  };
}

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  const auth = await requireAuth(req, corsHeaders);
  if ("response" in auth && !auth.user) return auth.response!;

  const body = await req.json().catch(() => null);
  const action = String(body?.action ?? "") as BillAggregatorAction;
  if (!["catalogue", "verify-customer", "pay", "status", "refund"].includes(action)) {
    return json({ error: "Unknown action" }, 400);
  }

  const providerName = (Deno.env.get("BILL_AGGREGATOR_PROVIDER") ?? "lenco").toLowerCase();
  const isLenco = providerName === "lenco";
  const secret = isLenco
    ? Deno.env.get("LENCO_BILLPAY_SECRET_KEY") ?? ""
    : Deno.env.get("BILL_AGGREGATOR_API_KEY") ?? "";
  const enabledFlag = isLenco
    ? Deno.env.get("LENCO_BILLPAY_ENABLED") === "true"
    : Deno.env.get("BILL_AGGREGATOR_ENABLED") === "true";

  // Float gate reads the real recorded float (migration 20261286).
  // A missing table/RPC (pre-migration) reads as unconfigured.
  let floatConfigured = false;
  let floatBalanceMinor = 0;
  try {
    const svc = getServiceRoleClient();
    const { data } = await svc.rpc("float_check", {
      p_rail: billProviderFloatRail(providerName),
      p_amount_minor: 0,
    });
    floatConfigured = data?.configured === true;
    floatBalanceMinor = Number(data?.balance_minor ?? 0);
  } catch {
    floatConfigured = false;
    floatBalanceMinor = 0;
  }

  const gate = billAggregatorGate({
    credentialsConfigured: secret.length > 0,
    enabledFlag,
    floatConfigured,
    floatBalanceMinor,
    action,
  });
  if (gate.state !== "ready") {
    return json({ error: gate.message, code: `bill_payments_${gate.state}` }, 503);
  }

  const provider: BillAggregatorProvider = isLenco
    ? lencoProvider(secret, Deno.env.get("LENCO_BILLPAY_ENVIRONMENT") ?? "sandbox")
    : createUnconfiguredProvider(providerName);

  try {
    switch (action) {
      case "catalogue":
        return json({ provider: provider.name, products: await provider.catalogue() });
      case "verify-customer": {
        const customerId = validateCustomerId(body?.customerId);
        const productId = typeof body?.productId === "string" ? body.productId.trim() : "";
        if (!customerId || !productId) {
          return json({ error: "A valid account/meter/phone number and biller are required." }, 400);
        }
        return json({ customer: await provider.verifyCustomer(productId, customerId) });
      }
      case "pay": {
        // Gate passed (credentials + flag + float). The wallet
        // debit/refund orchestration is deliberately NOT here yet:
        // it ships sandbox-proven in the enablement change, so no
        // unproven money path can be reached by flipping flags.
        return json(
          { error: "Bill payments are not live yet. No money will be taken.", code: "bill_payments_not_enabled" },
          503,
        );
      }
      case "status": {
        const ref = typeof body?.providerReference === "string" ? body.providerReference.trim() : "";
        if (!ref) return json({ error: "A provider reference is required." }, 400);
        return json({ result: await provider.status(ref) });
      }
      case "refund": {
        const ref = typeof body?.providerReference === "string" ? body.providerReference.trim() : "";
        if (!ref) return json({ error: "A provider reference is required." }, 400);
        return json({ result: await provider.refund(ref) });
      }
    }
  } catch (err) {
    if (err instanceof BillAggregatorNotConfigured) {
      return json({ error: err.message, code: "bill_payments_not_configured" }, 503);
    }
    const e = err as { message?: string; code?: string; httpStatus?: number };
    return json(
      { error: e.message ?? "The biller service couldn't be reached. No money has moved.", code: e.code ?? "biller_unavailable" },
      e.httpStatus ?? 502,
    );
  }
  return json({ error: "Unknown action" }, 400);
});
