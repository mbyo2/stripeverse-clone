// Custodial wallet frontend (Stream A, 2026-12-20): pure-logic
// behaviour + source pins for the honesty gates that must never
// regress — no address/QR while gated, fees pre-confirm, legacy
// convert never called from UI, Send/Receive always visible.

import { describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  ASSET_META, ASSET_ORDER, depositGate, filterHistory, formatMinor,
  velocityUsed, withdrawSummary, type HistoryEntry,
} from "../../src/lib/custodialWallet";
import type { UsdtDepositInfo } from "../../src/lib/usdtCustodial";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../..");
const read = (p: string) => fs.readFileSync(path.join(repoRoot, p), "utf8");

const info = (over: Partial<UsdtDepositInfo> = {}): UsdtDepositInfo => ({
  config: {
    deposits_enabled: false, withdrawals_enabled: false,
    convert_enabled: false, min_deposit_micro: 1_000_000,
    min_withdraw_micro: 10_000_000, max_withdraw_micro: null,
    convert_spread_bps: 0,
  },
  chains: [{
    id: "tron", label: "Tron (TRC-20)", family: "tron", contract: "T",
    decimals: 6, deployment: "native", required_confirmations: 19,
    explorer_tx_base: "",
  }],
  configured: { evm: false, tron: false },
  account: { balance_micro: 0, reserved_micro: 0, available_micro: 0 },
  families: {
    evm: { status: "not_configured", addresses: [] },
    tron: { status: "not_configured", addresses: [] },
  },
  ...over,
});

describe("asset registry", () => {
  it("covers BTC/USDT/USDC/USD/ZMW with correct minor decimals", () => {
    expect(ASSET_ORDER).toEqual(["BTC", "USDT", "USDC", "USD", "ZMW"]);
    expect(ASSET_META.BTC.decimals).toBe(8);
    expect(ASSET_META.USDT.decimals).toBe(6);
    expect(ASSET_META.USDC.decimals).toBe(6);
    expect(ASSET_META.USD.decimals).toBe(2);
    expect(ASSET_META.ZMW.scope).toBe("Zambia");
    expect(ASSET_META.USDC.issuerNote).toMatch(/Tron is not supported/);
  });
});

describe("formatMinor", () => {
  it("formats per-asset decimals without floats", () => {
    expect(formatMinor(123_456_789, 8)).toBe("1.23456789");
    expect(formatMinor(1_500_000, 6)).toBe("1.5");
    expect(formatMinor(12345, 2)).toBe("123.45");
    expect(formatMinor(0, 6)).toBe("0");
    expect(formatMinor(-2_000_000n, 6)).toBe("-2");
    expect(formatMinor(null, 6)).toBe("unavailable");
    expect(formatMinor(undefined, 2)).toBe("unavailable");
  });
});

describe("depositGate — address/QR only when configured + enabled", () => {
  it("refuses with no address when not configured", () => {
    const g = depositGate(info(), "tron");
    expect(g.showAddress).toBe(false);
    expect(g.address).toBeNull();
    expect(g.reason).toMatch(/not configured/);
  });
  it("refuses when configured but deposits disabled, even if an address leaked", () => {
    const g = depositGate(info({
      configured: { evm: true, tron: true },
      families: {
        evm: { status: "ready", addresses: [] },
        tron: { status: "ready", addresses: [{ chain: "tron", address: "TXYZ", derivation_index: 0 }] },
      },
    }), "tron");
    expect(g.showAddress).toBe(false);
    expect(g.address).toBeNull();
  });
  it("refuses when enabled but family not ready", () => {
    const base = info({ configured: { evm: true, tron: true } });
    base.config.deposits_enabled = true;
    const g = depositGate(base, "tron");
    expect(g.showAddress).toBe(false);
    expect(g.address).toBeNull();
  });
  it("shows the real address only when enabled + ready + present", () => {
    const base = info({
      configured: { evm: true, tron: true },
      families: {
        evm: { status: "ready", addresses: [] },
        tron: { status: "ready", addresses: [{ chain: "tron", address: "TXYZ", derivation_index: 0 }] },
      },
    });
    base.config.deposits_enabled = true;
    const g = depositGate(base, "tron");
    expect(g.showAddress).toBe(true);
    expect(g.address).toBe("TXYZ");
  });
});

describe("withdraw fee + velocity", () => {
  it("fee is charged on top: total debit = amount + fee, receive = amount", () => {
    const s = withdrawSummary(10_000_000n, 2_000_000n);
    expect(s.totalDebitMicro).toBe(12_000_000n);
    expect(s.receiveMicro).toBe(10_000_000n);
  });
  it("velocity counts only live statuses inside rolling 24h, amount+fee", () => {
    const now = Date.parse("2026-12-20T12:00:00Z");
    const rows = [
      { amount_micro: 5_000_000, fee_micro: 1_000_000, status: "queued", created_at: "2026-12-20T11:00:00Z" },
      { amount_micro: 9_000_000, fee_micro: 0, status: "cancelled", created_at: "2026-12-20T11:00:00Z" },
      { amount_micro: 9_000_000, fee_micro: 0, status: "confirmed", created_at: "2026-12-18T11:00:00Z" },
    ];
    expect(velocityUsed(rows, now)).toEqual({ usedMicro: 6_000_000n, count: 1 });
  });
});

