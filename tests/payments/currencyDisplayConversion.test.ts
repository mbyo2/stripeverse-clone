// Display-conversion pins (CEO, 2026-12-15: "pages showing 0.5 ZMW
// others 0.5 USD, changing currency FX not working").
//
// Root cause being pinned against: the selector changed only a
// label preference. Balance surfaces rendered the stored amount in
// its own currency whatever the selector said (FX "not working"),
// and the one labelling helper could put a $ sign on a ZMW number
// unchanged (0.5 ZMW → "$0.50"). The fix converts the stored base
// amount at the exchange_rates rate for display; the stored amount
// itself never changes.
//
// Stated rate for every expected value below: 1 USD = 21.841888 ZMW
// (open.er-api.com, 2026-12-15), i.e. ZMW→USD = 1/21.841888.

import { describe, it, expect } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  convertForDisplay,
  resolveDisplayRate,
  type ExchangeRateRow,
} from "../../src/utils/exchangeRates";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../..");
const read = (rel: string) => fs.readFileSync(path.join(repoRoot, rel), "utf8");

const NOW = new Date("2026-12-15T10:00:00.000Z");
const USD_ZMW = 21.841888;

const liveRows: ExchangeRateRow[] = [
  {
    from_currency: "USD",
    to_currency: "ZMW",
    rate: USD_ZMW,
    valid_from: "2026-12-15T09:50:00.000Z",
    valid_until: "2026-12-15T10:50:00.000Z",
  },
  {
    from_currency: "ZMW",
    to_currency: "USD",
    rate: 1 / USD_ZMW,
    valid_from: "2026-12-15T09:50:00.000Z",
    valid_until: "2026-12-15T10:50:00.000Z",
  },
  {
    from_currency: "USD",
    to_currency: "EUR",
    rate: 0.929898,
    valid_from: "2026-12-15T09:50:00.000Z",
    valid_until: "2026-12-15T10:50:00.000Z",
  },
  {
    from_currency: "EUR",
    to_currency: "USD",
    rate: 1 / 0.929898,
    valid_from: "2026-12-15T09:50:00.000Z",
    valid_until: "2026-12-15T10:50:00.000Z",
  },
];

describe("conversion math at the stated rate (1 USD = 21.841888 ZMW)", () => {
  it("K0.50 displays as ≈ $0.0229 in USD — converted, never relabelled $0.50", () => {
    const out = convertForDisplay(0.5, liveRows, "ZMW", "USD", NOW);
    expect(out).not.toBeNull();
    expect(out!.amount).toBeCloseTo(0.5 / USD_ZMW, 10);
    expect(out!.amount).toBeCloseTo(0.0229, 4);
    expect(out!.amount).not.toBeCloseTo(0.5, 2);
    expect(out!.rate.stale).toBe(false);
  });

  it("$0.50 displays as ≈ K10.92 in ZMW", () => {
    const out = convertForDisplay(0.5, liveRows, "USD", "ZMW", NOW);
    expect(out!.amount).toBeCloseTo(0.5 * USD_ZMW, 10);
    expect(out!.amount.toFixed(2)).toBe("10.92");
  });

  it("K218.42 ≈ $10.00 and the round-trip returns the stored amount", () => {
    const usd = convertForDisplay(218.41888, liveRows, "ZMW", "USD", NOW)!;
    expect(usd.amount).toBeCloseTo(10, 6);
    const back = convertForDisplay(usd.amount, liveRows, "USD", "ZMW", NOW)!;
    expect(back.amount).toBeCloseTo(218.41888, 6);
  });

  it("same-currency display is identity and never stale, even with no rows", () => {
    expect(convertForDisplay(0.5, [], "ZMW", "ZMW", NOW)).toEqual({
      amount: 0.5,
      rate: { rate: 1, stale: false, asOf: null },
    });
  });

  it("resolves the inverse pair when only one direction is stored", () => {
    const onlyUsdZmw = liveRows.filter(
      (r) => r.from_currency === "USD" && r.to_currency === "ZMW",
    );
    const out = convertForDisplay(21.841888, onlyUsdZmw, "ZMW", "USD", NOW)!;
    expect(out.amount).toBeCloseTo(1, 8);
  });

  it("EUR wallet in USD display converts at its own pair", () => {
    const out = convertForDisplay(10, liveRows, "EUR", "USD", NOW)!;
    expect(out.amount).toBeCloseTo(10 / 0.929898, 8);
  });
});

