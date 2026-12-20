// Developer-platform truth tests (Workstream A, 2026-10-26).
// Pins: the OpenAPI spec matches the developer-api router's routes, the
// docs pages describe only the shipped surface, and the playground makes
// real calls (no mock-response fiction).
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const read = (p: string) => readFileSync(resolve(process.cwd(), p), "utf8");

// The spec's canonical in-repo copy is the one the site serves
// (public/openapi.json). The SDKs/connectors — and their own copy of the
// spec — live in the public bmaglasspay-connectors repository.
const spec = JSON.parse(read("public/openapi.json"));
const router = read("supabase/functions/developer-api/index.ts");

describe("developer-api contract", () => {
  it("OpenAPI documents exactly the resources the router serves", () => {
    const paths = Object.keys(spec.paths);
    expect(paths).toContain("/wallets");
    expect(paths).toContain("/transactions");
    expect(paths).toContain("/transfers");
    expect(paths).toContain("/payment-links");
    expect(paths).toContain("/payment-links/{id}");
    expect(paths).toContain("/bitcoin/balance");
    expect(paths).toContain("/bitcoin/deposit-address");
    expect(paths).toContain("/bitcoin/quote");
    expect(paths).toContain("/webhooks");
    expect(paths).toContain("/webhook-deliveries");
    expect(paths).toContain("/connector/config");
    expect(paths).toContain("/invoices");
    expect(paths).toContain("/invoices/{id}");
    expect(paths).toContain("/invoices/{id}/simulate-payment");
    expect(paths).toContain("/payment-links/{id}/simulate-payment");
    for (const route of ['resource === "wallets"', 'resource === "transactions"', 'resource === "transfers"',
      'resource === "payment-links"', 'resource === "bitcoin"', 'resource === "webhooks"',
      'resource === "connector"', 'resource === "invoices"',
      'resource === "webhook-deliveries"']) {
      expect(router).toContain(route);
    }
  });

  it("sandbox keys can never move real money, and sandbox settlement is simulation-only", () => {
    // Real-money transfers stay production-only…
    expect(router).toContain("test_mode_read_only");
    expect(router).toContain("execute_transfer_with_fee");
    // …while sandbox payments settle ONLY through the simulation
    // endpoints, which production keys are refused at.
    expect(router).toContain("simulate-payment");
    expect(router).toContain("simulation_not_available");
  });

  it("payment_link.paid is a real, subscribable event dispatched from settlement", () => {
    const shared = read("supabase/functions/_shared/developer-webhooks.ts");
    const checkout = read("supabase/functions/payment-link-checkout/index.ts");
    // One shared dispatcher + event list, used by both functions.
    expect(shared).toContain('"payment_link.paid"');
    expect(shared).toContain("payment_link_paid_dispatches");
    expect(router).toContain("KNOWN_DEVELOPER_EVENTS");
    expect(router).toContain("_shared/developer-webhooks");
    // The settlement path emits it (exactly-once helper), it is not
    // dispatched from the API router itself.
    expect(checkout).toContain("dispatchPaymentLinkPaid");
    expect(checkout).toContain("execute_payment_link_settlement");
    expect(router).not.toContain("dispatchPaymentLinkPaid(");
    // The merchant-facing surfaces offer the event.
    expect(read("src/pages/API.tsx")).toContain('"payment_link.paid"');
    expect(read("src/pages/Developers.tsx")).toContain('"payment_link.paid"');
    // The OpenAPI contract names it among the webhook events.
    expect(JSON.stringify(spec)).toContain("payment_link.paid");
  });

  it("public/openapi.json is the complete served contract (28 path templates)", () => {
    // This replaces the old sdk-copy byte-identity pin: the second copy
    // moved to the bmaglasspay-connectors repo, so the guard now pins
    // the served copy itself — complete and self-contained.
    // /payment-links/{id}/attempts joined with Pay-with-Bitcoin
    // (2026-10-26): a link's Bitcoin payment attempts, read-only.
    // The connector config endpoint, invoices and the two
    // simulate-payment endpoints joined with the API key environments
    // build (2026-11-09).
    expect(Object.keys(spec.paths).sort()).toEqual([
      "/bitcoin/balance",
      "/bitcoin/deposit-address",
      "/bitcoin/quote",
      "/connector/config",
      "/invoices",
      "/invoices/{id}",
      "/invoices/{id}/simulate-payment",
      "/mobile-money/collections",
      "/mobile-money/collections/{reference}",
      "/payment-links",
      "/payment-links/{id}",
      "/payment-links/{id}/attempts",
      "/payment-links/{id}/simulate-payment",
      "/settings",
      "/stablecoins",
      "/stablecoins/convert",
      "/stablecoins/convert/quote",
      "/stablecoins/deposit-address",
      "/stablecoins/deposits",
      "/stablecoins/withdrawals",
      "/stablecoins/withdrawals/{id}/cancel",
      "/transactions",
      "/transfers",
      "/wallets",
      "/webhook-deliveries",
      "/webhooks",
      "/webhooks/{id}",
      "/webhooks/{id}/test",
    ]);
    expect(router).toContain('resource === "settings"');
  });

  it("GET /payment-links/{id} reads one link by id or link_code (list caps at 100)", () => {
    // The single-link read is how shop reconcilers verify a link older
    // than the 100 newest: scoped to the key's owner + environment,
    // 404 otherwise. Added 2026-11-15 (ext-hunt O1).
    expect(spec.paths["/payment-links/{id}"].get.operationId).toBe("getPaymentLink");
    expect(router).toContain("GET /payment-links/{id} — one link by UUID id or link_code.");
    expect(router).toContain('q.eq("link_code", sub)');
    expect(router).toContain('"Payment link not found."');
  });
});

