import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { SkeletonCardRow } from "@/components/ui/skeletons";
import EmptyState from "@/components/ui/empty-state";
import { Bitcoin, RefreshCw, TrendingDown, TrendingUp } from "lucide-react";
import P2pShell from "@/components/p2p/P2pShell";
import AdCard from "@/components/p2p/AdCard";
import MarketplaceFilters from "@/components/p2p/MarketplaceFilters";
import { P2pAccountCard } from "@/components/p2p/P2pAccountCard";
import PageErrorState from "@/components/PageErrorState";
import { toUserFacingError } from "@/utils/userFacingError";
import { useRecoveringRetry } from "@/hooks/useRecoveringRetry";
import { useAuth } from "@/contexts/AuthContext";
import {
  useP2pAds,
  useP2pEnabled,
  useP2pLimits,
  useP2pPrice,
  useTraderPublicProfiles,
} from "@/hooks/useP2p";
import { formatZmw, priceAgeLabel, priceDirection } from "@/utils/p2pUi";
import {
  DEFAULT_FILTERS,
  assetMeta,
  emptyReason,
  filterAds,
  type MarketplaceFilters as Filters,
} from "@/utils/p2pMarketplace";

/**
 * /p2p — Binance-style marketplace (Stream E): buy/sell, asset
 * (BTC live; USDT not live; USDC planned), country, currency,
 * payment method, amount and sort filters over REAL ads only.
 * Non-live combinations render their honest empty state with the
 * reason — no fake ads or liquidity, ever. Order creation still
 * goes through the p2p edge function with escrow locking first.
 */
