// Swarm A rendered-QA defect pins (2026-12-15): markets/badges/FX/
// crypto-disconnected walkthrough, code-level (no live browser).
// Each pin is a defect found in that pass; removing the fix fails here.
import { describe, it, expect } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { computeRatesStatus } from "../../src/contexts/CurrencyContext";
import type { ExchangeRateRow } from "../../src/utils/exchangeRates";

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (rel: string) => fs.readFileSync(path.resolve(here, rel), "utf8");

describe("swarm A defects", () => {
  it("alert form follows the selected chart coin", () => {
    const src = read("../../src/components/markets/AlertsPanel.tsx");
    expect(src).toContain("useEffect(() => { setSymbol(defaultSymbol); }, [defaultSymbol]);");
  });

  it("market rows are keyboard-selectable, no invalid aria-selected on tr", () => {
    const src = read("../../src/pages/Markets.tsx");
    expect(src).toContain("aria-label={`View ${coin.symbol} chart`}");
    expect(src).not.toContain("aria-selected={isSelected}");
  });

  it("price chart svg cannot overflow a phone before ResizeObserver fires", () => {
    expect(read("../../src/components/markets/PriceChart.tsx")).toContain("block max-w-full");
  });

  it("Tron address row cannot overflow a phone", () => {
    const src = read("../../src/components/web3/TronUsdtCard.tsx");
    expect(src).toContain('className="min-w-0 flex-1 font-mono"');
    expect(src).toContain('className="shrink-0" onClick={check}');
  });

  it("USDT total is labelled partial when a chain RPC failed", () => {
    const src = read("../../src/components/web3/UsdtWalletCard.tsx");
    expect(src).toContain("partial — ${loadedCount} of ${rows.length} chains loaded");
  });

  it("USDT send is blocked when balance unreadable or no gas", () => {
    const src = read("../../src/components/web3/UsdtWalletCard.tsx");
    expect(src).toContain("balance could not be read, so this send cannot be checked");
    expect(src).toContain("for the network fee, so this transfer cannot be sent yet");
  });
});

describe("computeRatesStatus (FX selector honesty)", () => {
  const now = new Date("2026-12-15T15:30:00Z");
  const row = (from: string, to: string, until: string): ExchangeRateRow => ({
    from_currency: from, to_currency: to, rate: 2,
    valid_from: "2026-12-15T15:00:00Z", valid_until: until,
  });
  const pairs = ["ZMW", "USD", "EUR", "GBP"].flatMap((f) =>
    ["ZMW", "USD", "EUR", "GBP"].filter((t) => t !== f).map((t) => [f, t] as const));

  it("live only when every supported pair is live", () => {
    const rows = pairs.map(([f, t]) => row(f, t, "2026-12-15T16:00:00Z"));
    expect(computeRatesStatus(rows, true, now)).toBe("live");
  });

  it("one expired pair (both directions) is stale, not live", () => {
    const rows = pairs.map(([f, t]) =>
      row(f, t, (f === "ZMW" && t === "USD") || (f === "USD" && t === "ZMW")
        ? "2026-12-15T15:10:00Z" : "2026-12-15T16:00:00Z"));
    expect(computeRatesStatus(rows, true, now)).toBe("stale");
  });

  it("no rows: loading before fetch, unavailable after", () => {
    expect(computeRatesStatus([], false, now)).toBe("loading");
    expect(computeRatesStatus([], true, now)).toBe("unavailable");
  });
});
