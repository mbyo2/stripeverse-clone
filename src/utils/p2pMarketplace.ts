// Binance-style P2P marketplace logic (Stream E, 2026-12-20).
//
// Pure functions only — every number here is derived from rows the
// server actually returned. Availability registries below are the
// HONESTY contract: an asset/country/currency is "live" only when
// the backend really settles it today. USDT escrow is NOT live
// (custodial USDT itself is built-but-disabled, docs/CUSTODIAL-
// USDT.md; P2P escrow is Bitcoin-only), USDC is planned (watcher
// asset loop owed), and the fiat leg is Zambia/ZMW only. The UI
// renders those states as explicit empty states — never as fake
// ads, fake liquidity, or a disabled-looking live market.

import { adEffectivePriceZmw } from "@/utils/p2pUi";
import type { P2pAd, P2pTraderPublic } from "@/services/p2pService";

export type P2pAsset = "BTC" | "USDT" | "USDC";
export type Availability = "live" | "not_live" | "planned";

export interface AssetMeta {
  asset: P2pAsset;
  label: string;
  availability: Availability;
  /** Why it is not tradable yet — shown verbatim in the empty state. */
  unavailableReason?: string;
  /** Scope truth: the crypto leg vs the fiat leg differ. */
  scopeNote: string;
}

export const P2P_ASSETS: readonly AssetMeta[] = [
  {
    asset: "BTC",
    label: "Bitcoin (BTC)",
    availability: "live",
    scopeNote: "Bitcoin is global; the kwacha payment leg runs on Zambian rails.",
  },
  {
    asset: "USDT",
    label: "Tether USD (USDT)",
    availability: "not_live",
    unavailableReason:
      "USDT P2P escrow is not live yet. Custodial USDT deposits are built but switched off until custody keys and float are in place, and P2P escrow locks Bitcoin only today. No USDT ads can be posted or taken until that changes — this space stays empty rather than showing ads that cannot settle.",
    scopeNote: "When it opens, USDT will be global; the fiat leg depends on the ad's country.",
  },
  {
    asset: "USDC",
    label: "USD Coin (USDC)",
    availability: "planned",
    unavailableReason:
      "USDC is planned, not live. It needs the asset-aware deposit watcher and per-asset pool accounting before any balance — let alone P2P escrow — can be offered. There are no USDC ads.",
    scopeNote: "Planned as a global asset once custody watching ships.",
  },
];

export function assetMeta(asset: P2pAsset): AssetMeta {
  return P2P_ASSETS.find((a) => a.asset === asset) ?? P2P_ASSETS[0];
}

export interface CountryMeta {
  code: string;
  label: string;
  availability: Availability;
  currencies: string[];
}

export const P2P_COUNTRIES: readonly CountryMeta[] = [
  { code: "ZM", label: "Zambia", availability: "live", currencies: ["ZMW"] },
  // Listed so the filter shape is Binance-like and the roadmap is
  // visible, but every non-Zambia entry is explicitly not live:
  // selecting one can only ever show the honest empty state, and
  // the select renders them disabled.
  { code: "KE", label: "Kenya", availability: "planned", currencies: ["KES"] },
  { code: "NG", label: "Nigeria", availability: "planned", currencies: ["NGN"] },
  { code: "ZA", label: "South Africa", availability: "planned", currencies: ["ZAR"] },
  { code: "GH", label: "Ghana", availability: "planned", currencies: ["GHS"] },
];

export const P2P_CURRENCIES: readonly {
  code: string;
  label: string;
  availability: Availability;
}[] = [
  { code: "ZMW", label: "Zambian kwacha (ZMW)", availability: "live" },
  { code: "USD", label: "US dollar (USD)", availability: "planned" },
  { code: "KES", label: "Kenyan shilling (KES)", availability: "planned" },
  { code: "NGN", label: "Nigerian naira (NGN)", availability: "planned" },
  { code: "ZAR", label: "South African rand (ZAR)", availability: "planned" },
  { code: "GHS", label: "Ghanaian cedi (GHS)", availability: "planned" },
];

