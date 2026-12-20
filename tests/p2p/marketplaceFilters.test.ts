// Stream E: Binance-style marketplace filters, merchant reputation,
// stablecoin fee quotes and capability parsing. Fixtures live ONLY
// here in tests — production renders real rows or honest empties.

import { describe, expect, it } from "vitest";
import {
  DEFAULT_FILTERS,
  assetMeta,
  emptyReason,
  filterAds,
  merchantReputation,
  parseStablecoinToMicro,
  stablecoinFeeQuote,
  type MarketplaceFilters,
} from "../../src/utils/p2pMarketplace";
import { parseStablecoinCapability } from "../../src/services/stablecoinCheckout";
import type { P2pAd, P2pTraderPublic } from "../../src/services/p2pService";

const ad = (patch: Partial<P2pAd>): P2pAd => ({
  id: "ad-1",
  owner_id: "owner-1",
  side: "sell_crypto",
  asset: "BTC",
  fiat_currency: "ZMW",
  price_type: "fixed",
  fixed_price_zmw: 1_000_000,
  margin_percent: null,
  total_amount_minor: 100_000,
  min_order_zmw: 100,
  max_order_zmw: 5_000,
  payment_method_types: ["mobile_money"],
  payment_window_minutes: 30,
  settle_delay_minutes: 0,
  terms: null,
  min_counterparty_tier: "T1",
  min_counterparty_trades: 0,
  status: "active",
  created_at: "2026-12-20T00:00:00Z",
  updated_at: "2026-12-20T00:00:00Z",
  ...patch,
});

const profile = (patch: Partial<P2pTraderPublic>): P2pTraderPublic => ({
  user_id: "owner-1",
  nickname: null,
  trades_completed: 0,
  trades_as_buyer: 0,
  trades_as_seller: 0,
  disputes_won: 0,
  disputes_lost: 0,
  volume_zmw_completed: 0,
  median_release_minutes: null,
  first_trade_at: null,
  ...patch,
});

const f = (patch: Partial<MarketplaceFilters>): MarketplaceFilters => ({
  ...DEFAULT_FILTERS,
  ...patch,
});

describe("availability honesty", () => {
  it("BTC live, USDT not live, USDC planned — with reasons", () => {
    expect(assetMeta("BTC").availability).toBe("live");
    expect(assetMeta("USDT").availability).toBe("not_live");
    expect(assetMeta("USDT").unavailableReason).toMatch(/not live/i);
    expect(assetMeta("USDC").availability).toBe("planned");
  });

  it("non-live asset/country/currency never returns ads, even if rows claim to match", () => {
    const usdtAd = ad({ asset: "USDT" });
    expect(filterAds([usdtAd], f({ asset: "USDT" }), null)).toEqual([]);
    expect(filterAds([ad({})], f({ country: "KE" }), null)).toEqual([]);
    expect(filterAds([ad({})], f({ currency: "USD" }), null)).toEqual([]);
    expect(emptyReason(f({ asset: "USDT" }), 0)).toBe("asset_not_live");
    expect(emptyReason(f({ country: "NG" }), 0)).toBe("country_not_live");
    expect(emptyReason(f({}), 0)).toBe("no_ads_match");
    expect(emptyReason(f({}), 3)).toBe("none");
  });
});

describe("filterAds", () => {
  const ads = [
    ad({ id: "cheap", fixed_price_zmw: 900_000 }),
    ad({ id: "dear", owner_id: "owner-2", fixed_price_zmw: 1_100_000, payment_method_types: ["bank"] }),
    ad({ id: "buy-side", side: "buy_crypto", fixed_price_zmw: 950_000 }),
    ad({ id: "paused", status: "paused", fixed_price_zmw: 800_000 }),
    ad({ id: "mine", owner_id: "me", fixed_price_zmw: 700_000 }),
  ];

  it("buy intent shows sell ads, cheapest first, own + paused hidden", () => {
    const out = filterAds(ads, f({ excludeOwnerId: "me" }), 1_000_000);
    expect(out.map((a) => a.id)).toEqual(["cheap", "dear"]);
  });

  it("sell intent shows buy ads", () => {
    const out = filterAds(ads, f({ intent: "sell", excludeOwnerId: "me" }), 1_000_000);
    expect(out.map((a) => a.id)).toEqual(["buy-side"]);
  });

  it("payment method and amount filters apply to ad limits", () => {
    expect(
      filterAds(ads, f({ paymentMethod: "bank", excludeOwnerId: "me" }), null).map((a) => a.id),
    ).toEqual(["dear"]);
    expect(filterAds(ads, f({ amount: 50, excludeOwnerId: "me" }), null)).toEqual([]);
    expect(
      filterAds(ads, f({ amount: 500, excludeOwnerId: "me" }), null).length,
    ).toBe(2);
    expect(filterAds(ads, f({ amount: 99_999, excludeOwnerId: "me" }), null)).toEqual([]);
  });

  it("sorts by completed trades and release speed from real profiles", () => {
    const profiles = {
      "owner-1": profile({ trades_completed: 3, median_release_minutes: 40 }),
      "owner-2": profile({ user_id: "owner-2", trades_completed: 90, median_release_minutes: 5 }),
    };
    expect(
      filterAds(ads, f({ sort: "most_completed", excludeOwnerId: "me" }), null, profiles)[0].id,
    ).toBe("dear");
    expect(
      filterAds(ads, f({ sort: "fastest_release", excludeOwnerId: "me" }), null, profiles)[0].id,
    ).toBe("dear");
  });
});

