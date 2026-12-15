// Markets workstream (CEO order 2026-12-15, beat Binance):
// price charts + price alerts + watchlist on real Coinbase Exchange
// public data. Pinned here:
//   1. Stats/candle parsing validates — malformed data parses to
//      null/empty, never an invented price.
//   2. 24h change math against the stats window open.
//   3. Watchlist/alert storage parsing rejects unknown coins and
//      corrupt payloads.
//   4. Alert evaluation fires exactly once, only with a real price.
//   5. The CSP names the exchange origin the code fetches, the
//      /markets route + nav exist, and the honest-labelling copy
//      (alerts only while the page is open) stays in the UI.

import { describe, it, expect } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  MARKET_COINS,
  TIMEFRAMES,
  formatChangePct,
  formatPrice,
  parseCandles,
  parseStats,
} from "../../src/lib/markets";
import { evaluateAlerts, parseAlerts, parseWatchlist, type PriceAlert } from "../../src/lib/marketsStorage";

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (rel: string) => fs.readFileSync(path.resolve(here, rel), "utf8");

describe("markets data parsing (real prices only)", () => {
  it("lists BTC, ETH, USDT and major coins with USD products", () => {
    const symbols = MARKET_COINS.map((c) => c.symbol);
    expect(symbols).toEqual(expect.arrayContaining(["BTC", "ETH", "USDT", "SOL", "XRP"]));
    for (const coin of MARKET_COINS) expect(coin.productId).toBe(`${coin.symbol}-USD`);
  });

  it("parses a real stats payload and computes 24h change", () => {
    const stats = parseStats(
      "BTC",
      { open: "40000", high: "45000", low: "39000", last: "44000", volume: "123.5" },
      1234,
    );
    expect(stats?.price).toBe(44000);
    expect(stats?.change24hPct).toBeCloseTo(10);
    expect(stats?.fetchedAt).toBe(1234);
  });

  it("rejects missing, zero, negative and non-numeric stats", () => {
    expect(parseStats("BTC", null, 0)).toBeNull();
    expect(parseStats("BTC", { open: "1", high: "1", low: "1", volume: "1" }, 0)).toBeNull();
    expect(parseStats("BTC", { open: "0", high: "1", low: "1", last: "1", volume: "1" }, 0)).toBeNull();
    expect(parseStats("BTC", { open: "x", high: "1", low: "1", last: "1", volume: "1" }, 0)).toBeNull();
  });

  it("parses candles oldest-first, dropping malformed rows", () => {
    const candles = parseCandles([
      [200, 90, 110, 100, 105, 1.5],
      [100, 80, 100, 90, 100, 2],
      [300, 0, 0, 0, 0, 0],
      ["bad"],
      [200, 91, 111, 101, 106, 1],
    ]);
    expect(candles.map((c) => c.time)).toEqual([100, 200]);
    expect(candles[1].close).toBe(106); // later duplicate wins
    expect(parseCandles("nope")).toEqual([]);
    expect(parseCandles(null)).toEqual([]);
  });

  it("keeps every timeframe under the 300-candle API cap", () => {
    for (const tf of Object.values(TIMEFRAMES)) {
      expect(tf.windowSec / tf.granularitySec).toBeLessThanOrEqual(300);
      expect([60, 300, 900, 3600, 21600, 86400]).toContain(tf.granularitySec);
    }
  });

  it("formats prices and changes without inventing digits", () => {
    expect(formatPrice(44882.9)).toBe("$44,882.90");
    expect(formatPrice(0.999)).toBe("$0.9990");
    expect(formatChangePct(1.234)).toBe("+1.23%");
    expect(formatChangePct(-0.5)).toBe("-0.50%");
    expect(formatPrice(Number.NaN)).toBe("—");
  });
});

describe("watchlist + alerts storage", () => {
  it("parses a watchlist, dropping unknowns and duplicates", () => {
    expect(parseWatchlist('["BTC","ETH","BTC","NOPE",42]')).toEqual(["BTC", "ETH"]);
    expect(parseWatchlist("not json")).toEqual([]);
    expect(parseWatchlist(null)).toEqual([]);
    expect(parseWatchlist('{"BTC":true}')).toEqual([]);
  });

  it("parses alerts, dropping invalid rows", () => {
    const raw = JSON.stringify([
      { id: "a1", symbol: "BTC", direction: "above", targetPrice: 50000, createdAt: 1, triggeredAt: null, triggeredPrice: null },
      { id: "a2", symbol: "NOPE", direction: "above", targetPrice: 1, createdAt: 1 },
      { id: "a3", symbol: "ETH", direction: "sideways", targetPrice: 1, createdAt: 1 },
      { id: "a4", symbol: "ETH", direction: "below", targetPrice: -5, createdAt: 1 },
      { symbol: "ETH", direction: "below", targetPrice: 100, createdAt: 1 },
    ]);
    const alerts = parseAlerts(raw);
    expect(alerts).toHaveLength(1);
    expect(alerts[0].id).toBe("a1");
    expect(parseAlerts("garbage")).toEqual([]);
  });

  const alert = (over: Partial<PriceAlert>): PriceAlert => ({
    id: "a1",
    symbol: "BTC",
    direction: "above",
    targetPrice: 50000,
    createdAt: 1,
    triggeredAt: null,
    triggeredPrice: null,
    ...over,
  });

  it("fires an above alert at or above target, exactly once", () => {
    const prices = new Map([["BTC", 50000]]);
    const first = evaluateAlerts([alert({})], prices, 999);
    expect(first.fired).toHaveLength(1);
    expect(first.fired[0].triggeredAt).toBe(999);
    expect(first.fired[0].triggeredPrice).toBe(50000);
    const second = evaluateAlerts(first.alerts, prices, 1000);
    expect(second.fired).toHaveLength(0);
  });

  it("fires a below alert at or below target", () => {
    const { fired } = evaluateAlerts(
      [alert({ direction: "below", targetPrice: 40000 })],
      new Map([["BTC", 39999]]),
      5,
    );
    expect(fired).toHaveLength(1);
  });

  it("never fires without a real price or before the target", () => {
    expect(evaluateAlerts([alert({})], new Map(), 5).fired).toHaveLength(0);
    expect(evaluateAlerts([alert({})], new Map([["BTC", 49999]]), 5).fired).toHaveLength(0);
    expect(evaluateAlerts([alert({})], new Map([["BTC", Number.NaN]]), 5).fired).toHaveLength(0);
  });
});

describe("markets wiring + honest labelling", () => {
  it("CSP connect-src names the exchange origin the code fetches", () => {
    const vercel = read("../../vercel.json");
    expect(vercel).toContain("https://api.exchange.coinbase.com");
    const lib = read("../../src/lib/markets.ts");
    expect(lib).toContain("https://api.exchange.coinbase.com");
  });

  it("the /markets route is public and the nav links to it", () => {
    const routes = read("../../src/components/AnimatedRoutes.tsx");
    expect(routes).toContain('path="/markets"');
    const header = read("../../src/components/Header.tsx");
    expect(header).toContain('to="/markets"');
  });

  it("alerts are labelled as firing only while the page is open", () => {
    const panel = read("../../src/components/markets/AlertsPanel.tsx");
    expect(panel).toContain("while this Markets page is open");
    expect(panel).toContain("do not fire while the app is closed");
  });

  it("the page names its price source and shows unavailable, not invented, prices", () => {
    const page = read("../../src/pages/Markets.tsx");
    expect(page).toContain("Coinbase Exchange");
    expect(page).toContain("Unavailable");
    expect(page).toContain("market");
    expect(page.toLowerCase()).toContain("information only");
  });
});