describe("fee-bearer choice (CEO order, 2026-10-26)", () => {
  it("the merchant's account default is readable over the API and drives link resolution", () => {
    // GET /settings exposes the dashboard-set default (fee_payer_default).
    expect(router).toContain("fee_payer_default");
    expect(router).toContain("payment_link_fee_payer");
    // Link create accepts fee_payer, validates it, and resolves
    // explicit > account default; reads carry the computed amounts.
    expect(router).toContain("fee_payer must be 'seller' or 'buyer'");
    expect(router).toContain("paymentLinkAmounts");
    expect(spec.paths["/settings"]).toBeDefined();
    expect(spec.paths["/payment-links"].post.requestBody.content["application/json"].schema.properties.fee_payer.enum)
      .toEqual(["seller", "buyer"]);
  });

  it("settlement is enforced from the link's stored fee_payer, with the fee truth in the paid payload", () => {
    const migration = read("supabase/migrations/20261216_payment_link_fee_payer.sql");
    expect(migration).toContain("payment_links_fee_payer_check");
    expect(migration).toContain("profiles_payment_link_fee_payer_check");
    expect(migration).toContain("v_fee_payer = 'buyer'");
    const checkout = read("supabase/functions/payment-link-checkout/index.ts");
    expect(checkout).toContain("fee_payer");
    expect(checkout).toContain("total_charged");
    const shared = read("supabase/functions/_shared/developer-webhooks.ts");
    expect(shared).toContain("fee_payer: settlement.feePayer");
    expect(shared).toContain("total_charged: settlement.totalCharged");
    expect(JSON.stringify(spec)).toContain("total_charged");
  });
});

