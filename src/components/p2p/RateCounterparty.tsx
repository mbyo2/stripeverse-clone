import { useRef, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { Star } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Textarea } from "@/components/ui/textarea";
import { useToast } from "@/hooks/use-toast";
import {
  newIdempotencyKey,
  p2pAction,
  type P2pOrder,
} from "@/services/p2pService";

/**
 * Post-trade star rating. PROPOSED backend contract (not live):
 * the order payload gains `ratings_enabled: boolean` and
 * `my_rating: { stars, comment } | null`, and the p2p edge
 * function gains { action: "global_rate_order", order_id, stars,
 * comment?, idempotency_key } — one rating per party per
 * completed order, immutable. Until the server advertises
 * ratings_enabled, this renders NOTHING (hide-unfinished): no
 * dead stars in production, no fake rating anywhere.
 */
export default function RateCounterparty({ order }: { order: P2pOrder }) {
  const { toast } = useToast();
  const [stars, setStars] = useState(order.my_rating?.stars ?? 0);
  const [comment, setComment] = useState(order.my_rating?.comment ?? "");
  const idemRef = useRef(newIdempotencyKey());

  const submit = useMutation({
    mutationFn: () =>
      p2pAction(
        "global_rate_order",
        {
          order_id: order.id,
          stars,
          comment: comment.trim() || undefined,
          idempotency_key: idemRef.current,
        },
        "We couldn't save your rating. Please try again.",
      ),
    onSuccess: () =>
      toast({ title: "Rating saved", description: "Thank you — it helps other traders." }),
    onError: (e: unknown) => {
      idemRef.current = newIdempotencyKey();
      toast({
        title: "Rating not saved",
        description: e instanceof Error ? e.message : "Please try again.",
        variant: "destructive",
      });
    },
  });

  if (order.status !== "completed" || order.ratings_enabled !== true) return null;
  const alreadyRated = !!order.my_rating;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Rate your counterparty</CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="flex gap-1" role="radiogroup" aria-label="Stars">
          {[1, 2, 3, 4, 5].map((n) => (
            <button
              key={n}
              type="button"
              role="radio"
              aria-checked={stars === n}
              aria-label={`${n} star${n === 1 ? "" : "s"}`}
              disabled={alreadyRated}
              onClick={() => setStars(n)}
              className="rounded p-1 disabled:opacity-60"
            >
              <Star
                className={`h-6 w-6 ${n <= stars ? "fill-gold text-gold" : "text-muted-foreground"}`}
              />
            </button>
          ))}
        </div>
        <Textarea
          value={comment}
          onChange={(e) => setComment(e.target.value)}
          placeholder="Optional: how was communication, speed, honesty? (public)"
          maxLength={500}
          disabled={alreadyRated}
        />
        {alreadyRated ? (
          <p className="text-sm text-muted-foreground">
            You rated this trade {order.my_rating?.stars}/5. Ratings are final.
          </p>
        ) : (
          <Button
            onClick={() => submit.mutate()}
            disabled={stars === 0 || submit.isPending}
          >
            Submit rating
          </Button>
        )}
      </CardContent>
    </Card>
  );
}
