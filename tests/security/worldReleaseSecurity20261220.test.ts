// World-release fix wave A (2026-12-20 audit streams 1+2): source
// pins for the P0/P1 security fixes. The live behaviour proofs (QA
// JWT replay, privilege reads) happen at apply time — these pins keep
// the repo from drifting back into the audited shapes.

import { describe, it, expect } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../..");
const read = (p: string) => fs.readFileSync(path.join(repoRoot, p), "utf8");

const migration = read("supabase/migrations/20261290_world_release_security.sql");
const authContext = read("src/contexts/AuthContext.tsx");
const login = read("src/pages/Login.tsx");

describe("migration 20261290 — KYC/merchant insert pins", () => {
  it("pins KYC insert to unverified, submission-vocabulary level", () => {
    expect(migration).toContain('CREATE POLICY "Users can insert their own KYC"');
    expect(migration).toContain("verified_at IS NULL");
    expect(migration).toContain("level IN ('none', 'basic', 'full')");
    expect(migration).toContain("trg_pin_kyc_insert_unverified");
  });

  it("pins merchant insert to pending, mobile money off, no planted credentials", () => {
    expect(migration).toContain('CREATE POLICY "Users can create their own merchant account"');
    expect(migration).toContain("status = 'pending'");
    expect(migration).toContain("mobile_money_enabled = false");
    expect(migration).toContain("api_key IS NULL");
    expect(migration).toContain("webhook_secret IS NULL");
    expect(migration).toContain("trg_pin_merchant_insert_pending");
  });

  it("touches no profiles policy and grants nothing to public/anon", () => {
    expect(migration).not.toMatch(/ON public\.profiles/);
    expect(migration).not.toMatch(/^GRANT[^;]*TO (public|anon)\b/m);
  });
});

describe("migration 20261290 — two_factor_auth RPC-only", () => {
  it("revokes all client table privileges and drops own-row policies", () => {
    expect(migration).toContain(
      "REVOKE ALL ON TABLE public.two_factor_auth FROM PUBLIC, anon, authenticated",
    );
    expect(migration).toContain("GRANT ALL ON TABLE public.two_factor_auth TO service_role");
    for (const name of [
      "Users can insert their own 2FA settings",
      "Users can read their own 2FA settings",
      "Users can update their own 2FA settings",
      "Users can view their own 2FA settings",
    ]) {
      expect(migration).toContain(`DROP POLICY IF EXISTS "${name}"`);
    }
  });

  it("exposes only status + TOTP-gated disable RPCs, definer with pinned search_path", () => {
    expect(migration).toContain("CREATE OR REPLACE FUNCTION public.get_2fa_status()");
    expect(migration).toContain("CREATE OR REPLACE FUNCTION public.disable_2fa(p_totp_code text)");
    expect(migration).toContain("GRANT EXECUTE ON FUNCTION public.get_2fa_status() TO authenticated");
    expect(migration).toContain("GRANT EXECUTE ON FUNCTION public.disable_2fa(text) TO authenticated");
    expect(migration).toContain("_bmg_totp_matches(v_secret, p_totp_code)");
    // get_2fa_status must never return the secret or backup codes.
    const statusFn = migration.slice(
      migration.indexOf("CREATE OR REPLACE FUNCTION public.get_2fa_status()"),
      migration.indexOf("CREATE OR REPLACE FUNCTION public.disable_2fa"),
    );
    expect(statusFn).not.toContain("backup_codes");
    expect(statusFn).not.toMatch(/'secret'/);
  });

  it("adds pending enrolment columns so rotation cannot disable the live factor", () => {
    expect(migration).toContain("ADD COLUMN IF NOT EXISTS pending_secret text");
    expect(migration).toContain("ADD COLUMN IF NOT EXISTS pending_backup_codes jsonb");
  });
});

