// Markets — live crypto prices, charts, watchlist and price alerts.
//
// Real prices only: Coinbase Exchange public market data (free, no
// key), the same exchange family behind the app's BTC/USD spot. If
// the source cannot be reached the page says so; it never fills the
// gap with invented numbers. BMaGlass Pay's wallet is Bitcoin — the
// other coins here are market information, not assets BMaGlass Pay
// trades or holds.
//
// Watchlist and alerts live in this device's localStorage (guests
// included). Alerts are checked while this page is open; the
// server-side design for closed-app alerts and account sync is in
// docs/markets-price-alerts.md.

import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router";
import { ArrowDownRight, ArrowUpRight, Bitcoin, RefreshCw, Search, Star } from "lucide-react";
import Header from "@/components/Header";
import Footer from "@/components/Footer";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import PriceChart, { type ChartMode } from "@/components/markets/PriceChart";
import Sparkline from "@/components/markets/Sparkline";
import AlertsPanel from "@/components/markets/AlertsPanel";
import { ScopeBadge } from "@/components/ScopeBadge";
import { useToast } from "@/hooks/use-toast";
import {
  MARKET_COINS,
  TIMEFRAMES,
  TIMEFRAME_KEYS,
  coinBySymbol,
  fetchAllSparklines,
  fetchAllStats,
  fetchCandles,
  formatApproxUsdVolume,
  formatChangePct,
  formatPrice,
  type ChartTimeframe,
  type MarketStats,
} from "@/lib/markets";
import {
  evaluateAlerts,
  loadAlerts,
  loadWatchlist,
  newAlertId,
  saveAlerts,
  saveWatchlist,
  type AlertDirection,
  type PriceAlert,
} from "@/lib/marketsStorage";

const STATS_REFETCH_MS = 10_000;
const SPARKLINE_REFETCH_MS = 5 * 60_000;
const CANDLE_REFETCH_MS = 60_000;

type SortKey = "default" | "price" | "change" | "volume";

const changeClass = (pct: number) => (pct >= 0 ? "text-success" : "text-destructive");

