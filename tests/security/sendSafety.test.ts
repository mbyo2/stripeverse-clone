// Unit tests for the send-safety client rules (migration 20261260
// companion). The server (authorize_send + the btc_withdrawals
// trigger) is the authority; these pin the client mirrors so the UI
// can never drift into promising less safety than the server gives.

import { describe, it, expect } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  addressMaturity,
  validateAntiPhishingCode,
  stepUpApplies,
  coverageLabel,
  type SendSafetyStatus,
  type BackingSnapshot,
} from "../../src/lib/sendSafety";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../..");

const status = (over: Partial<SendSafetyStatus>): SendSafetyStatus => ({
  allowlist_enabled: false,
  address_status: "not_required",
  active_from: null,
  totp_enrolled: false,
  threshold_sats: 100_000,
  step_up_required: false,
  ...over,
});

describe("addressMaturity", () => {
  const now = Date.parse("2026-12-03T10:00:00Z");
  it("is active once the unlock time has passed", () => {
    expect(addressMaturity("2026-12-03T09:00:00Z", now)).toEqual({
      state: "active",
      hoursLeft: 0,
    });
  });
  it("reports cooling with whole hours remaining", () => {
    expect(addressMaturity("2026-12-03T12:30:00Z", now)).toEqual({
      state: "cooling",
      hoursLeft: 3,
    });
  });
  it("treats an unparseable timestamp as active rather than blocking forever", () => {
    expect(addressMaturity("not-a-date", now).state).toBe("active");
  });
});

describe("validateAntiPhishingCode", () => {
  it("accepts a normal code and allows clearing", () => {
    expect(validateAntiPhishingCode("Kudu-2026")).toBeNull();
    expect(validateAntiPhishingCode("")).toBeNull();
    expect(validateAntiPhishingCode("   ")).toBeNull();
  });
  it("rejects too short and too long", () => {
    expect(validateAntiPhishingCode("abc")).toMatch(/4–20/);
    expect(validateAntiPhishingCode("a".repeat(21))).toMatch(/4–20/);
  });
  it("rejects characters outside the safe set", () => {
    expect(validateAntiPhishingCode("code!<>")).toMatch(/Letters, numbers/);
  });
});

describe("stepUpApplies", () => {
  it("requires step-up only for enrolled users at/above the threshold", () => {
    expect(stepUpApplies(status({ totp_enrolled: true }), 100_000)).toBe(true);
    expect(stepUpApplies(status({ totp_enrolled: true }), 99_999)).toBe(false);
    expect(stepUpApplies(status({ totp_enrolled: false }), 5_000_000)).toBe(false);
  });
});

describe("coverageLabel (honesty rules)", () => {
  const snap = (over: Partial<BackingSnapshot>): BackingSnapshot => ({
    treasury_float_sats: 10,
    total_user_btc_sats: 0,
    custodial_wallets: 1,
    coverage_percent: null,
    as_of: "2026-12-03T00:00:00Z",
    ...over,
  });
  it("says plainly when there is nothing to back", () => {
    expect(coverageLabel(snap({}))).toMatch(/no user Bitcoin balances/);
  });
  it("never claims coverage the float does not provide", () => {
    const label = coverageLabel(
      snap({ total_user_btc_sats: 50_000, coverage_percent: 0.02 }),
    );
    expect(label).toMatch(/does not yet cover/);
    expect(label).not.toMatch(/covers all/);
  });
  it("claims full coverage only at 100%+", () => {
    expect(
      coverageLabel(snap({ total_user_btc_sats: 10, coverage_percent: 100 })),
    ).toMatch(/covers all user Bitcoin balances/);
  });
});

describe("wiring pins", () => {
  const read = (p: string) => fs.readFileSync(path.join(repoRoot, p), "utf8");
  it("the on-chain send and queue paths both pass the safety gate", () => {
    const wallet = read("src/pages/BitcoinWallet.tsx");
    const gateCalls = wallet.match(/await passSendSafetyGate\(\)/g) ?? [];
    // one call in send() + one call in queue(), plus the definition
    expect(gateCalls.length).toBe(2);
    expect(wallet).toContain("const passSendSafetyGate");
    expect(wallet).toContain("authorizeSend");
  });
  it("security settings expose allowlist, anti-phishing and sessions", () => {
    const page = read("src/pages/SecuritySettings.tsx");
    expect(page).toContain("WithdrawalAllowlistCard");
    expect(page).toContain("AntiPhishingCard");
    expect(page).toContain("SessionsCard");
  });
  it("sign-in records a login security event", () => {
    const ctx = read("src/contexts/AuthContext.tsx");
    expect(ctx).toContain("recordLoginSecurityEvent");
  });
  it("the migration carries the hard trigger backstop", () => {
    const mig = read(
      "supabase/migrations/20261260_benchmark_security_hardening.sql",
    );
    expect(mig).toContain("trg_enforce_send_safety");
    expect(mig).toContain("CREATE TRIGGER trg_enforce_send_safety");
    expect(mig).toContain("authorize_send");
    // actor is never caller-supplied in the new RPCs
    expect(mig).not.toMatch(/p_user_id/);
  });
});
