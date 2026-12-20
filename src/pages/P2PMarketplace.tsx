import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { SkeletonCardRow } from "@/components/ui/skeletons";
import EmptyState from "@/components/ui/empty-state";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Bitcoin, RefreshCw, TrendingDown, TrendingUp } from "lucide-react";
import P2pShell from "@/components/p2p/P2pShell";
import AdCard from "@/components/p2p/AdCard";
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
import { adEffectivePriceZmw, formatZmw, paymentMethodTypeLabel, priceAgeLabel, priceDirection } from "@/utils/p2pUi";
import type { P2pAd } from "@/services/p2pService";

/**
 * /p2p — the marketplace (§4.4). Buy/Sell toggle (from the taker's
 * point of view), payment-method filter, live BTC price header from
 * the freshest index snapshot, advertiser reputation from the
 * public trader projection. Ads are read through RLS (active ads
 * are public); all order creation goes through the edge function.
 */
export default function P2PMarketplace() {
  const { user } = useAuth();
  const navigate = useNavigate();
  const [intent, setIntent] = useState<"buy" | "sell">("buy");
  const [methodFilter, setMethodFilter] = useState<string>("all");
  const adsQuery = useP2pAds();
  const retryWithRecovery = useRecoveringRetry();
  const priceQuery = useP2pPrice();
  const enabledQuery = useP2pEnabled();
  const limitsQuery = useP2pLimits();
  const paused = enabledQuery.data === false;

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

  const visibleAds = useMemo(() => {
    const all = (adsQuery.data ?? []).filter((a) => a.owner_id !== user?.id);
    const side: P2pAd["side"] = intent === "buy" ? "sell_crypto" : "buy_crypto";
    const filtered = all.filter(
      (a) =>
        a.side === side &&
        (methodFilter === "all" || a.payment_method_types.includes(methodFilter)),
    );
    // Best price first for the taker: cheapest sell ads when buying,
    // highest buy ads when selling.
    return filtered.sort((a, b) => {
      const pa = adEffectivePriceZmw(a, indexZmw) ?? Number.POSITIVE_INFINITY;
      const pb = adEffectivePriceZmw(b, indexZmw) ?? Number.POSITIVE_INFINITY;
      return intent === "buy" ? pa - pb : pb - pa;
    });
  }, [adsQuery.data, intent, methodFilter, user?.id, indexZmw]);

  const ownerIds = useMemo(
    () => visibleAds.map((a) => a.owner_id),
    [visibleAds],
  );
  const profilesQuery = useTraderPublicProfiles(ownerIds);

  return (
    <P2pShell
      title="P2P Marketplace"
      subtitle="Trade Bitcoin directly with other people. Escrow locks the BTC before you pay and releases it when the seller confirms payment arrived — but you trade with other users, not BMaGlass Pay: off-platform payments can be faked or reversed, so never release before verifying money in your own account, and never trade off-platform."
    >
      {/* Price header */}
      <Card className="mb-6">
        <CardContent className="p-4 flex flex-wrap items-center justify-between gap-3">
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
          <div className="text-xs text-muted-foreground text-right">
            {priceQuery.data ? (
              <>
                <span className="inline-flex items-center gap-1.5">
                  <span className={`h-2 w-2 rounded-full ${snapshotStale ? "bg-warning" : "bg-success animate-pulse"}`} />
                  {snapshotStale ? "Delayed" : "Live"} · updated {priceAgeLabel(priceQuery.data.created_at, nowMs)}
                </span>
                <div>New price every minute</div>
                {snapshotStale && (
                  <div className="text-warning font-medium">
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

      {/* Filters */}
      <div className="flex flex-wrap items-center gap-3 mb-6">
        <div className="flex bg-secondary rounded-full p-1 gap-1">
          <Button
            variant={intent === "buy" ? "default" : "ghost"}
            size="sm"
            className="rounded-full px-4"
            onClick={() => setIntent("buy")}
          >
            I want to buy
          </Button>
          <Button
            variant={intent === "sell" ? "default" : "ghost"}
            size="sm"
            className="rounded-full px-4"
            onClick={() => setIntent("sell")}
          >
            I want to sell
          </Button>
        </div>
        <Select value={methodFilter} onValueChange={setMethodFilter}>
          <SelectTrigger className="w-52 h-9">
            <SelectValue placeholder="Payment method" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All payment methods</SelectItem>
            <SelectItem value="mobile_money">{paymentMethodTypeLabel("mobile_money")}</SelectItem>
            <SelectItem value="bank">{paymentMethodTypeLabel("bank")}</SelectItem>
          </SelectContent>
        </Select>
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

      {/* Ads */}
      {adsQuery.isLoading ? (
        <div className="rounded-2xl border border-border bg-card divide-y divide-border overflow-hidden" role="status" aria-label="Loading marketplace">
          <SkeletonCardRow className="rounded-none border-0" />
          <SkeletonCardRow className="rounded-none border-0" />
          <SkeletonCardRow className="rounded-none border-0" />
        </div>
      ) : adsQuery.isError ? (
        <PageErrorState
          message={toUserFacingError(
            adsQuery.error,
            "We couldn't load the marketplace. Please try again."
          )}
          onRetry={() => void retryWithRecovery(() => adsQuery.refetch())}
        />
      ) : visibleAds.length === 0 ? (
        <EmptyState
          icon={<Bitcoin className="h-8 w-8" />}
          title={intent === "buy" ? "No one is selling right now" : "No one is buying right now"}
          description={
            paused
              ? "P2P trading is paused — ads will appear again when it reopens."
              : "Try a different payment method, or post your own ad and let traders come to you."
          }
          action={paused ? undefined : { label: "Post an Ad", onClick: () => navigate("/p2p/ads/new") }}
        />
      ) : (
        <div className="rounded-2xl border border-border bg-card divide-y divide-border overflow-hidden">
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