const Markets = () => {
  const { toast } = useToast();
  const [selectedSymbol, setSelectedSymbol] = useState("BTC");
  const [timeframe, setTimeframe] = useState<ChartTimeframe>("1D");
  const [chartMode, setChartMode] = useState<ChartMode>("candles");
  const [watchlistOnly, setWatchlistOnly] = useState(false);
  const [search, setSearch] = useState("");
  const [sortKey, setSortKey] = useState<SortKey>("default");
  const [watchlist, setWatchlist] = useState<string[]>(loadWatchlist);
  const [alerts, setAlerts] = useState<PriceAlert[]>(loadAlerts);

  const selectedCoin = coinBySymbol(selectedSymbol) ?? MARKET_COINS[0];

  const statsQuery = useQuery({
    queryKey: ["markets", "stats"],
    queryFn: ({ signal }) => fetchAllStats(signal),
    staleTime: 0,
    refetchInterval: STATS_REFETCH_MS,
  });

  const sparklineQuery = useQuery({
    queryKey: ["markets", "sparklines"],
    queryFn: ({ signal }) => fetchAllSparklines(signal),
    staleTime: SPARKLINE_REFETCH_MS,
    refetchInterval: SPARKLINE_REFETCH_MS,
  });

  const candlesQuery = useQuery({
    queryKey: ["markets", "candles", selectedCoin.symbol, timeframe],
    queryFn: ({ signal }) => fetchCandles(selectedCoin, timeframe, signal),
    staleTime: 0,
    refetchInterval: CANDLE_REFETCH_MS,
  });

  const statsBySymbol = statsQuery.data?.stats;
  const selectedStats = statsBySymbol?.get(selectedCoin.symbol);

  const pricesBySymbol = useMemo(() => {
    const map = new Map<string, number>();
    statsBySymbol?.forEach((stats, symbol) => map.set(symbol, stats.price));
    return map;
  }, [statsBySymbol]);

  // --- Watchlist (device-local) ---
  const toggleWatchlist = (symbol: string) => {
    setWatchlist((prev) => {
      const next = prev.includes(symbol) ? prev.filter((s) => s !== symbol) : [...prev, symbol];
      saveWatchlist(next);
      return next;
    });
  };

  // --- Alerts (device-local, checked while this page is open) ---
  const alertsRef = useRef(alerts);
  alertsRef.current = alerts;

  useEffect(() => {
    if (!statsQuery.data) return;
    const { alerts: next, fired } = evaluateAlerts(alertsRef.current, pricesBySymbol, Date.now());
    if (fired.length === 0) return;
    saveAlerts(next);
    setAlerts(next);
    for (const alert of fired) {
      const title = `${alert.symbol} price alert`;
      const body = `${alert.symbol} is ${formatPrice(alert.triggeredPrice ?? 0)} — ${
        alert.direction === "above" ? "at or above" : "at or below"
      } your ${formatPrice(alert.targetPrice)} target.`;
      toast({ title, description: body });
      if ("Notification" in window && Notification.permission === "granted") {
        try {
          new Notification(title, { body });
        } catch {
          // Notification construction can throw on some mobile
          // browsers; the in-page toast above already fired.
        }
      }
    }
    // pricesBySymbol changes with every stats refresh — that refresh
    // is the alert check.
  }, [statsQuery.data, pricesBySymbol, toast]);

  const addAlert = (symbol: string, direction: AlertDirection, targetPrice: number) => {
    const alert: PriceAlert = {
      id: newAlertId(),
      symbol,
      direction,
      targetPrice,
      createdAt: Date.now(),
      triggeredAt: null,
      triggeredPrice: null,
    };
    setAlerts((prev) => {
      const next = [alert, ...prev];
      saveAlerts(next);
      return next;
    });
    toast({
      title: "Alert set",
      description: `${symbol} ${direction === "above" ? "at or above" : "at or below"} ${formatPrice(targetPrice)}. It is checked while this Markets page is open.`,
    });
  };

  const deleteAlert = (id: string) =>
    setAlerts((prev) => {
      const next = prev.filter((a) => a.id !== id);
      saveAlerts(next);
      return next;
    });

  const rearmAlert = (id: string) =>
    setAlerts((prev) => {
      const next = prev.map((a) => (a.id === id ? { ...a, triggeredAt: null, triggeredPrice: null } : a));
      saveAlerts(next);
      return next;
    });

  // --- Table rows ---
  const visibleCoins = useMemo(() => {
    const term = search.trim().toLowerCase();
    const filtered = MARKET_COINS.filter((coin) => {
      if (watchlistOnly && !watchlist.includes(coin.symbol)) return false;
      if (term && !`${coin.symbol} ${coin.name}`.toLowerCase().includes(term)) return false;
      return true;
    });
    if (sortKey === "default") return filtered;
    const value = (symbol: string): number => {
      const stats: MarketStats | undefined = statsBySymbol?.get(symbol);
      if (!stats) return Number.NEGATIVE_INFINITY;
      if (sortKey === "price") return stats.price;
      if (sortKey === "change") return stats.change24hPct;
      return stats.price * stats.volume24h;
    };
    return [...filtered].sort((a, b) => value(b.symbol) - value(a.symbol));
  }, [search, watchlistOnly, watchlist, sortKey, statsBySymbol]);

  const lastUpdated = statsQuery.data?.fetchedAt;
  const statsFailed = statsQuery.isError && !statsQuery.data;
  const statsStale = statsQuery.isError && !!statsQuery.data;
  const partialFailures = statsQuery.data?.failedSymbols ?? [];

  const periodChange = useMemo(() => {
    const candles = candlesQuery.data;
    if (!candles || candles.length === 0) return null;
    const open = candles[0].open;
    const close = candles[candles.length - 1].close;
    return open > 0 ? ((close - open) / open) * 100 : null;
  }, [candlesQuery.data]);

  return (
    <div className="flex min-h-screen flex-col bg-background">
      <Header />
      <main className="flex-1">
        {/* Navy hero strip — the classic PayPal shell colour. */}
        <section className="bg-navy text-white">
          <div className="mx-auto max-w-7xl px-4 py-8 sm:px-6 sm:py-10">
            <h1 className="flex flex-wrap items-center gap-3 text-3xl font-extrabold tracking-tight sm:text-4xl">Markets <ScopeBadge feature="markets" className="ring-1 ring-white/50" /></h1>
            <p className="mt-2 max-w-2xl text-sm text-white/85 sm:text-base">
              Live crypto prices and charts, free for everyone. Prices come from Coinbase Exchange public market
              data and refresh every 30 seconds. BMaGlass Pay&apos;s wallet is Bitcoin — the other coins are market
              information only.
            </p>
            <div className="mt-4 flex flex-wrap items-center gap-3 text-xs text-white/75">
              <span aria-live="polite">
                {lastUpdated
                  ? `Last updated ${new Date(lastUpdated).toLocaleTimeString()}`
                  : statsQuery.isLoading
                    ? "Loading live prices…"
                    : "Prices unavailable"}
              </span>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="border-white/40 bg-transparent text-white hover:bg-white/10 hover:text-white"
                onClick={() => {
                  void statsQuery.refetch();
                  void candlesQuery.refetch();
                }}
                disabled={statsQuery.isFetching}
              >
                <RefreshCw className={`mr-2 h-3.5 w-3.5 ${statsQuery.isFetching ? "animate-spin" : ""}`} aria-hidden="true" />
                Refresh
              </Button>
            </div>
          </div>
        </section>

        <div className="mx-auto max-w-7xl px-4 py-6 sm:px-6">
          {statsFailed && (
            <div role="alert" className="mb-6 rounded-lg border border-destructive/50 bg-card p-4 sm:p-5">
              <h2 className="font-bold text-card-foreground">Live prices could not be loaded</h2>
              <p className="mt-1 text-sm text-muted-foreground">
                The price source (Coinbase Exchange) could not be reached, so no prices are shown rather than
                guessed ones. Check your connection and try again.
              </p>
              <Button type="button" className="mt-3" onClick={() => void statsQuery.refetch()}>
                Try again
              </Button>
            </div>
          )}
          {statsStale && lastUpdated && (
            <p role="status" className="mb-6 rounded-lg border border-border bg-card px-4 py-3 text-sm text-muted-foreground">
              The latest refresh failed, so the prices below are from {new Date(lastUpdated).toLocaleTimeString()}{" "}
              and may no longer be current.
            </p>
          )}
          {partialFailures.length > 0 && (
            <p role="status" className="mb-6 rounded-lg border border-border bg-card px-4 py-3 text-sm text-muted-foreground">
              No live price right now for {partialFailures.join(", ")} — those rows show as unavailable until the
              next refresh.
            </p>
          )}

          <div className="grid gap-6 lg:grid-cols-3">
            {/* Chart card */}
            <section
              aria-labelledby="chart-heading"
              className="rounded-lg border border-border bg-card p-4 sm:p-5 lg:col-span-2"
            >
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <h2 id="chart-heading" className="text-lg font-bold text-card-foreground">
                    {selectedCoin.name}{" "}
                    <span className="text-sm font-semibold text-muted-foreground">{selectedCoin.symbol} / USD</span>
                  </h2>
                  {selectedStats ? (
                    <p className="mt-1 flex flex-wrap items-baseline gap-2">
                      <span className="text-2xl font-extrabold tabular-nums text-card-foreground">
                        {formatPrice(selectedStats.price)}
                      </span>
                      <span className={`flex items-center text-sm font-semibold tabular-nums ${changeClass(selectedStats.change24hPct)}`}>
                        {selectedStats.change24hPct >= 0 ? (
                          <ArrowUpRight className="h-4 w-4" aria-hidden="true" />
                        ) : (
                          <ArrowDownRight className="h-4 w-4" aria-hidden="true" />
                        )}
                        {formatChangePct(selectedStats.change24hPct)} (24h)
                      </span>
                    </p>
                  ) : (
                    <p className="mt-1 text-sm text-muted-foreground">
                      {statsQuery.isLoading ? "Loading price…" : "Live price unavailable"}
                    </p>
                  )}
                </div>
                <div className="flex flex-wrap gap-2">
                  <div className="flex rounded-md border border-border" role="group" aria-label="Chart timeframe">
                    {TIMEFRAME_KEYS.map((key) => (
                      <button
                        key={key}
                        type="button"
                        aria-pressed={timeframe === key}
                        onClick={() => setTimeframe(key)}
                        className={`px-3 py-1.5 text-sm font-semibold first:rounded-l-md last:rounded-r-md ${
                          timeframe === key
                            ? "bg-primary text-primary-foreground"
                            : "text-muted-foreground hover:bg-muted hover:text-foreground"
                        }`}
                      >
                        {key}
                      </button>
                    ))}
                  </div>
                  <div className="flex rounded-md border border-border" role="group" aria-label="Chart type">
                    {(["candles", "line"] as ChartMode[]).map((mode) => (
                      <button
                        key={mode}
                        type="button"
                        aria-pressed={chartMode === mode}
                        onClick={() => setChartMode(mode)}
                        className={`px-3 py-1.5 text-sm font-semibold capitalize first:rounded-l-md last:rounded-r-md ${
                          chartMode === mode
                            ? "bg-primary text-primary-foreground"
                            : "text-muted-foreground hover:bg-muted hover:text-foreground"
                        }`}
                      >
                        {mode}
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              <div className="mt-4 min-h-[320px]">
                {candlesQuery.isLoading && (
                  <div className="flex h-[320px] items-center justify-center text-sm text-muted-foreground" role="status">
                    Loading {selectedCoin.symbol} chart…
                  </div>
                )}
                {candlesQuery.isError && !candlesQuery.data && (
                  <div className="flex h-[320px] flex-col items-center justify-center gap-3 text-center" role="alert">
                    <p className="max-w-sm text-sm text-muted-foreground">
                      The {selectedCoin.symbol} chart could not be loaded from the price source. No chart is shown
                      rather than an invented one.
                    </p>
                    <Button type="button" variant="outline" onClick={() => void candlesQuery.refetch()}>
                      Try again
                    </Button>
                  </div>
                )}
                {candlesQuery.data && (
                  <PriceChart
                    candles={candlesQuery.data}
                    mode={chartMode}
                    timeframe={timeframe}
                    symbol={selectedCoin.symbol}
                  />
                )}
              </div>

              <dl className="mt-4 grid grid-cols-2 gap-3 border-t border-border pt-4 text-sm sm:grid-cols-4">
                <div>
                  <dt className="text-xs font-semibold text-muted-foreground">
                    Change ({TIMEFRAMES[timeframe].label})
                  </dt>
                  <dd className={`mt-0.5 font-semibold tabular-nums ${periodChange !== null ? changeClass(periodChange) : "text-card-foreground"}`}>
                    {periodChange !== null ? formatChangePct(periodChange) : "—"}
                  </dd>
                </div>
                <div>
                  <dt className="text-xs font-semibold text-muted-foreground">24h high</dt>
                  <dd className="mt-0.5 font-semibold tabular-nums text-card-foreground">
                    {selectedStats ? formatPrice(selectedStats.high24h) : "—"}
                  </dd>
                </div>
                <div>
                  <dt className="text-xs font-semibold text-muted-foreground">24h low</dt>
                  <dd className="mt-0.5 font-semibold tabular-nums text-card-foreground">
                    {selectedStats ? formatPrice(selectedStats.low24h) : "—"}
                  </dd>
                </div>
                <div>
                  <dt className="text-xs font-semibold text-muted-foreground">24h volume (approx.)</dt>
                  <dd className="mt-0.5 font-semibold tabular-nums text-card-foreground">
                    {selectedStats ? formatApproxUsdVolume(selectedStats) : "—"}
                  </dd>
                </div>
              </dl>

              {selectedCoin.symbol === "BTC" && (
                <p className="mt-4">
                  <Button asChild>
                    <Link to="/bitcoin-wallet">
                      <Bitcoin className="mr-2 h-4 w-4" aria-hidden="true" />
                      Open your Bitcoin wallet
                    </Link>
                  </Button>
                </p>
              )}
            </section>

            <AlertsPanel
              alerts={alerts}
              pricesBySymbol={pricesBySymbol}
              defaultSymbol={selectedCoin.symbol}
              onAdd={addAlert}
              onDelete={deleteAlert}
              onRearm={rearmAlert}
            />
          </div>

          {/* Markets table */}
          <section aria-labelledby="markets-table-heading" className="mt-6 rounded-lg border border-border bg-card">
            <div className="flex flex-wrap items-center justify-between gap-3 p-4 sm:p-5">
              <h2 id="markets-table-heading" className="text-lg font-bold text-card-foreground">
                All markets
              </h2>
              <div className="flex flex-wrap items-center gap-2">
                <div className="relative">
                  <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
                  <Input
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    placeholder="Search coins"
                    aria-label="Search coins"
                    className="w-44 pl-8"
                  />
                </div>
                <select
                  value={sortKey}
                  onChange={(e) => setSortKey(e.target.value as SortKey)}
                  aria-label="Sort markets"
                  className="h-10 rounded-md border border-input bg-background px-2 text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <option value="default">Sort: default</option>
                  <option value="price">Sort: price</option>
                  <option value="change">Sort: 24h change</option>
                  <option value="volume">Sort: 24h volume</option>
                </select>
                <Button
                  type="button"
                  variant={watchlistOnly ? "default" : "outline"}
                  aria-pressed={watchlistOnly}
                  onClick={() => setWatchlistOnly((v) => !v)}
                >
                  <Star className={`mr-2 h-4 w-4 ${watchlistOnly ? "fill-current" : ""}`} aria-hidden="true" />
                  Watchlist{watchlist.length > 0 ? ` (${watchlist.length})` : ""}
                </Button>
              </div>
            </div>

            {watchlistOnly && watchlist.length === 0 ? (
              <p className="px-4 pb-6 text-sm text-muted-foreground sm:px-5">
                Your watchlist is empty. Tap the star on any coin to keep it here — it is saved on this device, no
                account needed.
              </p>
            ) : visibleCoins.length === 0 ? (
              <p className="px-4 pb-6 text-sm text-muted-foreground sm:px-5">
                No coins match “{search}”. Try a different search.
              </p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full min-w-[640px] text-sm">
                  <thead>
                    <tr className="border-y border-border text-left text-xs uppercase tracking-wide text-muted-foreground">
                      <th scope="col" className="px-4 py-2.5 font-semibold sm:px-5">
                        <span className="sr-only">Watchlist</span>
                      </th>
                      <th scope="col" className="px-2 py-2.5 font-semibold">Coin</th>
                      <th scope="col" className="px-2 py-2.5 text-right font-semibold">Price (USD)</th>
                      <th scope="col" className="px-2 py-2.5 text-right font-semibold">24h change</th>
                      <th scope="col" className="hidden px-2 py-2.5 text-right font-semibold md:table-cell">
                        24h volume (approx.)
                      </th>
                      <th scope="col" className="px-4 py-2.5 text-right font-semibold sm:px-5">Last 24 hours</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {visibleCoins.map((coin) => {
                      const stats = statsBySymbol?.get(coin.symbol);
                      const sparkline = sparklineQuery.data?.get(coin.symbol) ?? [];
                      const starred = watchlist.includes(coin.symbol);
                      const isSelected = coin.symbol === selectedCoin.symbol;
                      return (
                        <tr
                          key={coin.symbol}
                          className={`cursor-pointer hover:bg-muted/60 ${isSelected ? "bg-muted/40" : ""}`}
                          onClick={() => setSelectedSymbol(coin.symbol)}
                        >
                          <td className="px-4 py-3 sm:px-5">
                            <button
                              type="button"
                              aria-pressed={starred}
                              aria-label={starred ? `Remove ${coin.symbol} from watchlist` : `Add ${coin.symbol} to watchlist`}
                              className="rounded-md p-1 text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                              onClick={(e) => {
                                e.stopPropagation();
                                toggleWatchlist(coin.symbol);
                              }}
                            >
                              <Star
                                className={`h-4 w-4 ${starred ? "fill-[var(--gold)] text-[var(--gold)]" : ""}`}
                                aria-hidden="true"
                              />
                            </button>
                          </td>
                          <td className="px-2 py-3">
                            <button
                              type="button"
                              aria-label={`View ${coin.symbol} chart`}
                              aria-pressed={isSelected}
                              className="rounded-md text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                              onClick={(e) => { e.stopPropagation(); setSelectedSymbol(coin.symbol); }}
                            >
                              <span className="font-bold text-card-foreground">{coin.symbol}</span>{" "}
                              <span className="text-muted-foreground">{coin.name}</span>
                            </button>
                          </td>
                          <td className="px-2 py-3 text-right font-semibold tabular-nums text-card-foreground">
                            {stats ? formatPrice(stats.price) : statsQuery.isLoading ? "…" : "Unavailable"}
                          </td>
                          <td
                            className={`px-2 py-3 text-right font-semibold tabular-nums ${
                              stats ? changeClass(stats.change24hPct) : "text-muted-foreground"
                            }`}
                          >
                            {stats ? formatChangePct(stats.change24hPct) : "—"}
                          </td>
                          <td className="hidden px-2 py-3 text-right tabular-nums text-muted-foreground md:table-cell">
                            {stats ? formatApproxUsdVolume(stats) : "—"}
                          </td>
                          <td className="px-4 py-3 sm:px-5">
                            <div className="flex justify-end">
                              {sparkline.length > 1 ? (
                                <Sparkline
                                  points={sparkline}
                                  positive={(stats?.change24hPct ?? 0) >= 0}
                                  label={`${coin.symbol} price over the last 24 hours`}
                                />
                              ) : (
                                <span className="text-xs text-muted-foreground">
                                  {sparklineQuery.isLoading ? "Loading…" : "No chart data"}
                                </span>
                              )}
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}

            <p className="border-t border-border px-4 py-3 text-xs text-muted-foreground sm:px-5">
              Source: Coinbase Exchange public market data ({MARKET_COINS.map((c) => c.productId).join(", ")}).
              24h change is measured against the price 24 hours ago; volume is an approximation from the last price.
              Prices are for information only and are not an offer to buy or sell any coin. Your watchlist and
              alerts are stored on this device only.
            </p>
          </section>
        </div>
      </main>
      <Footer />
    </div>
  );
};

export default Markets;
