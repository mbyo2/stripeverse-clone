// Pins for defect-fix wave J (2026-12-15), from DEFECT-REGISTER.md
// + BACKEND-AUDIT.md. Honest copy, no fake success:
//  1. Virtual cards are coming soon / admin-only in FAQ + Pricing.
//  2. /analytics is open to every signed-in account (own data);
//     the restricted state carries no pricing/subscription upsell.
//  3. Blog is an honest empty state, no placeholder posts.
//  4. No client check-subscription calls; the function 410s and
//     creates no subscriber rows; cron unschedule migration exists;
//     no tier/perks copy contradicting the percentage-fee model.
//  5. send-receipt / send-notification answer not_configured and
//     write no "sent" notifications; UI copy agrees.
//  6. No getPublicUrl on private buckets; signed URLs instead.
//  7. Grants migration revokes excess incl. TRUNCATE, scoped.
//  8. ussd-payment answers not_configured, invents no codes/rows.
//  9. CollectPayments mobile money = Lenco sandbox truth.
// 10. typescript-eslint is new enough for the locked ESLint
//     (8.11 crashed loading no-unused-expressions on 9.39).

import { describe, it, expect } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (rel: string) => fs.readFileSync(path.resolve(here, rel), "utf8");
const exists = (rel: string) => fs.existsSync(path.resolve(here, rel));

describe("wave J: virtual-card copy matches the admin-only gate", () => {
  it("FAQ never calls virtual cards live", () => {
    const faq = read("../../src/pages/Faq.tsx");
    expect(faq).not.toContain("virtual cards are live today");
    expect(faq).toContain("virtual cards are coming soon for regular users");
    expect(faq).toContain("admin-only");
  });

  it("Pricing hedges the card fee as coming soon, not limited release", () => {
    const pricing = read("../../src/pages/Pricing.tsx");
    expect(pricing).not.toContain("limited release");
    expect(pricing).toContain("coming soon for regular users");
  });
});

describe("wave J: analytics open, restricted state has no upsell", () => {
  it("/analytics carries no requiredFeature gate", () => {
    const routes = read("../../src/components/AnimatedRoutes.tsx");
    expect(routes).toContain('<Route path="/analytics" element={<ProtectedRoute>');
    expect(routes).not.toContain('requiredFeature="analytics"');
  });

  it("RoleContext grants analytics to every account, no tier check", () => {
    const role = read("../../src/contexts/RoleContext.tsx");
    expect(role).toContain('case "analytics":');
    expect(role).not.toContain("tierFeatures");
    expect(role).not.toContain("subscriptionTier");
    expect(role).not.toContain("functions.invoke");
  });

  it("restricted state offers no View Pricing / subscription path", () => {
    const guard = read("../../src/components/ProtectedRoute.tsx");
    expect(guard).not.toContain("View Pricing");
    expect(guard).toContain("no plan to buy");
  });
});

describe("wave J: blog is an honest empty state", () => {
  it("no placeholder posts, no Coming soon badges", () => {
    const blog = read("../../src/pages/Blog.tsx");
    expect(blog).toContain("No articles published yet");
    expect(blog).not.toContain("Coming soon");
    expect(blog).not.toContain("blogPosts");
  });
});

describe("wave J: subscription remnants retired", () => {
  it("no client code invokes check-subscription", () => {
    for (const rel of [
      "../../src/contexts/RoleContext.tsx",
      "../../src/hooks/useSubscription.ts",
      "../../src/hooks/useTierAccess.ts",
    ]) {
      expect(read(rel)).not.toContain("invoke('check-subscription')");
      expect(read(rel)).not.toContain('invoke("check-subscription")');
    }
  });

  it("check-subscription 410s and writes nothing", () => {
    const fn = read("../../supabase/functions/check-subscription/index.ts");
    expect(fn).toContain("410");
    expect(fn).toContain("deprecated");
    expect(fn).not.toContain(".insert(");
    expect(fn).not.toContain("from('subscribers')");
  });

  it("cron unschedule migration names the live job", () => {
    const mig = read(
      "../../supabase/migrations/20261282_retire_subscription_billing_cron.sql",
    );
    expect(mig).toContain("cron.unschedule('daily-subscription-billing')");
  });

  it("tier surfaces present no invented plans or perks", () => {
    const page = read("../../src/pages/TierManagement.tsx");
    expect(page).toContain("no subscription tiers");
    expect(page).not.toContain("TierFeatureMatrix");
    expect(exists("../../src/components/tiers/TierFeatureMatrix.tsx")).toBe(false);
    expect(exists("../../src/components/tiers/TierWorkflow.tsx")).toBe(false);
    const rewards = read("../../src/pages/Rewards.tsx");
    expect(rewards).not.toContain("exclusive perks");
    expect(rewards).not.toContain("unlock new benefits");
  });
});