export type MarketplaceIntent = "buy" | "sell";
export type MarketplaceSort = "best_price" | "most_completed" | "fastest_release";

export interface MarketplaceFilters {
  intent: MarketplaceIntent;
  asset: P2pAsset;
  /** ISO country code; ads carry no country column yet — the live
   *  market is ZM/ZMW, so any other country matches nothing. */
  country: string;
  currency: string;
  /** payment_method_types entry, or "all". */
  paymentMethod: string;
  /** Fiat amount the taker wants to trade; ad must cover it. */
  amount: number | null;
  sort: MarketplaceSort;
  /** Hide the viewer's own ads (marketplace) vs show them. */
  excludeOwnerId?: string | null;
}

export const DEFAULT_FILTERS: MarketplaceFilters = {
  intent: "buy",
  asset: "BTC",
  country: "ZM",
  currency: "ZMW",
  paymentMethod: "all",
  amount: null,
  sort: "best_price",
};

/**
 * Filter + sort real ads. Returns [] for any non-live asset /
 * country / currency combination even if a stray row claimed to
 * match — the UI must never present an unsettleable market as
 * tradable. (If the backend later opens USDT escrow, flipping
 * P2P_ASSETS availability is the deliberate, reviewed change.)
 */
export function filterAds(
  ads: readonly P2pAd[],
  filters: MarketplaceFilters,
  indexZmw: number | null,
  profiles: Record<string, P2pTraderPublic> = {},
): P2pAd[] {
  if (assetMeta(filters.asset).availability !== "live") return [];
  const country = P2P_COUNTRIES.find((c) => c.code === filters.country);
  if (!country || country.availability !== "live") return [];
  const currency = P2P_CURRENCIES.find((c) => c.code === filters.currency);
  if (!currency || currency.availability !== "live") return [];

  const side: P2pAd["side"] = filters.intent === "buy" ? "sell_crypto" : "buy_crypto";
  const amount = filters.amount;
  const filtered = ads.filter(
    (a) =>
      a.status === "active" &&
      a.side === side &&
      a.asset === filters.asset &&
      a.fiat_currency === filters.currency &&
      (filters.paymentMethod === "all" ||
        a.payment_method_types.includes(filters.paymentMethod)) &&
      (amount === null ||
        !Number.isFinite(amount) ||
        amount <= 0 ||
        (amount >= Number(a.min_order_zmw) && amount <= Number(a.max_order_zmw))) &&
      (!filters.excludeOwnerId || a.owner_id !== filters.excludeOwnerId),
  );

  const price = (a: P2pAd) => adEffectivePriceZmw(a, indexZmw);
  return [...filtered].sort((a, b) => {
    if (filters.sort === "most_completed") {
      const d =
        (profiles[b.owner_id]?.trades_completed ?? 0) -
        (profiles[a.owner_id]?.trades_completed ?? 0);
      if (d !== 0) return d;
    }
    if (filters.sort === "fastest_release") {
      const ra = profiles[a.owner_id]?.median_release_minutes ?? Number.POSITIVE_INFINITY;
      const rb = profiles[b.owner_id]?.median_release_minutes ?? Number.POSITIVE_INFINITY;
      if (ra !== rb) return ra - rb;
    }
    const pa = price(a) ?? Number.POSITIVE_INFINITY;
    const pb = price(b) ?? Number.POSITIVE_INFINITY;
    // Best price for the TAKER: cheapest when buying, highest when selling.
    return filters.intent === "buy" ? pa - pb : pb - pa;
  });
}

/** Why the list is empty, in priority order — drives empty-state copy. */
export type EmptyReason =
  | "asset_not_live"
  | "country_not_live"
  | "currency_not_live"
  | "no_ads_match"
  | "none";

