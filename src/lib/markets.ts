// Markets data layer — real prices only, free public API, no key.
//
// Source: Coinbase Exchange public market data
// (https://api.exchange.coinbase.com), the same exchange family the
// app already trusts for its BTC/USD spot price
// (api.coinbase.com/v2/prices/BTC-USD/spot in SelfCustodyWallet and
// supabase/functions/_shared/price-index.ts). The Exchange API adds
// what spot alone cannot: 24h stats (open/high/low/last/volume) and
// OHLC candles per product, unauthenticated, with CORS
// `access-control-allow-origin: *` (verified live 2026-12-15).
// CSP: https://api.exchange.coinbase.com is named in connect-src in
// vercel.json — keep the two in sync.
//
// Nothing here invents a price: every figure is parsed from the API
// response and validated; anything missing or malformed parses to
// null and the UI shows an honest unavailable state.

export const COINBASE_EXCHANGE_BASE = "https://api.exchange.coinbase.com";

export interface MarketCoin {
  symbol: string;
  name: string;
  /** Coinbase Exchange product id, e.g. "BTC-USD". */
  productId: string;
}

// Display list only. BMaGlass Pay's wallet is Bitcoin; the other
// coins are market information, not products BMaGlass Pay trades,
// holds or settles (stablecoins in particular stay out of the
// product — USDT here is a price row, nothing more).
export const MARKET_COINS: MarketCoin[] = [
  { symbol: "BTC", name: "Bitcoin", productId: "BTC-USD" },
  { symbol: "ETH", name: "Ethereum", productId: "ETH-USD" },
  { symbol: "USDT", name: "Tether", productId: "USDT-USD" },
  { symbol: "SOL", name: "Solana", productId: "SOL-USD" },
  { symbol: "XRP", name: "XRP", productId: "XRP-USD" },
  { symbol: "ADA", name: "Cardano", productId: "ADA-USD" },
  { symbol: "DOGE", name: "Dogecoin", productId: "DOGE-USD" },
  { symbol: "LTC", name: "Litecoin", productId: "LTC-USD" },
  { symbol: "LINK", name: "Chainlink", productId: "LINK-USD" },
  { symbol: "AVAX", name: "Avalanche", productId: "AVAX-USD" },
];

export const coinBySymbol = (symbol: string): MarketCoin | undefined =>
  MARKET_COINS.find((c) => c.symbol === symbol);

export interface MarketStats {
  symbol: string;
  /** Last traded price, USD. */
  price: number;
  /** Price 24 hours ago (the stats window's open), USD. */
  open24h: number;
  high24h: number;
  low24h: number;
  /** 24h volume in units of the coin. */
  volume24h: number;
  /** (price - open24h) / open24h * 100. */
  change24hPct: number;
  /** When this snapshot was fetched (ms epoch). */
  fetchedAt: number;
}

const positiveFinite = (value: unknown): number | null => {
  const n = typeof value === "string" ? Number.parseFloat(value) : Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
};

/** Parse a Coinbase Exchange /products/{id}/stats payload. Null when
 *  any required figure is missing or not a positive number — the UI
 *  must show "unavailable", never a made-up price. */
export function parseStats(symbol: string, json: unknown, fetchedAt: number): MarketStats | null {
  if (!json || typeof json !== "object") return null;
  const raw = json as Record<string, unknown>;
  const price = positiveFinite(raw.last);
  const open24h = positiveFinite(raw.open);
  const high24h = positiveFinite(raw.high);
  const low24h = positiveFinite(raw.low);
  const volume24h = positiveFinite(raw.volume);
  if (price === null || open24h === null || high24h === null || low24h === null || volume24h === null) {
    return null;
  }
  return {
    symbol,
    price,
    open24h,
    high24h,
    low24h,
    volume24h,
    change24hPct: ((price - open24h) / open24h) * 100,
    fetchedAt,
  };
}

export interface Candle {
  /** Bucket start, seconds since epoch. */
  time: number;
  low: number;
  high: number;
  open: number;
  close: number;
  volume: number;
}

/** Parse Coinbase Exchange candles: arrays of
 *  [time, low, high, open, close, volume], newest first. Returns
 *  oldest-first, de-duplicated, with malformed rows dropped. */
export function parseCandles(json: unknown): Candle[] {
  if (!Array.isArray(json)) return [];
  const byTime = new Map<number, Candle>();
  for (const row of json) {
    if (!Array.isArray(row) || row.length < 6) continue;
    const [time, low, high, open, close, volume] = row.map(Number);
    if (![time, low, high, open, close].every((n) => Number.isFinite(n) && n > 0)) continue;
    if (!Number.isFinite(volume) || volume < 0) continue;
    if (high < low) continue;
    byTime.set(time, { time, low, high, open, close, volume });
  }
  return [...byTime.values()].sort((a, b) => a.time - b.time);
}

export type ChartTimeframe = "1H" | "1D" | "1W" | "1M";

export const TIMEFRAMES: Record<ChartTimeframe, { granularitySec: number; windowSec: number; label: string }> = {
  // Coinbase granularities: 60, 300, 900, 3600, 21600, 86400.
  // Windows keep every request well under the 300-candle cap.
  "1H": { granularitySec: 60, windowSec: 60 * 60, label: "1 hour" },
  "1D": { granularitySec: 900, windowSec: 24 * 60 * 60, label: "1 day" },
  "1W": { granularitySec: 3600, windowSec: 7 * 24 * 60 * 60, label: "1 week" },
  "1M": { granularitySec: 21600, windowSec: 30 * 24 * 60 * 60, label: "1 month" },
};