describe("wave J: email functions refuse honestly", () => {
  it("send-receipt is not_configured and inserts no notification", () => {
    const fn = read("../../supabase/functions/send-receipt/index.ts");
    expect(fn).toContain("not_configured");
    expect(fn).toContain("503");
    expect(fn).not.toContain("success: true");
    expect(fn).not.toContain("from('notifications')");
  });

  it("send-notification is not_configured and inserts no notification", () => {
    const fn = read("../../supabase/functions/send-notification/index.ts");
    expect(fn).toContain("not_configured");
    expect(fn).not.toContain("success: true");
    expect(fn).not.toContain("from('notifications')");
  });

  it("checkout copy never claims a receipt email was sent", () => {
    const checkout = read("../../src/pages/PublicCheckout.tsx");
    expect(checkout).not.toContain("A receipt has been sent to");
    expect(checkout).toContain("no email has been sent");
  });
});

describe("wave J: private buckets use signed URLs", () => {
  it("no getPublicUrl call remains on avatars/kyc-documents surfaces", () => {
    for (const rel of [
      "../../src/pages/Settings.tsx",
      "../../src/components/wallet/KycVerification.tsx",
      "../../src/components/wallet/DocumentUploader.tsx",
    ]) {
      expect(read(rel)).not.toContain("getPublicUrl");
    }
    expect(read("../../src/utils/storageUrls.ts")).toContain("createSignedUrl");
    expect(read("../../src/hooks/useProfile.ts")).toContain("resolveSignedUrl('avatars'");
  });
});

describe("wave J: grants migration is scoped and verifiable", () => {
  it("revokes anon/authenticated excess and keeps card SELECT", () => {
    const mig = read(
      "../../supabase/migrations/20261283_security_tables_grant_hardening.sql",
    );
    for (const table of [
      "security_policy",
      "send_authorizations",
      "user_security_settings",
      "withdrawal_allowlist",
    ]) {
      expect(mig).toContain(`REVOKE ALL ON TABLE public.${table} FROM anon, authenticated`);
    }
    expect(mig).toContain("GRANT SELECT ON TABLE public.user_security_settings TO authenticated");
    expect(mig).toContain("GRANT SELECT ON TABLE public.withdrawal_allowlist TO authenticated");
    expect(mig).toContain("has_table_privilege");
    expect(mig).toContain("TRUNCATE");
  });
});

describe("wave J: ussd-payment invents nothing", () => {
  it("answers 503 not_configured with no codes or pending rows", () => {
    const fn = read("../../supabase/functions/ussd-payment/index.ts");
    expect(fn).toContain("not_configured");
    expect(fn).toContain("503");
    expect(fn).not.toContain("ussdCodes");
    expect(fn).not.toContain(".insert(");
    expect(fn).not.toContain("success: true");
  });
});

describe("wave J: collect-payments mobile-money truth", () => {
  it("says sandbox, not 'not connected' (rail stays white-labelled)", () => {
    const page = read("../../src/pages/CollectPayments.tsx");
    expect(page).not.toContain("not connected yet");
    // The sandbox truth is the pin; the rail's name is not — the
    // white-label rule (momoRail.test.ts) keeps it out of
    // user-visible copy, and this page opens to regular users when
    // the feature flag switches on.
    expect(page).not.toContain("Lenco");
    expect(page).toContain("sandbox testing");
  });
});

describe("wave J: eslint toolchain no longer crashes", () => {
  it("typescript-eslint is past the 8.11 crash pairing", () => {
    const pkg = JSON.parse(read("../../package.json"));
    const range: string = pkg.devDependencies["typescript-eslint"];
    expect(range).not.toContain("8.0.1");
    const majorMinor = range.replace(/[^0-9.]/g, "").split(".").map(Number);
    expect(majorMinor[0]).toBeGreaterThanOrEqual(8);
    expect(majorMinor[1]).toBeGreaterThan(11);
  });
});