export function emptyReason(
  filters: MarketplaceFilters,
  visibleCount: number,
): EmptyReason {
  if (assetMeta(filters.asset).availability !== "live") return "asset_not_live";
  const country = P2P_COUNTRIES.find((c) => c.code === filters.country);
  if (!country || country.availability !== "live") return "country_not_live";
  const currency = P2P_CURRENCIES.find((c) => c.code === filters.currency);
  if (!currency || currency.availability !== "live") return "currency_not_live";
  return visibleCount === 0 ? "no_ads_match" : "none";
}

// ---------------------------------------------------------------------
// Merchant reputation — derived ONLY from the public trader
// projection. There is no star-rating table yet, so there are no
// stars: completion, dispute record and release speed are the
// rating. `rating` fields appear only if a future backend supplies
// them (see proposed contract in the Stream E report).
// ---------------------------------------------------------------------

export interface MerchantReputation {
  tradesCompleted: number;
  /** 0–100, or null when the trader has no decided trades yet. */
  completionRate: number | null;
  disputesWon: number;
  disputesLost: number;
  medianReleaseMinutes: number | null;
  /** Activity tier from completed trades — NOT a KYC tier. */
  activityTier: "New" | "Active" | "Established" | "Top merchant";
  firstTradeAt: string | null;
}

export function merchantReputation(
  profile: P2pTraderPublic | null | undefined,
): MerchantReputation | null {
  if (!profile) return null;
  const completed = profile.trades_completed ?? 0;
  const decided = completed + (profile.disputes_lost ?? 0);
  return {
    tradesCompleted: completed,
    completionRate: decided > 0 ? Math.round((completed / decided) * 1000) / 10 : null,
    disputesWon: profile.disputes_won ?? 0,
    disputesLost: profile.disputes_lost ?? 0,
    medianReleaseMinutes: profile.median_release_minutes,
    activityTier:
      completed >= 200
        ? "Top merchant"
        : completed >= 50
          ? "Established"
          : completed >= 5
            ? "Active"
            : "New",
    firstTradeAt: profile.first_trade_at,
  };
}

// ---------------------------------------------------------------------
// Stablecoin fee quote (POS / payment-link checkout). The RATE and
// BEARER always come from the server's capability payload — this
// function only does the arithmetic so the fee can be shown BEFORE
// the payer confirms. Integer micro-units in, integer micro out.
// ---------------------------------------------------------------------

export interface StablecoinFeeQuote {
  priceMicro: number;
  feeMicro: number;
  /** What the payer sends in total. */
  totalMicro: number;
  /** What the seller is credited. */
  sellerReceivesMicro: number;
  feeBps: number;
  feeBearer: "buyer" | "seller";
}

export function stablecoinFeeQuote(
  priceMicro: number,
  feeBps: number,
  feeBearer: "buyer" | "seller",
): StablecoinFeeQuote {
  const price = Math.max(0, Math.trunc(priceMicro));
  const bps = Math.max(0, Math.trunc(feeBps));
  // Ceil so a quoted fee never under-collects by a micro-unit.
  const feeMicro = Math.ceil((price * bps) / 10_000);
  return feeBearer === "buyer"
    ? {
        priceMicro: price,
        feeMicro,
        totalMicro: price + feeMicro,
        sellerReceivesMicro: price,
        feeBps: bps,
        feeBearer,
      }
    : {
        priceMicro: price,
        feeMicro,
        totalMicro: price,
        sellerReceivesMicro: price - feeMicro,
        feeBps: bps,
        feeBearer,
      };
}

/** Parse a decimal stablecoin amount to micro-units without floats. */
export function parseStablecoinToMicro(value: string): number | null {
  const m = value.trim().match(/^(\d+)(?:\.(\d{1,6}))?$/);
  if (!m) return null;
  const micro = Number(m[1]) * 1_000_000 + Number((m[2] ?? "").padEnd(6, "0"));
  return Number.isSafeInteger(micro) && micro > 0 ? micro : null;
}
