// Dynamic marketplace price (CEO report 2026-12-20: "Bitcoin
// marketplace price not changing though it must be dynamic").
// Backend snapshots land every 60s; the client must poll faster
// than that, tick its age label, and show real direction only.
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { priceAgeLabel, priceDirection } from "@/utils/p2pUi";

describe("priceDirection", () => {
  it("reports real moves only", () => {
    expect(priceDirection(100, 101)).toBe("up");
    expect(priceDirection(101, 100)).toBe("down");
    expect(priceDirection(100, 100)).toBe("flat");
    expect(priceDirection(null, 100)).toBe("flat");
    expect(priceDirection(100, undefined)).toBe("flat");
    expect(priceDirection(0, 100)).toBe("flat");
  });
});

describe("priceAgeLabel", () => {
  const t0 = Date.parse("2026-12-20T18:32:03Z");
  it("ticks in seconds under a minute", () => {
    expect(priceAgeLabel("2026-12-20T18:32:03Z", t0)).toBe("0s ago");
    expect(priceAgeLabel("2026-12-20T18:32:03Z", t0 + 12_000)).toBe("12s ago");
    expect(priceAgeLabel("2026-12-20T18:32:03Z", t0 + 59_000)).toBe("59s ago");
  });
  it("rolls into minutes and clamps future timestamps", () => {
    expect(priceAgeLabel("2026-12-20T18:32:03Z", t0 + 65_000)).toBe("1m 5s ago");
    expect(priceAgeLabel("2026-12-20T18:32:03Z", t0 + 180_000)).toBe("3m ago");
    expect(priceAgeLabel("2026-12-20T18:32:03Z", t0 - 5_000)).toBe("0s ago");
  });
});

describe("dynamic refresh wiring", () => {
  const hooks = readFileSync("src/hooks/useP2p.ts", "utf8");
  const marketplace = readFileSync("src/pages/P2PMarketplace.tsx", "utf8");
  const markets = readFileSync("src/pages/Markets.tsx", "utf8");
  const convert = readFileSync("src/components/web3/ConvertQuoteCard.tsx", "utf8");

  it("polls price faster than the 60s snapshot writer", () => {
    expect(hooks).toContain("P2P_PRICE_POLL_MS = 15_000");
    expect(hooks).toContain("refetchInterval: P2P_PRICE_POLL_MS");
    expect(hooks).toContain("P2P_ADS_POLL_MS = 30_000");
    expect(hooks).toContain("refetchOnWindowFocus: true");
  });
  it("marketplace ticks age and shows direction + USD index", () => {
    expect(marketplace).toContain("priceAgeLabel(priceQuery.data.created_at, nowMs)");
    expect(marketplace).toContain("priceDirection(prevIndexRef.current, indexZmw)");
    expect(marketplace).toContain("index_usd");
    expect(marketplace).toContain("New price every minute");
  });
  it("markets and convert refresh dynamically", () => {
    expect(markets).toContain("STATS_REFETCH_MS = 10_000");
    expect(convert).toContain("15_000");
    expect(convert).toContain("visibilityState");
  });
});
