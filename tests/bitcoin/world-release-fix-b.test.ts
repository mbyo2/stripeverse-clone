// World-release fix wave B (2026-12-20, audit 03-bitcoin D1/D3 +
// 01-security P0-3): instant-send crash fix, stale-reserved sweeper,
// rotating deposit scan, all-rail send safety, WalletConnect honesty.
//
// btc-core is loaded with the rewrite-and-transpile trick from
// tests/bitcoin/send-safety.test.ts; the rest are source pins that
// the fixes are wired into the functions/migration/client.

import { describe, it, expect, beforeAll } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../..");
const read = (rel: string) => fs.readFileSync(path.join(repoRoot, rel), "utf8");

type Core = typeof import("../../supabase/functions/_shared/btc-core");
let core: Core;

function bareSpecifier(spec: string): string {
  const m = spec.match(/^npm:((?:@[^/]+\/)?[^@/]+)(?:@[^/"]+)?(\/.*)?$/);
  if (!m) return spec;
  return m[1] + (m[2] ?? "");
}

beforeAll(async () => {
  const source = read("supabase/functions/_shared/btc-core.ts");
  const rewritten = source.replace(
    /from\s+"(npm:[^"]+)"/g,
    (_all, spec: string) => `from "${bareSpecifier(spec)}"`,
  );
  const { outputText } = ts.transpileModule(rewritten, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  });
  const tmpModulePath = path.join(here, ".tmp-btc-core-fixb.mjs");
  fs.writeFileSync(tmpModulePath, outputText);
  core = await import(tmpModulePath);
});

// ── D1: stale-reserved sweeper policy ────────────────────────────────
describe("isStaleReservedWithdrawal", () => {
  const NOW = 1_800_000_000_000;
  const STALE = 30 * 60_000;
  const old = NOW - STALE - 1;

  it("refunds a reserved row with no txid untouched past the window", () => {
    expect(core.isStaleReservedWithdrawal(
      { status: "reserved", txid: null, updatedAtMs: old }, NOW, STALE,
    )).toBe(true);
  });

  it("never refunds a row with a recorded txid (broadcast outcome unknown)", () => {
    expect(core.isStaleReservedWithdrawal(
      { status: "reserved", txid: "ab".repeat(32), updatedAtMs: old }, NOW, STALE,
    )).toBe(false);
  });

  it("leaves a recently-touched reserved row alone (execution may be live)", () => {
    expect(core.isStaleReservedWithdrawal(
      { status: "reserved", txid: null, updatedAtMs: NOW - 60_000 }, NOW, STALE,
    )).toBe(false);
  });

  it("ignores non-reserved rows", () => {
    for (const status of ["broadcast", "confirmed", "failed", "queued", "awaiting_rebalance"]) {
      expect(core.isStaleReservedWithdrawal(
        { status, txid: null, updatedAtMs: old }, NOW, STALE,
      )).toBe(false);
    }
  });

  it("fails closed on an unparseable timestamp", () => {
    expect(core.isStaleReservedWithdrawal(
      { status: "reserved", txid: null, updatedAtMs: NaN }, NOW, STALE,
    )).toBe(false);
  });
});

// ── D3: rotating deposit-scan cursor ─────────────────────────────────
describe("nextDepositScanCursor", () => {
  it("full scan under budget restarts from the beginning", () => {
    expect(core.nextDepositScanCursor({
      budget: 2000, scannedForward: [0, 1, 2], scannedWrap: [],
    })).toBe(-1);
  });

  it("a budget-filling forward window continues after its last index", () => {
    const forward = Array.from({ length: 2000 }, (_, i) => i);
    expect(core.nextDepositScanCursor({
      budget: 2000, scannedForward: forward, scannedWrap: [],
    })).toBe(1999);
  });

  it("rotation covers user #2001 on the next run (no permanent ceiling)", () => {
    // Run 1 scans 0..1999 of 2001 assignments; cursor persists 1999.
    // Run 2 forward-scans [2000], wraps to 0..1998 — every address
    // covered across two runs, then restart.
    expect(core.nextDepositScanCursor({
      budget: 2000,
      scannedForward: [2000],
      scannedWrap: Array.from({ length: 1999 }, (_, i) => i),
    })).toBe(1998);
  });

  it("wrap that exhausts the table restarts from the beginning", () => {
    expect(core.nextDepositScanCursor({
      budget: 2000, scannedForward: [2000, 2001], scannedWrap: [0, 1, 2],
    })).toBe(-1);
  });

  it("empty assignment table keeps the cursor at the start", () => {
    expect(core.nextDepositScanCursor({
      budget: 2000, scannedForward: [], scannedWrap: [],
    })).toBe(-1);
  });
});

// ── D1/D3 wiring pins ────────────────────────────────────────────────
describe("btc-onchain fix wiring (source pins)", () => {
  const onchain = read("supabase/functions/btc-onchain/index.ts");

  it("executeReservedWithdrawal derives the recipient in its own scope", () => {
    const inner = onchain.slice(
      onchain.indexOf("async function executeReservedWithdrawalInner"),
    );
    expect(inner).toContain("const recipient = validateMainnetAddress(toAddress);");
    // The crash site now reads a defined name.
    expect(inner).toContain("recipient.script");
  });

  it("pre-broadcast throws refund; at/after-broadcast throws never do", () => {
    const wrapper = onchain.slice(
      onchain.indexOf("async function executeReservedWithdrawal("),
      onchain.indexOf("async function executeReservedWithdrawalInner"),
    );
    expect(wrapper).toContain('rpc("btc_fail_withdrawal"');
    expect(wrapper).toContain("state.broadcastAttempted");
    expect(onchain).toContain("state.broadcastAttempted = true;");
  });

  it("the stale-reserved sweeper runs on every rebalance tick", () => {
    expect(onchain).toContain("async function sweepStaleReservedWithdrawals");
    expect(onchain).toContain("isStaleReservedWithdrawal(");
    const tick = onchain.slice(onchain.indexOf("async function processRebalance"));
    // Sweep precedes the policy-enabled early return.
    expect(tick.indexOf("sweepStaleReservedWithdrawals(supabase)"))
      .toBeLessThan(tick.indexOf("rebalance_disabled"));
  });

  it("deposit scan rotates by cursor instead of a fixed first window", () => {
    const scan = onchain.slice(
      onchain.indexOf("async function checkDeposits"),
      onchain.indexOf("async function reconcilePools"),
    );
    expect(scan).toContain('.gt("derivation_index", cursor)');
    expect(scan).toContain("nextDepositScanCursor(");
    expect(scan).toContain("btc_deposit_scan_cursor");
    expect(scan).not.toContain('.order("created_at", { ascending: true })\n    .limit(MAX_SCAN_ADDRESSES)');
  });

  it("address tx history paginates past the newest 25", () => {
    expect(onchain).toContain("/txs/chain/${lastTxid}");
    expect(onchain).toContain("MAX_TX_PAGES");
  });

  it("the cursor migration is additive on the settings singleton", () => {
    const migration = read("supabase/migrations/20261291_btc_deposit_scan_cursor.sql");
    expect(migration).toContain("ADD COLUMN IF NOT EXISTS btc_deposit_scan_cursor");
  });
});