describe("merchantReputation — no invented stars", () => {
  it("null profile and zero-history read honestly", () => {
    expect(merchantReputation(null)).toBeNull();
    const rep = merchantReputation(profile({}))!;
    expect(rep.completionRate).toBeNull();
    expect(rep.activityTier).toBe("New");
  });

  it("completion, tiers from completed trades only", () => {
    const rep = merchantReputation(
      profile({ trades_completed: 99, disputes_lost: 1, median_release_minutes: 12 }),
    )!;
    expect(rep.completionRate).toBe(99);
    expect(rep.activityTier).toBe("Established");
    expect(merchantReputation(profile({ trades_completed: 250 }))!.activityTier).toBe(
      "Top merchant",
    );
  });
});

describe("stablecoin fee quote (pre-confirm arithmetic)", () => {
  it("buyer-pays: fee on top, seller whole; ceil to micro", () => {
    const q = stablecoinFeeQuote(25_000_000, 100, "buyer"); // 25 USDT, 1%
    expect(q.feeMicro).toBe(250_000);
    expect(q.totalMicro).toBe(25_250_000);
    expect(q.sellerReceivesMicro).toBe(25_000_000);
    expect(stablecoinFeeQuote(1, 1, "buyer").feeMicro).toBe(1); // ceil
  });

  it("seller-pays: total is price, seller nets fee", () => {
    const q = stablecoinFeeQuote(25_000_000, 100, "seller");
    expect(q.totalMicro).toBe(25_000_000);
    expect(q.sellerReceivesMicro).toBe(24_750_000);
  });

  it("parses decimal amounts to micro without floats", () => {
    expect(parseStablecoinToMicro("25")).toBe(25_000_000);
    expect(parseStablecoinToMicro("0.000001")).toBe(1);
    expect(parseStablecoinToMicro("1.1234567")).toBeNull();
    expect(parseStablecoinToMicro("-5")).toBeNull();
    expect(parseStablecoinToMicro("abc")).toBeNull();
    expect(parseStablecoinToMicro("0")).toBeNull();
  });
});

describe("parseStablecoinCapability — server-advertised only", () => {
  it("absent/malformed payloads read as unavailable", () => {
    expect(parseStablecoinCapability(null)).toBeNull();
    expect(parseStablecoinCapability(undefined)).toBeNull();
    expect(parseStablecoinCapability({})).toBeNull();
    expect(parseStablecoinCapability({ assets: [] })).toBeNull();
    expect(
      parseStablecoinCapability({ assets: [{ asset: "DOGE", chains: [{}] }] }),
    ).toBeNull();
    // Chain without a contract is unsafe to present.
    expect(
      parseStablecoinCapability({
        assets: [{ asset: "USDT", chains: [{ chain: "tron" }] }],
      }),
    ).toBeNull();
  });

  it("valid payload parses with fee truth intact", () => {
    const cap = parseStablecoinCapability({
      assets: [
        {
          asset: "USDT",
          fee_bps: 100,
          fee_bearer: "buyer",
          min_amount_micro: 1_000_000,
          max_amount_micro: null,
          chains: [
            {
              chain: "tron",
              label: "Tron (TRC-20)",
              contract: "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t",
              decimals: 6,
              required_confirmations: 19,
            },
          ],
        },
      ],
    });
    expect(cap?.assets[0].asset).toBe("USDT");
    expect(cap?.assets[0].fee_bps).toBe(100);
    expect(cap?.assets[0].chains[0].required_confirmations).toBe(19);
  });
});
