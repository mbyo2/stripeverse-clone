import { Badge } from "@/components/ui/badge";
import { merchantReputation } from "@/utils/p2pMarketplace";
import type { P2pTraderPublic } from "@/services/p2pService";

/**
 * Merchant reputation from the public trader projection ONLY.
 * There is no star-rating backend yet, so this never renders
 * stars: completed trades, completion rate, dispute record and
 * median release time are the rating, and the activity tier is
 * labelled as activity (not KYC, not endorsement).
 */
export function MerchantReputationSummary({
  profile,
  compact = false,
}: {
  profile?: P2pTraderPublic | null;
  compact?: boolean;
}) {
  const rep = merchantReputation(profile);
  if (!rep) {
    return (
      <span className="text-xs text-muted-foreground">
        No completed trades on record yet
      </span>
    );
  }
  if (compact) {
    return (
      <span className="text-xs text-muted-foreground">
        {rep.tradesCompleted} completed
        {rep.completionRate !== null && ` · ${rep.completionRate}% completion`}
        {rep.medianReleaseMinutes
          ? ` · releases in ~${Math.round(rep.medianReleaseMinutes)} min`
          : ""}
      </span>
    );
  }
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant="secondary">{rep.activityTier}</Badge>
        <span className="text-xs text-muted-foreground">
          Activity tier from completed trades — not a verification badge.
        </span>
      </div>
      <dl className="grid grid-cols-2 gap-3 text-sm sm:grid-cols-4">
        <div>
          <dt className="text-xs text-muted-foreground">Completed trades</dt>
          <dd className="font-semibold tabular-nums">{rep.tradesCompleted}</dd>
        </div>
        <div>
          <dt className="text-xs text-muted-foreground">Completion rate</dt>
          <dd className="font-semibold tabular-nums">
            {rep.completionRate !== null ? `${rep.completionRate}%` : "—"}
          </dd>
        </div>
        <div>
          <dt className="text-xs text-muted-foreground">Median release</dt>
          <dd className="font-semibold tabular-nums">
            {rep.medianReleaseMinutes
              ? `~${Math.round(rep.medianReleaseMinutes)} min`
              : "—"}
          </dd>
        </div>
        <div>
          <dt className="text-xs text-muted-foreground">Disputes won / lost</dt>
          <dd className="font-semibold tabular-nums">
            {rep.disputesWon} / {rep.disputesLost}
          </dd>
        </div>
      </dl>
      {rep.firstTradeAt && (
        <p className="text-xs text-muted-foreground">
          Trading since{" "}
          {new Date(rep.firstTradeAt).toLocaleDateString(undefined, {
            month: "long",
            year: "numeric",
          })}
          .
        </p>
      )}
    </div>
  );
}

export default MerchantReputationSummary;