describe("migration 20261290 — rate limit + authorize_send attempts", () => {
  it("makes check_advanced_rate_limit service_role-only", () => {
    expect(migration).toMatch(
      /REVOKE ALL ON FUNCTION public\.check_advanced_rate_limit\(text, text, integer, integer, inet\)\s*\n\s*FROM PUBLIC, anon, authenticated/,
    );
    expect(migration).toContain(
      "GRANT EXECUTE ON FUNCTION public.check_advanced_rate_limit(text, text, integer, integer, inet)",
    );
  });

  it("limits authorize_send TOTP guessing via the attempt ledger", () => {
    expect(migration).toContain("CREATE TABLE IF NOT EXISTS public.totp_attempt_ledger");
    expect(migration).toContain("_bmg_totp_recent_failures(v_uid, 'authorize_send') >= 5");
    expect(migration).toContain("'STEP_UP_LOCKED'");
    expect(migration).toContain(
      "REVOKE ALL ON TABLE public.totp_attempt_ledger FROM PUBLIC, anon, authenticated",
    );
  });
});

describe("client — no direct two_factor_auth access anywhere in src", () => {
  it("no .from('two_factor_auth') remains", () => {
    const walk = (dir: string): string[] =>
      fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) return walk(full);
        return /\.(ts|tsx)$/.test(e.name) ? [full] : [];
      });
    const offenders = walk(path.join(repoRoot, "src")).filter((f) =>
      /from\(["']two_factor_auth["']\)/.test(fs.readFileSync(f, "utf8")),
    );
    expect(offenders).toEqual([]);
  });

  it("status/disable go through the RPCs", () => {
    expect(authContext).toContain("rpc('get_2fa_status')");
    expect(authContext).toContain("rpc('disable_2fa'");
    expect(read("src/pages/Settings.tsx")).toContain("rpc('get_2fa_status')");
    expect(read("src/pages/TwoFactorAuth.tsx")).toContain('rpc("disable_2fa"');
  });
});

describe("login MFA enforcement", () => {
  it("uses the user returned by signInWithPassword, not stale state", () => {
    expect(authContext).toContain("const signedInUser = data.user");
    expect(authContext).not.toContain("if (user) {\n        const { data: twoFactorData }");
  });

  it("signs out on missing/invalid code and reports twoFactorRequired", () => {
    expect(authContext).toContain("twoFactorRequired: true");
    const signIn = authContext.slice(
      authContext.indexOf("const signIn = async"),
      authContext.indexOf("const signUp = async"),
    );
    // missing code, bad format, invalid code, status-RPC failure
    expect(signIn.match(/signOut\(\{ scope: "local" \}\)/g)?.length).toBeGreaterThanOrEqual(4);
    expect(signIn).toContain("verify2FA(twoFactorCode, signedInUser.id)");
  });

  it("holds the password-only session unpublished during the TOTP verdict", () => {
    expect(authContext).toContain("signInGateRef");
    expect(authContext).toContain('event === "SIGNED_IN" && signInGateRef.current');
  });

  it("Login collects the code and can cancel back to the password step", () => {
    expect(login).toContain("twoFactorRequired");
    expect(login).toContain('autoComplete="one-time-code"');
    expect(login).toContain("result.twoFactorRequired");
    expect(login).toContain("setTwoFactorRequired(false)");
  });

  it("client no longer calls the rate-limit RPC", () => {
    expect(authContext).not.toContain("rpc('check_advanced_rate_limit'");
    expect(authContext).not.toContain("anonymous_' + Math.random()");
  });
});

describe("edge functions — TOTP rotation step-up", () => {
  const generate = read("supabase/functions/generate-totp-secret/index.ts");
  const verify = read("supabase/functions/verify-totp/index.ts");

  it("generate-totp-secret requires a current code to rotate an enabled factor", () => {
    expect(generate).toContain("existing?.enabled");
    expect(generate).toContain("currentTotpCode");
    expect(generate).toContain("STEP_UP_REQUIRED");
    expect(generate).toContain("pending_secret: base32Secret");
    // The old silent-disable upsert shape is gone.
    expect(generate).not.toMatch(/upsert\(\{\s*user_id: userId,\s*secret:/);
  });

  it("verify-totp promotes the pending secret only on a valid code", () => {
    expect(verify).toContain("pending_secret");
    expect(verify).toContain("pendingMatches");
    expect(verify).toContain("secret: twoFactorData.pending_secret");
  });
});

describe("merchant creation client matches the insert pin", () => {
  it("BusinessSettings inserts pending with mobile money off", () => {
    const settings = read("src/components/business/BusinessSettings.tsx");
    expect(settings).toContain("status: 'pending'");
    expect(settings).toContain("mobile_money_enabled: false");
  });
});