export default function P2PMarketplace() {
  const { user } = useAuth();
  const navigate = useNavigate();
  const [filters, setFilters] = useState<Filters>(DEFAULT_FILTERS);
  const adsQuery = useP2pAds();
  const retryWithRecovery = useRecoveringRetry();
  const priceQuery = useP2pPrice();
  const enabledQuery = useP2pEnabled();
  const limitsQuery = useP2pLimits();
  const paused = enabledQuery.data === false;
  const meta = assetMeta(filters.asset);

  const indexZmw = priceQuery.data ? Number(priceQuery.data.index_zmw) : null;
  const indexUsdRaw = priceQuery.data?.sources?.index_usd;
  const indexUsd = typeof indexUsdRaw === "number" && indexUsdRaw > 0 ? indexUsdRaw : null;
  // Ticking clock so "updated Xs ago" visibly counts and the feed
  // never looks frozen between snapshots (CEO report 2026-12-20).
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);
  const prevIndexRef = useRef<number | null>(null);
  const [direction, setDirection] = useState<"up" | "down" | "flat">("flat");
  useEffect(() => {
    if (indexZmw) {
      setDirection(priceDirection(prevIndexRef.current, indexZmw));
      prevIndexRef.current = indexZmw;
    }
  }, [indexZmw]);
  const snapshotStale =
    !!priceQuery.data &&
    (priceQuery.data.is_stale ||
      nowMs - new Date(priceQuery.data.created_at).getTime() > 5 * 60 * 1000);

  // Profiles for every advertiser first (sort by reputation needs
  // them), then filter/sort through the pure, unit-tested logic.
  const allOwnerIds = useMemo(
    () => (adsQuery.data ?? []).map((a) => a.owner_id),
    [adsQuery.data],
  );
  const profilesQuery = useTraderPublicProfiles(allOwnerIds);

  const visibleAds = useMemo(
    () =>
      filterAds(
        adsQuery.data ?? [],
        { ...filters, excludeOwnerId: user?.id ?? null },
        indexZmw,
        profilesQuery.data ?? {},
      ),
    [adsQuery.data, filters, user?.id, indexZmw, profilesQuery.data],
  );
  const reason = emptyReason(filters, visibleAds.length);

  return (
    <P2pShell
      title="P2P Marketplace"
      subtitle="Trade directly with other people. Escrow locks the crypto before you pay and releases it when the seller confirms payment arrived — but you trade with other users, not BMaGlass Pay: off-platform payments can be faked or reversed, so never release before verifying money in your own account, and never trade off-platform."
    >
      {/* Price header (BTC — the only live P2P asset) */}
      <Card className="mb-6">
        <CardContent className="flex flex-wrap items-center justify-between gap-3 p-4">
          <div className="flex items-center gap-3">
            <span className="flex h-10 w-10 items-center justify-center rounded-full bg-[#f7931a]/15 text-[#f7931a]">
              <Bitcoin className="h-5 w-5" />
            </span>
            <div>
              <div className="text-sm text-muted-foreground">Bitcoin market price</div>
              <div className="text-xl font-semibold tabular-nums flex items-center gap-2">
                {indexZmw ? `${formatZmw(indexZmw)} / BTC` : "Unavailable"}
                {direction === "up" && <TrendingUp className="h-5 w-5 text-success" aria-label="Price rising" />}
                {direction === "down" && <TrendingDown className="h-5 w-5 text-destructive" aria-label="Price falling" />}
              </div>
              {indexUsd && (
                <div className="text-xs text-muted-foreground tabular-nums">
                  ≈ ${indexUsd.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} / BTC · median of Coinbase, Kraken, Binance
                </div>
              )}
            </div>
          </div>
          <div className="text-right text-xs text-muted-foreground">
            {priceQuery.data ? (
              <>
                <span className="inline-flex items-center gap-1.5">
                  <span className={`h-2 w-2 rounded-full ${snapshotStale ? "bg-warning" : "bg-success animate-pulse"}`} />
                  {snapshotStale ? "Delayed" : "Live"} · updated {priceAgeLabel(priceQuery.data.created_at, nowMs)}
                </span>
                <div>New price every minute</div>
                {snapshotStale && (
                  <div className="font-medium text-warning">
                    Price feed is delayed — new orders pause until it recovers.
                  </div>
                )}
              </>
            ) : (
              "Price feed unavailable — new orders are paused."
            )}
          </div>
        </CardContent>
      </Card>

      <P2pAccountCard />

      <MarketplaceFilters
        filters={filters}
        onChange={setFilters}
        resultCount={visibleAds.length}
      />

      <div className="mb-4 flex justify-end">
        <Button
          variant="outline"
          size="sm"
          onClick={() => {
            void adsQuery.refetch();
            void priceQuery.refetch();
          }}
          className="gap-2"
        >
          <RefreshCw className="h-4 w-4" /> Refresh
        </Button>
      </div>

      {reason === "asset_not_live" ? (
        <EmptyState
          icon={<Bitcoin className="h-8 w-8" />}
          title={`${meta.label} P2P is ${meta.availability === "planned" ? "planned" : "not live yet"}`}
          description={meta.unavailableReason}
          action={{
            label: "Trade Bitcoin instead",
            onClick: () => setFilters({ ...filters, asset: "BTC" }),
          }}
        />
      ) : adsQuery.isLoading ? (
        <div
          className="divide-y divide-border overflow-hidden rounded-2xl border border-border bg-card"
          role="status"
          aria-label="Loading marketplace"
        >
          <SkeletonCardRow className="rounded-none border-0" />
          <SkeletonCardRow className="rounded-none border-0" />
          <SkeletonCardRow className="rounded-none border-0" />
        </div>
      ) : adsQuery.isError ? (
        <PageErrorState
          message={toUserFacingError(
            adsQuery.error,
            "We couldn't load the marketplace. Please try again.",
          )}
          onRetry={() => void retryWithRecovery(() => adsQuery.refetch())}
        />
      ) : visibleAds.length === 0 ? (
        <EmptyState
          icon={<Bitcoin className="h-8 w-8" />}
          title={
            filters.intent === "buy"
              ? "No one is selling right now"
              : "No one is buying right now"
          }
          description={
            paused
              ? "P2P trading is paused — ads will appear again when it reopens."
              : filters.amount
                ? `No live ad covers ${formatZmw(filters.amount)} with these filters. Try a different amount or payment method, or post your own ad.`
                : "Try a different payment method, or post your own ad and let traders come to you."
          }
          action={
            paused
              ? undefined
              : { label: "Post an Ad", onClick: () => navigate("/p2p/ads/new") }
          }
        />
      ) : (
        <div className="divide-y divide-border overflow-hidden rounded-2xl border border-border bg-card">
          {visibleAds.map((ad) => (
            <AdCard
              key={ad.id}
              ad={ad}
              indexZmw={indexZmw}
              advertiser={profilesQuery.data?.[ad.owner_id]}
              tradingPaused={paused}
              canTrade={limitsQuery.data?.can_trade ?? false}
            />
          ))}
        </div>
      )}
    </P2pShell>
  );
}