describe("history filters", () => {
  const entries: HistoryEntry[] = [
    { id: "1", kind: "deposit", asset: "USDT", title: "Deposit 5 USDT", detail: "tx abc", status: "Credited", createdAt: "2026-12-20T10:00:00Z" },
    { id: "2", kind: "withdrawal", asset: "USDT", title: "Withdraw 5 USDT", detail: "To TXYZ", status: "Queued", createdAt: "2026-12-20T11:00:00Z" },
    { id: "3", kind: "convert", asset: "BTC", title: "Convert BTC", detail: "fee", status: "Completed", createdAt: "2026-12-20T09:00:00Z" },
  ];
  it("filters by kind, asset and query, newest first", () => {
    expect(filterHistory(entries, { kind: "all", asset: "all", query: "" }).map((e) => e.id))
      .toEqual(["2", "1", "3"]);
    expect(filterHistory(entries, { kind: "deposit", asset: "all", query: "" }).map((e) => e.id))
      .toEqual(["1"]);
    expect(filterHistory(entries, { kind: "all", asset: "BTC", query: "" }).map((e) => e.id))
      .toEqual(["3"]);
    expect(filterHistory(entries, { kind: "all", asset: "all", query: "txyz" }).map((e) => e.id))
      .toEqual(["2"]);
  });
});

describe("source pins", () => {
  const page = read("src/pages/CustodialWallet.tsx");
  const lib = read("src/lib/custodialWallet.ts");

  it("route is wired and protected", () => {
    const routes = read("src/components/AnimatedRoutes.tsx");
    expect(routes).toContain('path="/wallet/custodial"');
    expect(routes).toContain("<ProtectedPage><CustodialWallet /></ProtectedPage>");
  });

  it("Send and Receive always visible (top actions + mobile bar)", () => {
    expect(page).toContain("Send / Receive — always visible");
    expect(page).toContain("Mobile Send/Receive bar");
    expect(page.match(/\/> Send\b/g)?.length).toBeGreaterThanOrEqual(2);
    expect(page.match(/\/> Receive\b/g)?.length).toBeGreaterThanOrEqual(2);
  });

  it("QR renders only behind depositGate", () => {
    expect(page).toContain("gate.showAddress && gate.address && chain && info");
    expect(page).toContain("<QRCodeSVG value={gate.address}");
  });

  it("convert uses stablecoin-convert persisted quotes, never legacy", () => {
    expect(lib).toContain('"stablecoin-convert"');
    expect(lib).toContain('action: "quote"');
    expect(lib).toContain("quote_id: quoteId");
    const card = read("src/components/wallet/CustodialUsdtCard.tsx");
    expect(card).toContain("quoteStableConvert");
    expect(card).not.toContain("quoteUsdtConvert");
    const usdtLib = read("src/lib/usdtCustodial.ts");
    expect(usdtLib).not.toContain('invoke<{ quote: ConvertQuote }>("usdt-convert"');
  });

  it("withdraw shows fee, total debit, allowlist, TOTP step-up, velocity pre-confirm", () => {
    expect(page).toContain("Total debited");
    expect(page).toContain("Network fee");
    expect(page).toContain("<WithdrawalAllowlistCard />");
    expect(page).toContain("StepUpCodeField");
    expect(page).toContain("Rolling 24-hour velocity");
    expect(page).toContain('usdtSafetyDestination(wdChain, wdAddress)');
  });

  it("licence and ISC2 claims are truthful", () => {
    expect(page).toContain("holds no Bank of Zambia licence");
    expect(page).toContain("provisional pass");
    expect(page).toContain("not a completed");
    expect(page).not.toMatch(/safer than Binance|licensed and insured|fully certified/i);
  });

  it("admin panel: pools, PoR, queue approve, fee setter", () => {
    const panel = read("src/components/admin/UsdtPoolPanel.tsx");
    expect(panel).toContain('action: "overview"');
    expect(panel).toContain('action: "queue"');
    expect(panel).toContain('transition(row, "approve")');
    expect(panel).toContain('action: "set_fee"');
    expect(panel).toContain("stable_por_snapshots");
    expect(panel).toContain("not observed");
  });

  it("mobile fit: no fixed widths beyond phone, tabular numerals", () => {
    expect(page).toContain("max-w-[1100px]");
    expect(page).not.toMatch(/(?<![-\w])w-\[(4[4-9]\d|[5-9]\d\d|\d{4,})px\]/);
    expect(page).toContain("tabular-nums");
  });
});
