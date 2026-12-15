// Swarm B (2026-12-15): remaining anti-fake / security / performance
// defects after waves J/K/L merged. Source pins in the repo pattern.
import { describe, it, expect } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (rel: string) => fs.readFileSync(path.resolve(here, rel), "utf8");
const exists = (rel: string) => fs.existsSync(path.resolve(here, rel));

describe("no invented USSD codes anywhere in the client", () => {
  it("UssdPayment refuses honestly and shows no dial code", () => {
    const src = read("../../src/components/payments/UssdPayment.tsx");
    expect(src).toContain("USSD payments are not available yet");
    expect(src).not.toMatch(/\*\d{3}#/);
    expect(src).not.toContain("Merchant Code");
    expect(src).not.toContain("Math.random");
    expect(src).not.toContain("functions.invoke");
  });

  it("dead PaymentForm (unused, pointed users at USSD/MoMo) is deleted", () => {
    expect(exists("../../src/components/PaymentForm.tsx")).toBe(false);
  });
});

describe("orphaned cron functions are scheduled with DB-token auth", () => {
  for (const [fn, token] of [
    ["process-webhook-retries", "webhook-retries"],
    ["scheduled-reconciliation", "scheduled-reconciliation"],
    ["security-maintenance", "security-maintenance"],
  ] as const) {
    it(`${fn} uses requireCronCaller('${token}')`, () => {
      const src = read(`../../supabase/functions/${fn}/index.ts`);
      expect(src).toContain("requireCronCaller");
      expect(src).toContain(`'${token}'`);
      expect(src).not.toContain("requireCronSecret(req");
    });
  }

  it("migration 20261289 schedules all three jobs", () => {
    const mig = read(
      "../../supabase/migrations/20261289_cron_webhook_retries_reconciliation_security.sql",
    );
    for (const job of [
      "webhook-retries-runner",
      "scheduled-reconciliation-runner",
      "security-maintenance-runner",
    ]) {
      expect(mig).toContain(job);
    }
    expect(mig).toContain("private.cron_tokens");
  });
});

describe("unused key hand-out is closed", () => {
  it("get-breez-config refuses and never returns the partner key", () => {
    const src = read("../../supabase/functions/get-breez-config/index.ts");
    expect(src).toContain("requireAuth(req, corsHeaders)");
    expect(src).toContain("status: 410");
    expect(src).not.toContain("apiKey");
  });
});

describe("truthful copy + discoverability", () => {
  it("natural URLs redirect instead of 404ing (D-10)", () => {
    const routes = read("../../src/components/AnimatedRoutes.tsx");
    expect(routes).toContain('path="/crypto-wallet"');
    expect(routes).toContain('path="/usdt"');
  });

  it("no 'buy or sell' fee claim while custodial buy is removed", () => {
    expect(read("../../src/pages/Billing.tsx")).not.toContain("Buy or sell");
    expect(read("../../src/pages/Faq.tsx")).not.toContain("buying or selling");
  });

  it("Support states PayPal withdrawals are not available yet", () => {
    expect(read("../../src/pages/Support.tsx")).toContain(
      "PayPal withdrawals are not available yet",
    );
  });

  it("BetaTesterDashboard derives statuses from the feature registry", () => {
    const src = read("../../src/pages/BetaTesterDashboard.tsx");
    expect(src).toContain("FEATURE_REGISTRY");
    expect(src).not.toContain("Business API v2");
    expect(src).not.toContain("1.0.0-beta");
  });

  it("sitemap lists transparency (pageMeta is its source of truth)", () => {
    const sm = read("../../public/sitemap.xml");
    expect(sm).toContain("/transparency</loc>");
    expect(read("../../src/lib/pageMeta.ts")).toContain('"/transparency"');
  });

  it("PWA manifest exists, is linked, and claims only live rails", () => {
    const manifest = JSON.parse(read("../../public/manifest.webmanifest"));
    expect(manifest.name).toBe("BMaGlass Pay");
    expect(manifest.icons.length).toBeGreaterThanOrEqual(2);
    expect(manifest.description).not.toContain("mobile money");
    expect(read("../../index.html")).toContain(
      'rel="manifest" href="/manifest.webmanifest"',
    );
    expect(exists("../../public/icon-192.png")).toBe(true);
    expect(exists("../../public/icon-512.png")).toBe(true);
  });
});
