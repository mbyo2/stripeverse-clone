import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { fetchBtcUsdSpot, quoteBtcUsdt } from "@/lib/web3/usdt";
import { ArrowLeftRight, Info, Loader2, RefreshCw } from "lucide-react";

type Direction = "BTC_TO_USDT" | "USDT_TO_BTC";

/**
 * Honest BTC <-> USDT/USD convert QUOTE.
 *
 * This is an estimate from the live BTC/USD spot price — BMaGlass Pay does
 * not execute this conversion and there is no house settlement behind the
 * number. No button here implies otherwise: the real paths are the P2P
 * marketplace (BTC, peer-to-peer) and the user's own wallets.
 */
export const ConvertQuoteCard = () => {
  const [direction, setDirection] = useState<Direction>("BTC_TO_USDT");
  const [amount, setAmount] = useState("");
  const [spot, setSpot] = useState<{ price: number; fetchedAt: Date } | null>(null);
  const [loading, setLoading] = useState(false);
  const [priceFailed, setPriceFailed] = useState(false);

  const refresh = useCallback(async () => {
    setLoading(true);
    const result = await fetchBtcUsdSpot();
    setLoading(false);
    if (result) {
      setSpot(result);
      setPriceFailed(false);
    } else {
      setPriceFailed(true);
    }
  }, []);

  useEffect(() => {
    refresh();
    // Dynamic quote: refresh every 15s while visible so the spot
    // never sits static on screen (CEO report 2026-12-20).
    const id = window.setInterval(() => {
      if (document.visibilityState === "visible") void refresh();
    }, 15_000);
    return () => window.clearInterval(id);
  }, [refresh]);

  const quote = spot ? quoteBtcUsdt(amount, direction, spot.price) : null;
  const fromLabel = direction === "BTC_TO_USDT" ? "BTC" : "USDT (≈ USD)";
  const toLabel = direction === "BTC_TO_USDT" ? "USDT (≈ USD)" : "BTC";

  return (
    <Card>
      <CardHeader>
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <CardTitle>Convert quote — BTC ↔ USDT / USD</CardTitle>
            <CardDescription>
              A live-price estimate only. BMaGlass Pay does not execute this conversion; the
              figure is before any venue's fees, spread, or network costs.
            </CardDescription>
          </div>
          <Button type="button" size="sm" variant="outline" onClick={refresh} disabled={loading}>
            {loading ? (
              <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" />
            ) : (
              <RefreshCw className="mr-1 h-3.5 w-3.5" />
            )}
            Refresh price
          </Button>
        </div>
      </CardHeader>
      <CardContent className="space-y-4">
        <p className="text-sm text-muted-foreground">
          {spot ? (
            <>
              Live BTC/USD spot:{" "}
              <span className="font-mono text-foreground tabular-nums">
                ${spot.price.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
              </span>{" "}
              (Coinbase, fetched {spot.fetchedAt.toLocaleTimeString()})
              {priceFailed && " — latest refresh failed, showing the last fetched price."}
            </>
          ) : priceFailed ? (
            "Live BTC/USD price unavailable right now — no quote is shown rather than a guessed one."
          ) : (
            "Fetching live BTC/USD price…"
          )}
        </p>

        <div className="flex items-end gap-2">
          <div className="min-w-0 flex-1 space-y-2">
            <Label htmlFor="convert-amount">You have ({fromLabel})</Label>
            <Input
              id="convert-amount"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              placeholder={direction === "BTC_TO_USDT" ? "0.01" : "100"}
              inputMode="decimal"
              autoComplete="off"
            />
          </div>
          <Button
            type="button"
            variant="outline"
            aria-label="Swap direction"
            onClick={() => setDirection((d) => (d === "BTC_TO_USDT" ? "USDT_TO_BTC" : "BTC_TO_USDT"))}
          >
            <ArrowLeftRight className="h-4 w-4" />
          </Button>
          <div className="min-w-0 flex-1 space-y-2">
            <Label>Estimated value ({toLabel})</Label>
            <div className="flex h-10 items-center truncate rounded-md border bg-muted/50 px-3 font-mono tabular-nums">
              {quote && "toAmount" in quote
                ? direction === "BTC_TO_USDT"
                  ? `≈ ${quote.toAmount.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })} USDT`
                  : `≈ ${quote.toAmount.toFixed(8)} BTC`
                : "—"}
            </div>
          </div>
        </div>

        {quote && "error" in quote && amount.trim() && (
          <p className="text-sm text-destructive">{quote.error}</p>
        )}

        <div className="flex items-start gap-2 rounded-md border p-3 text-xs text-muted-foreground">
          <Info className="mt-0.5 h-4 w-4 shrink-0" />
          <span>
            Quote only — nothing is bought, sold, or settled here, and USDT's market price can
            differ slightly from 1 USD. To actually trade, use the{" "}
            <Link to="/p2p" className="underline">
              P2P marketplace
            </Link>{" "}
            (peer-to-peer BTC) or your{" "}
            <Link to="/bitcoin-wallet/self-custody" className="underline">
              self-custody Bitcoin wallet
            </Link>
            ; your USDT stays in your connected external wallet above.
          </span>
        </div>
      </CardContent>
    </Card>
  );
};