describe("docs truth pass", () => {
  const pages = [
    "src/pages/Developers.tsx",
    "src/pages/API.tsx",
    "src/pages/SdkDocs.tsx",
    "src/components/developers/ApiPlayground.tsx",
    "src/components/business/docs/ApiReference.tsx",
    "src/components/business/docs/SdkDocs.tsx",
    "src/components/business/docs/WebhookDocs.tsx",
    "src/components/business/docs/TestingGuide.tsx",
  ];
  const fiction = ["api.bmaglasspay.com", "/v1/payments", "/v1/invoices", "/v1/customers",
    "/v1/subscriptions", "/v1/cards", "@bmaglasspay/sdk", "pip install bmaglasspay",
    "composer require", "lightning-service", "process-payment"];

  it.each(pages)("%s contains no fictional API claims", (p) => {
    const src = read(p);
    for (const f of fiction) expect(src, `${p} must not mention ${f}`).not.toContain(f);
  });

  it("playground calls the real developer-api with a user-supplied key", () => {
    const pg = read("src/components/developers/ApiPlayground.tsx");
    expect(pg).toContain("developer-api");
    expect(pg).toContain("X-Api-Key");
    expect(pg).not.toContain("mock");
  });

  it("API page offers the real scopes and events", () => {
    const api = read("src/pages/API.tsx");
    expect(api).toContain("transfers:write");
    expect(api).toContain("transaction.completed");
    expect(api).toContain("developer_webhooks");
    expect(api).toContain("developer_webhook_deliveries");
    // All seven developer events are subscribable from the API page —
    // invoice.* and mobile_money.collection.completed were missing
    // (2026-11-15 ext-hunt: only 4 checkboxes rendered).
    for (const ev of ["transaction.completed", "payment_link.created", "payment_link.paid",
      "invoice.created", "invoice.paid", "mobile_money.collection.completed", "webhook.test"]) {
      expect(api, `API page must offer ${ev}`).toContain(`"${ev}"`);
      expect(read("src/components/business/docs/WebhookDocs.tsx"), `WebhookDocs must list ${ev}`).toContain(`"${ev}"`);
      expect(read("src/pages/Developers.tsx"), `Developers page must list ${ev}`).toContain(`"${ev}"`);
    }
    // All fourteen issuable scopes are offered at key creation — the
    // six beyond the original six (config/invoices/webhooks:manage/
    // mobile money) are what plugins, invoices and MoMo need.
    for (const sc of ["config:read", "invoices:create", "invoices:read", "webhooks:manage",
      "webhooks:read", "webhooks:write", "mobile_money:create", "mobile_money:read"]) {
      expect(api, `API page must offer scope ${sc}`).toContain(`"${sc}"`);
    }
  });

  it("payment links are not described as live-keys-only anywhere", () => {
    // Sandbox keys create sandbox links (proven live 2026-11-14); the
    // Developers and API pages used to say "live keys only".
    for (const p of ["src/pages/Developers.tsx", "src/pages/API.tsx"]) {
      const src = read(p);
      expect(src).not.toMatch(/POST \/payment-links[^"]*live keys only/);
      expect(src).not.toContain("Create a payment link — live keys only");
    }
    expect(read("src/pages/Developers.tsx")).toContain("a sandbox key creates a sandbox link");
  });

  it("payment-link creation validates currency/amount and keeps metadata", () => {
    // EUR/GBP/XXX, zero and negative-amount links were created live
    // 2026-11-15; metadata was dropped silently although the paid
    // dispatcher reads link.metadata.reference.
    expect(router).toContain("currency must be 'ZMW' or 'USD'");
    expect(router).toContain("amount must be greater than zero");
    expect(router).toContain("linkMetadata");
    expect(router).toContain("metadata: linkMetadata");
    expect(router).toContain("redirect_url, metadata, environment, created_at");
    // The spec carries the same contract.
    const linkSchema = spec.paths["/payment-links"].post.requestBody.content["application/json"].schema;
    expect(linkSchema.properties.currency.enum).toEqual(["ZMW", "USD"]);
    expect(linkSchema.properties.amount.exclusiveMinimum).toBe(true);
    expect(linkSchema.properties.metadata.type).toBe("object");
    const invSchema = spec.paths["/invoices"].post.requestBody.content["application/json"].schema;
    expect(invSchema.properties.currency.enum).toEqual(["ZMW", "USD"]);
  });

  it("simulated payment_link.paid matches the real payload shape", () => {
    // The simulation used to emit the bare link row (no payment_link_id,
    // total_charged, payment_method, reference/metadata), so automations
    // built on simulations broke on the first real payment.
    const sim = router.slice(router.indexOf('parts[2] === "simulate-payment"'));
    expect(sim).toContain("payment_link_id: data.id");
    expect(sim).toContain('payment_method: "simulated"');
    expect(sim).toContain("total_charged: out.buyer_total");
    expect(sim).toContain("simReference");
    expect(sim).toContain("simulated: true");
  });
});