export const TIMEFRAME_KEYS = Object.keys(TIMEFRAMES) as ChartTimeframe[];

const REQUEST_TIMEOUT_MS = 10_000;

async function fetchJson(url: string, signal?: AbortSignal): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  const onOuterAbort = () => controller.abort();
  signal?.addEventListener("abort", onOuterAbort, { once: true });
  try {
    const res = await fetch(url, { signal: controller.signal, headers: { Accept: "application/json" } });
    if (!res.ok) throw new Error(`Coinbase Exchange responded ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onOuterAbort);
  }
}

export async function fetchStats(coin: MarketCoin, signal?: AbortSignal): Promise<MarketStats> {
  const json = await fetchJson(`${COINBASE_EXCHANGE_BASE}/products/${coin.productId}/stats`, signal);
  const stats = parseStats(coin.symbol, json, Date.now());
  if (!stats) throw new Error(`No usable ${coin.symbol} price in the Coinbase response`);
  return stats;
}

export async function fetchCandles(
  coin: MarketCoin,
  timeframe: ChartTimeframe,
  signal?: AbortSignal,
  nowMs: number = Date.now(),
): Promise<Candle[]> {
  const { granularitySec, windowSec } = TIMEFRAMES[timeframe];
  const endSec = Math.floor(nowMs / 1000);
  const startSec = endSec - windowSec;
  const url =
    `${COINBASE_EXCHANGE_BASE}/products/${coin.productId}/candles` +
    `?granularity=${granularitySec}&start=${new Date(startSec * 1000).toISOString()}&end=${new Date(endSec * 1000).toISOString()}`;
  const candles = parseCandles(await fetchJson(url, signal));
  if (candles.length === 0) throw new Error(`No ${coin.symbol} candle data returned`);
  return candles;
}

/** 24h hourly closes for the list sparkline. */
export async function fetchSparklineCloses(coin: MarketCoin, signal?: AbortSignal): Promise<number[]> {
  const candles = await fetchCandles(coin, "1D", signal).catch(() => [] as Candle[]);
  // 1D candles are 15-minute buckets; thin to roughly hourly points.
  const closes = candles.map((c) => c.close);
  if (closes.length <= 28) return closes;
  const step = Math.ceil(closes.length / 24);
  const thinned = closes.filter((_, i) => i % step === 0);
  if (thinned[thinned.length - 1] !== closes[closes.length - 1]) thinned.push(closes[closes.length - 1]);
  return thinned;
}

/** Run async work with a small concurrency cap — Coinbase's public
 *  limit is per-IP, and a 10-coin burst on every refresh is rude
 *  and risks 429s for the user. */
export async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<PromiseSettledResult<R>[]> {
  const results: PromiseSettledResult<R>[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (next < items.length) {
      const index = next++;
      try {
        results[index] = { status: "fulfilled", value: await fn(items[index]) };
      } catch (reason) {
        results[index] = { status: "rejected", reason };
      }
    }
  });
  await Promise.all(workers);
  return results;
}

export interface MarketsSnapshot {
  /** Stats by symbol; a missing symbol means that coin failed. */
  stats: Map<string, MarketStats>;
  failedSymbols: string[];
  fetchedAt: number;
}

export async function fetchAllStats(signal?: AbortSignal): Promise<MarketsSnapshot> {
  const settled = await mapWithConcurrency(MARKET_COINS, 4, (coin) => fetchStats(coin, signal));
  const stats = new Map<string, MarketStats>();
  const failedSymbols: string[] = [];
  settled.forEach((result, i) => {
    if (result.status === "fulfilled") stats.set(result.value.symbol, result.value);
    else failedSymbols.push(MARKET_COINS[i].symbol);
  });
  if (stats.size === 0) throw new Error("Could not reach the price source");
  return { stats, failedSymbols, fetchedAt: Date.now() };
}

export async function fetchAllSparklines(signal?: AbortSignal): Promise<Map<string, number[]>> {
  const settled = await mapWithConcurrency(MARKET_COINS, 4, (coin) => fetchSparklineCloses(coin, signal));
  const out = new Map<string, number[]>();
  settled.forEach((result, i) => {
    if (result.status === "fulfilled" && result.value.length > 1) out.set(MARKET_COINS[i].symbol, result.value);
  });
  return out;
}

// --- Formatting (display only; never feeds back into money paths) ---

export function formatPrice(price: number): string {
  if (!Number.isFinite(price)) return "—";
  const decimals = price >= 100 ? 2 : price >= 1 ? 3 : price >= 0.1 ? 4 : 5;
  return `$${price.toLocaleString("en-US", { minimumFractionDigits: decimals, maximumFractionDigits: decimals })}`;
}

export function formatChangePct(pct: number): string {
  if (!Number.isFinite(pct)) return "—";
  const sign = pct > 0 ? "+" : "";
  return `${sign}${pct.toFixed(2)}%`;
}

/** Approximate 24h traded value (last price × coin volume). Labelled
 *  approximate in the UI — it is derived, not a quoted figure. */
export function formatApproxUsdVolume(stats: MarketStats): string {
  const usd = stats.price * stats.volume24h;
  if (!Number.isFinite(usd) || usd <= 0) return "—";
  if (usd >= 1e9) return `$${(usd / 1e9).toFixed(2)}B`;
  if (usd >= 1e6) return `$${(usd / 1e6).toFixed(1)}M`;
  if (usd >= 1e3) return `$${(usd / 1e3).toFixed(1)}K`;
  return `$${usd.toFixed(0)}`;
}
