// Watchlist + price alerts, stored on this device (localStorage).
//
// Guests and signed-in users alike get the same device-local store
// today; account sync (watchlist + alerts following the user across
// devices, and alerts that fire while the app is closed) needs a
// database table + server-side checker — designed in
// docs/markets-price-alerts.md, deliberately not half-built here.
//
// Everything read back is validated against the known coin list and
// numeric sanity, so a corrupted or hand-edited store degrades to
// "empty" instead of breaking the page.

import { MARKET_COINS } from "@/lib/markets";

export const WATCHLIST_STORAGE_KEY = "bmaglass.markets.watchlist.v1";
export const ALERTS_STORAGE_KEY = "bmaglass.markets.priceAlerts.v1";

const KNOWN_SYMBOLS = new Set(MARKET_COINS.map((c) => c.symbol));

function readRaw(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null; // storage blocked (private mode etc.) — page still works
  }
}

function writeRaw(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Quota/blocked: the in-memory state still applies for the session.
  }
}

// --- Watchlist ---

export function parseWatchlist(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    return parsed.filter((s): s is string => {
      if (typeof s !== "string" || !KNOWN_SYMBOLS.has(s) || seen.has(s)) return false;
      seen.add(s);
      return true;
    });
  } catch {
    return [];
  }
}

export const loadWatchlist = (): string[] => parseWatchlist(readRaw(WATCHLIST_STORAGE_KEY));

export const saveWatchlist = (symbols: string[]): void =>
  writeRaw(WATCHLIST_STORAGE_KEY, JSON.stringify(symbols.filter((s) => KNOWN_SYMBOLS.has(s))));

// --- Price alerts ---

export type AlertDirection = "above" | "below";

export interface PriceAlert {
  id: string;
  symbol: string;
  direction: AlertDirection;
  targetPrice: number;
  createdAt: number;
  /** Set when the alert fires; a fired alert never fires again
   *  until the user re-arms it. */
  triggeredAt: number | null;
  /** The real price observed when it fired. */
  triggeredPrice: number | null;
}

export function parseAlerts(raw: string | null): PriceAlert[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const alerts: PriceAlert[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object") continue;
      const a = item as Record<string, unknown>;
      if (typeof a.id !== "string" || a.id.length === 0) continue;
      if (typeof a.symbol !== "string" || !KNOWN_SYMBOLS.has(a.symbol)) continue;
      if (a.direction !== "above" && a.direction !== "below") continue;
      const targetPrice = Number(a.targetPrice);
      if (!Number.isFinite(targetPrice) || targetPrice <= 0) continue;
      const createdAt = Number(a.createdAt);
      const triggeredAt = a.triggeredAt === null || a.triggeredAt === undefined ? null : Number(a.triggeredAt);
      const triggeredPrice =
        a.triggeredPrice === null || a.triggeredPrice === undefined ? null : Number(a.triggeredPrice);
      alerts.push({
        id: a.id,
        symbol: a.symbol,
        direction: a.direction,
        targetPrice,
        createdAt: Number.isFinite(createdAt) ? createdAt : 0,
        triggeredAt: triggeredAt !== null && Number.isFinite(triggeredAt) ? triggeredAt : null,
        triggeredPrice: triggeredPrice !== null && Number.isFinite(triggeredPrice) ? triggeredPrice : null,
      });
    }
    return alerts;
  } catch {
    return [];
  }
}

export const loadAlerts = (): PriceAlert[] => parseAlerts(readRaw(ALERTS_STORAGE_KEY));

export const saveAlerts = (alerts: PriceAlert[]): void =>
  writeRaw(ALERTS_STORAGE_KEY, JSON.stringify(alerts));

export function newAlertId(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) return crypto.randomUUID();
  return `alert-${Date.now()}-${Math.floor(Math.random() * 1e9)}`;
}

export interface AlertEvaluation {
  /** Alerts with any newly-fired ones marked triggered. */
  alerts: PriceAlert[];
  /** The alerts that fired in this check (with triggeredPrice set). */
  fired: PriceAlert[];
}

/** Pure check: an untriggered "above" alert fires when the observed
 *  price is at or above its target ("below": at or below). Coins
 *  with no current price are skipped — no price, no firing. */
export function evaluateAlerts(
  alerts: PriceAlert[],
  pricesBySymbol: ReadonlyMap<string, number>,
  now: number,
): AlertEvaluation {
  const fired: PriceAlert[] = [];
  const next = alerts.map((alert) => {
    if (alert.triggeredAt !== null) return alert;
    const price = pricesBySymbol.get(alert.symbol);
    if (price === undefined || !Number.isFinite(price) || price <= 0) return alert;
    const hit = alert.direction === "above" ? price >= alert.targetPrice : price <= alert.targetPrice;
    if (!hit) return alert;
    const firedAlert: PriceAlert = { ...alert, triggeredAt: now, triggeredPrice: price };
    fired.push(firedAlert);
    return firedAlert;
  });
  return { alerts: fired.length > 0 ? next : alerts, fired };
}
