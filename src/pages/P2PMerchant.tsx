import { useMemo } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { SkeletonCardRow } from "@/components/ui/skeletons";
import EmptyState from "@/components/ui/empty-state";
import { Store } from "lucide-react";
import P2pShell from "@/components/p2p/P2pShell";
import AdCard from "@/components/p2p/AdCard";
import { MerchantReputationSummary } from "@/components/p2p/MerchantReputation";
import PageErrorState from "@/components/PageErrorState";
import { useAuth } from "@/contexts/AuthContext";
import {
  useP2pAds,
  useP2pEnabled,
  useP2pLimits,
  useP2pPrice,
  useTraderPublicProfiles,
} from "@/hooks/useP2p";
import { traderDisplayName } from "@/utils/p2pUi";
import { toUserFacingError } from "@/utils/userFacingError";

/**
 * /p2p/merchant/:userId — public merchant profile (Binance-style):
 * reputation from the public trader projection (completed trades,
 * completion, dispute record, release speed, activity tier) plus
 * the merchant's live ads. Everything shown is a real server row;
 * a merchant with no record reads as exactly that. Star ratings
 * are not shown because no rating backend exists yet — inventing
 * stars would be fake reputation.
 */
export default function P2PMerchant() {
  const { userId = "" } = useParams();
  const { user } = useAuth();
  const navigate = useNavigate();
  const adsQuery = useP2pAds();
  const priceQuery = useP2pPrice();
  const enabledQuery = useP2pEnabled();
  const limitsQuery = useP2pLimits();
  const profilesQuery = useTraderPublicProfiles(userId ? [userId] : []);
  const profile = profilesQuery.data?.[userId];
  const indexZmw = priceQuery.data ? Number(priceQuery.data.index_zmw) : null;

  const merchantAds = useMemo(
    () =>
      (adsQuery.data ?? []).filter(
        (a) => a.owner_id === userId && a.status === "active",
      ),
    [adsQuery.data, userId],
  );

  return (
    <P2pShell
      title="Merchant profile"
      subtitle="Reputation below comes from completed escrow trades on BMaGlass Pay. It is a trading record, not an endorsement — always verify payment in your own account before releasing."
    >
      <Card className="mb-6">
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Store className="h-5 w-5" />
            {traderDisplayName(profile?.nickname, userId)}
            {user?.id === userId && (
              <span className="text-sm font-normal text-muted-foreground">
                (this is you — manage it on{" "}
                <Link to="/p2p/profile" className="underline">
                  your P2P profile
                </Link>
                )
              </span>
            )}
          </CardTitle>
        </CardHeader>
        <CardContent>
          {profilesQuery.isLoading ? (
            <SkeletonCardRow className="border-0" />
          ) : (
            <MerchantReputationSummary profile={profile} />
          )}
          <p className="mt-4 text-xs text-muted-foreground">
            Star ratings are not collected yet, so none are shown. When ratings
            open, they will come only from completed trades.
          </p>
        </CardContent>
      </Card>

      <h2 className="mb-3 text-lg font-semibold">Live ads</h2>
      {adsQuery.isLoading ? (
        <div className="overflow-hidden rounded-2xl border border-border bg-card">
          <SkeletonCardRow className="rounded-none border-0" />
        </div>
      ) : adsQuery.isError ? (
        <PageErrorState
          message={toUserFacingError(
            adsQuery.error,
            "We couldn't load this merchant's ads. Please try again.",
          )}
          onRetry={() => void adsQuery.refetch()}
        />
      ) : merchantAds.length === 0 ? (
        <EmptyState
          icon={<Store className="h-8 w-8" />}
          title="No live ads from this merchant"
          description="They have nothing on the marketplace right now. Browse the marketplace for other traders, or post your own ad."
          action={{ label: "Open marketplace", onClick: () => navigate("/p2p") }}
        />
      ) : (
        <div className="divide-y divide-border overflow-hidden rounded-2xl border border-border bg-card">
          {merchantAds.map((ad) => (
            <AdCard
              key={ad.id}
              ad={ad}
              indexZmw={indexZmw}
              advertiser={profile}
              tradingPaused={enabledQuery.data === false}
              canTrade={limitsQuery.data?.can_trade ?? false}
            />
          ))}
        </div>
      )}
    </P2pShell>
  );
}