describe("stale / unavailable honesty", () => {
  const expired: ExchangeRateRow[] = liveRows.map((r) => ({
    ...r,
    valid_from: "2026-12-14T09:50:00.000Z",
    valid_until: "2026-12-14T10:50:00.000Z",
  }));

  it("an expired rate still converts for display but is marked stale", () => {
    const rate = resolveDisplayRate(expired, "ZMW", "USD", NOW)!;
    expect(rate.stale).toBe(true);
    expect(rate.asOf).toBe("2026-12-14T09:50:00.000Z");
    const out = convertForDisplay(0.5, expired, "ZMW", "USD", NOW)!;
    expect(out.amount).toBeCloseTo(0.5 / USD_ZMW, 10);
    expect(out.rate.stale).toBe(true);
  });

  it("a live rate beats a newer expired row for the same pair", () => {
    const rows = [
      ...liveRows,
      {
        from_currency: "ZMW",
        to_currency: "USD",
        rate: 0.5, // bogus future-dated row must not win
        valid_from: "2026-12-16T09:50:00.000Z",
        valid_until: "2026-12-16T10:50:00.000Z",
      },
    ];
    const out = convertForDisplay(0.5, rows, "ZMW", "USD", NOW)!;
    expect(out.amount).toBeCloseTo(0.5 / USD_ZMW, 10);
    expect(out.rate.stale).toBe(false);
  });

  it("no known rate → null, so the caller renders native instead of relabelling", () => {
    expect(convertForDisplay(0.5, [], "ZMW", "USD", NOW)).toBeNull();
    expect(convertForDisplay(0.5, null, "ZMW", "USD", NOW)).toBeNull();
    expect(resolveDisplayRate(liveRows, "BTC", "USD", NOW)).toBeNull();
  });
});

describe("single-source wiring pins", () => {
  const ctx = read("src/contexts/CurrencyContext.tsx");

  it("the context is the one FX source: read-only exchange_rates SELECT + cache", () => {
    expect(ctx).toContain(".from('exchange_rates')");
    expect(ctx).toContain(".select('from_currency, to_currency, rate, valid_from, valid_until')");
    expect(ctx).toContain("display_exchange_rates_v1");
    // Switching/converting must never write money state.
    expect(ctx).not.toContain(".insert(");
    expect(ctx).not.toContain(".update(");
    expect(ctx).not.toContain(".delete(");
    expect(ctx).not.toContain(".upsert(");
    expect(ctx).not.toContain(".rpc(");
  });

  it("formatConverted falls back to native, never to a relabel", () => {
    expect(ctx).toContain("if (!converted) return formatMoneyInCurrency(amount, from);");
  });

  it("balance surfaces render through the converting component/helper", () => {
    expect(read("src/components/wallet/WalletBalance.tsx")).toContain(
      "baseCurrency={wallet?.currency || 'ZMW'}",
    );
    expect(read("src/pages/Dashboard.tsx")).toContain(
      '<ConvertedAmount amount={dashboardStats?.totalBalance || 0} baseCurrency="ZMW" />',
    );
    expect(read("src/pages/MultiCurrencyWallet.tsx")).toContain(
      "<ConvertedAmount amount={Number(w.balance) || 0} baseCurrency={w.currency} />",
    );
    expect(read("src/components/wallet/VirtualCardList.tsx")).toContain(
      "<ConvertedAmount amount={card.balance} baseCurrency={card.currency} />",
    );
  });

  it("ledger rows stay native with their own code (no undefined-override relabel)", () => {
    expect(read("src/components/wallet/TransactionHistory.tsx")).toContain(
      "formatInCurrency(transaction.amount, transaction.currency)",
    );
    expect(read("src/components/TransactionReceipt.tsx")).toContain(
      "formatInCurrency(transaction.amount, transaction.currency)",
    );
    expect(read("src/components/wallet/TransactionHistory.tsx")).not.toContain(
      "toSupportedCurrency",
    );
  });

  it("the selector persists and surfaces stale/unavailable honestly", () => {
    expect(ctx).toContain("const STORAGE_KEY = 'preferred_currency'");
    expect(ctx).toContain("localStorage.setItem(STORAGE_KEY, newCurrency)");
    const selector = read("src/components/CurrencySelector.tsx");
    expect(selector).toContain("stale rate");
    expect(selector).toContain("FX unavailable");
  });
});
