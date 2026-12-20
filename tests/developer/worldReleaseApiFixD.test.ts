// World-release fix wave D (2026-12-20): dev API / webhooks / USDT /
// fake-success. Behavioural tests for the shared modules the edge
// functions run; source pins for the Deno/UI surfaces vitest cannot
// execute directly.
import { describe, it, expect, vi, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { assertSafeWebhookUrl } from "../../supabase/functions/_shared/url-guard";
import {
  dispatchEvent,
  webhookRetryDelaySeconds,
  WEBHOOK_MAX_ATTEMPTS,
} from "../../supabase/functions/_shared/developer-webhooks";
import { sanitizeScopes } from "../../supabase/functions/_shared/connector-config";

const read = (rel: string) =>
  readFileSync(new URL(rel, import.meta.url), "utf8");

afterEach(() => vi.unstubAllGlobals());

describe("SSRF guard (assertSafeWebhookUrl)", () => {
  it("accepts public HTTPS, rejects everything private or sneaky", () => {
    expect(assertSafeWebhookUrl("https://shop.example/hook").hostname).toBe("shop.example");
    for (const bad of [
      "http://shop.example/hook",
      "https://localhost/hook",
      "https://127.0.0.1/hook",
      "https://2130706433/hook",       // integer 127.0.0.1
      "https://0x7f000001/hook",       // hex 127.0.0.1
      "https://0177.0.0.1/hook",       // octal
      "https://10.0.0.5/hook",
      "https://172.16.0.1/hook",
      "https://192.168.1.1/hook",
      "https://169.254.169.254/latest/meta-data",
      "https://100.64.0.1/hook",       // CGNAT
      "https://[::1]/hook",
      "https://[fd00::1]/hook",
      "https://hooks.internal/hook",
      "https://user:pass@shop.example/hook",
    ]) {
      expect(() => assertSafeWebhookUrl(bad), bad).toThrow();
    }
  });

  it("every server delivery path guards + never follows redirects", () => {
    for (const rel of [
      "../../supabase/functions/_shared/developer-webhooks.ts",
      "../../supabase/functions/_shared/merchant-webhooks.ts",
      "../../supabase/functions/dispatch-webhook/index.ts",
      "../../supabase/functions/process-webhook-retries/index.ts",
      "../../supabase/functions/update-webhook/index.ts",
      "../../supabase/functions/developer-api/index.ts",
    ]) {
      const src = read(rel);
      expect(src, rel).toContain("assertSafeWebhookUrl");
    }
    for (const rel of [
      "../../supabase/functions/_shared/developer-webhooks.ts",
      "../../supabase/functions/_shared/merchant-webhooks.ts",
      "../../supabase/functions/dispatch-webhook/index.ts",
      "../../supabase/functions/process-webhook-retries/index.ts",
    ]) {
      expect(read(rel), rel).toMatch(/redirect:\s*["']manual["']/);
    }
  });
});

// Minimal in-memory DB for dispatchEvent.
function fakeDb(hooks: any[]) {
  const deliveries: any[] = [];
  const builder = (table: string) => {
    let op = ""; let payload: any = null; const filters: any[] = [];
    const b: any = {
      select() { if (!op) op = "select"; return b; },
      insert(r: any) { op = "insert"; payload = r; return b; },
      update(r: any) { op = "update"; payload = r; return b; },
      eq(k: string, v: any) { filters.push([k, v]); return b; },
      single() { b._single = true; return b; },
      then(resolve: any) {
        if (table === "developer_webhooks") {
          let rows = hooks;
          for (const [k, v] of filters) rows = rows.filter((r) => r[k] === v);
          return resolve({ data: rows, error: null });
        }
        if (op === "insert") {
          const row = { id: `del_${deliveries.length + 1}`, ...payload };
          deliveries.push(row);
          return resolve({ data: { id: row.id }, error: null });
        }
        if (op === "update") {
          const id = filters.find(([k]: any) => k === "id")?.[1];
          Object.assign(deliveries.find((d) => d.id === id) ?? {}, payload);
          return resolve({ data: null, error: null });
        }
        return resolve({ data: null, error: null });
      },
    };
    return b;
  };
  return { db: { from: builder }, deliveries };
}

describe("developer webhook dispatcher", () => {
  it("empty events receives nothing; one event id across endpoints; enqueue-first", async () => {
    const calls: any[] = [];
    vi.stubGlobal("fetch", async (url: string, init: any) => {
      calls.push({ url, init });
      return { ok: true, status: 200, text: async () => "" };
    });
    const { db, deliveries } = fakeDb([
      { id: "h1", user_id: "u", url: "https://a.example/h", secret: "s1", events: ["payment_link.paid"], is_active: true, environment: "live" },
      { id: "h2", user_id: "u", url: "https://b.example/h", secret: "s2", events: ["payment_link.paid"], is_active: true, environment: "live" },
      { id: "h3", user_id: "u", url: "https://c.example/h", secret: "s3", events: [], is_active: true, environment: "live" },
      { id: "h4", user_id: "u", url: "https://d.example/h", secret: "s4", events: ["payment_link.paid"], is_active: true, environment: "test" },
    ]);
    const out = await dispatchEvent(db, "u", "payment_link.paid", { x: 1 }, "live");
    expect(calls.map((c) => c.url).sort()).toEqual(["https://a.example/h", "https://b.example/h"]);
    const ids = calls.map((c) => JSON.parse(c.init.body).id);
    expect(ids[0]).toBe(ids[1]); // one event id per event
    expect(calls.every((c) => c.init.redirect === "manual")).toBe(true);
    expect(deliveries).toHaveLength(2);
    expect(deliveries.every((d) => d.status === "delivered" && d.environment === "live")).toBe(true);
    expect(out).toHaveLength(2);
  });

  it("private endpoint URL is never fetched; delivery queues for retry", async () => {
    let fetched = false;
    vi.stubGlobal("fetch", async () => { fetched = true; return { ok: true, status: 200, text: async () => "" }; });
    const { db, deliveries } = fakeDb([
      { id: "h1", user_id: "u", url: "https://169.254.169.254/x", secret: "s", events: ["webhook.test"], is_active: true },
    ]);
    await dispatchEvent(db, "u", "webhook.test", {});
    expect(fetched).toBe(false);
    expect(deliveries[0].status).toBe("retrying");
  });

  it("backoff grows and max attempts is bounded", () => {
    expect(WEBHOOK_MAX_ATTEMPTS).toBe(5);
    expect(webhookRetryDelaySeconds(1)).toBe(60);
    expect(webhookRetryDelaySeconds(2)).toBe(300);
    expect(webhookRetryDelaySeconds(9)).toBeLessThanOrEqual(7200);
  });
});

describe("scope minting rejects malformed input whole", () => {
  it("no silent default, no legacy empty grant", () => {
    expect(sanitizeScopes(undefined).scopes.length).toBeGreaterThan(0);
    for (const bad of ["wallets:read", [123], [], null, 42, ["wallets:read", "payouts:write"]]) {
      const r = sanitizeScopes(bad as any);
      expect(r.scopes, JSON.stringify(bad)).toEqual([]);
      expect(r.rejected.length).toBeGreaterThan(0);
    }
    expect(sanitizeScopes(["wallets:read"]).scopes).toEqual(["wallets:read"]);
  });
});

describe("source pins: segregation / transfers / registration", () => {
  const api = read("../../supabase/functions/developer-api/index.ts");
  it("sandbox keys cannot read production wallets/transactions/bitcoin", () => {
    expect(api).toContain("Sandbox keys never read production wallets");
    expect(api).toContain("Sandbox keys never read production transactions");
    expect(api).toContain("Sandbox keys never read production Bitcoin balances");
    expect(api).toContain("sandbox_quote_");
    expect(api).toContain("environment.eq.${modeOf(key)}");
  });
  it("transfers require idempotency + whole-ngwee amount + currency allowlist", () => {
    expect(api).toContain("idempotency_key_required");
    expect(api).toContain("validateFiatAmount(amount)");
    expect(api).not.toContain("body.idempotency_key || crypto.randomUUID()");
  });
  it("webhook registration rejects unknown events; empty scope grants nothing", () => {
    expect(api).toContain("unknown_event");
    expect(api).toContain("return Array.isArray(key.scopes) ? key.scopes : []");
  });
  it("retry queue drains developer deliveries with fresh signature", () => {
    const retries = read("../../supabase/functions/process-webhook-retries/index.ts");
    expect(retries).toContain("developer_webhook_deliveries");
    expect(retries).toContain("webhookSignatureHeader");
    const mig = read("../../supabase/migrations/20261293_developer_webhook_retry_queue.sql");
    expect(mig).toContain("next_retry_at");
    expect(mig).toContain("environment");
  });
});

describe("source pins: USDT / EVM / billing / cards / env", () => {
  it("custodial USDT address hidden while deposits disabled (server + UI)", () => {
    const fn = read("../../supabase/functions/usdt-deposit-address/index.ts");
    expect(fn).toContain("config.deposits_enabled ? ensureUsdtDepositAddresses");
    expect(fn).toContain("not_enabled");
    const card = read("../../src/components/wallet/CustodialUsdtCard.tsx");
    expect(card).toContain("info.config.deposits_enabled && address && chain");
  });
  it("usdt-admin enable flags have preconditions", () => {
    const admin = read("../../supabase/functions/usdt-admin/index.ts");
    expect(admin).toContain("Cannot enable deposits");
    expect(admin).toContain("Cannot enable withdrawals");
    expect(admin).toContain("Cannot enable convert");
  });
  it("EVM USDT reverted receipt is a failure, form preserved", () => {
    const card = read("../../src/components/web3/UsdtWalletCard.tsx");
    expect(card).toContain('receipt.data?.status');
    expect(card).toContain('receiptStatus === "reverted"');
    expect(card).not.toContain("if (receipt.isSuccess && txHash)");
  });
  it("recurring billing hard-refuses; no billing engine remains", () => {
    const fn = read("../../supabase/functions/process-recurring-billing/index.ts");
    expect(fn).toContain("410");
    expect(fn).not.toContain("process_subscriber_billing',");
    expect(fn).not.toContain("billing_retry_queue");
  });
  it("dead local card generation deleted", () => {
    const fn = read("../../supabase/functions/create-virtual-card/index.ts");
    expect(fn).not.toContain("generate_card_number");
    expect(fn).not.toContain('issuance: "local"');
  });
  it(".env.example documents every server env var name, no values", () => {
    const env = read("../../.env.example");
    for (const name of [
      "SUPABASE_SERVICE_ROLE_KEY", "CRON_SECRET", "MOMO_VAULT_KEY", "CARD_VAULT_KEY",
      "PAYPAL_CLIENT_SECRET", "MOONPAY_SECRET_KEY", "LENCO_BILLPAY_SECRET_KEY",
      "FLUTTERWAVE_BILL_SECRET_KEY", "SAMPAY_BILL_API_KEY", "CELLULANT_BILL_API_KEY",
      "MTN_MOMO_API_KEY", "AIRTEL_CLIENT_SECRET", "ZAMTEL_API_SECRET",
      "MASTERCARD_SIGNING_KEY_PEM", "BTC_SEED_MNEMONIC", "USDT_EVM_XPUB", "USDT_TRON_XPUB",
      "TRONGRID_API_KEY", "BTCPAY_API_KEY", "VITE_WALLETCONNECT_PROJECT_ID",
    ]) {
      expect(env, name).toContain(`\n${name}=`);
    }
    // names only: every assignment is empty
    for (const line of env.split("\n")) {
      if (/^[A-Z0-9_]+=/.test(line)) expect(line).toMatch(/^[A-Z0-9_]+=$/);
    }
  });
});
