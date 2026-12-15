// Client-side mirror of the exchange-rate resolution that
// public.execute_currency_conversion (migration
// 20261021_internal_money_fixes.sql) performs server-side, so the
// Convert UI offers exactly the conversions the RPC will accept —
// no more, no fewer.
//
// The RPC's rules:
//   - Consider only rows inside their validity window:
//     valid_from <= now AND (valid_until IS NULL OR valid_until >= now).
//     A NULL valid_until is an open-ended rate and IS live — the old
//     UI query filtered with `valid_until >= now`, which silently
//     discarded every open-ended row, so pairs the RPC would happily
//     convert were refused in the UI as "no live rate".
//   - Among a pair's live rows, the LATEST valid_from wins.
//   - Direct pair first; if none, the inverse of the reverse pair
//     (1 / rate). Same-currency pairs are 1.
//
// The server remains the authority: it re-reads the rate itself and
// refuses if it has moved more than 2% from the rate resolved here.

export interface ExchangeRateRow {
  from_currency: string;
  to_currency: string;
  rate: number | string;
  valid_from: string;
  valid_until: string | null;
}

/** True when the row is inside its validity window at `now`. */
export function isRateLive(row: ExchangeRateRow, now: Date): boolean {
  const from = new Date(row.valid_from).getTime();
  if (Number.isNaN(from) || from > now.getTime()) return false;
  if (row.valid_until == null) return true;
  const until = new Date(row.valid_until).getTime();
  return !Number.isNaN(until) && until >= now.getTime();
}

/**
 * The rate for converting `from` → `to`, or null when no live rate
 * exists (the RPC would refuse the conversion too).
 */
export function resolveExchangeRate(
  rows: ExchangeRateRow[] | null | undefined,
  from: string,
  to: string,
  now: Date = new Date(),
): number | null {
  if (from === to) return 1;
  if (!rows?.length) return null;

  const live = rows
    .filter((r) => isRateLive(r, now))
    .sort((a, b) => new Date(b.valid_from).getTime() - new Date(a.valid_from).getTime());

  const direct = live.find((r) => r.from_currency === from && r.to_currency === to);
  if (direct) {
    const rate = Number(direct.rate);
    return Number.isFinite(rate) && rate !== 0 ? rate : null;
  }

  const inverse = live.find((r) => r.from_currency === to && r.to_currency === from);
  if (inverse) {
    const rate = Number(inverse.rate);
    if (Number.isFinite(rate) && rate !== 0) return 1 / rate;
  }

  return null;
}

// ── Display conversion (CEO, 2026-12-15: "pages showing 0.5 ZMW
// others 0.5 USD, changing currency FX not working") ────────────────
//
// The display-currency selector must CONVERT a balance for display,
// never relabel it: K0.50 shown in USD is ≈ $0.02 at ~21.84 ZMW/USD,
// not $0.50. Display conversion is read-only — the stored amount
// stays in its own (base) currency and only the rendered figure
// changes. Unlike execute_currency_conversion (which must refuse
// without a live rate, because it moves money), display may fall
// back to the most recent known rate, but ONLY when that fallback
// is honestly marked stale to the viewer. With no rate at all the
// caller must render the native amount in its own currency.

export interface DisplayRate {
  /** Multiply an amount in `from` by this to get the amount in `to`. */
  rate: number;
  /** True when the rate is outside its validity window (FX feed down
   *  or refresh overdue) — the UI must say so next to the figure. */
  stale: boolean;
  /** valid_from of the row the rate came from (ISO), for "as of". */
  asOf: string | null;
}

function rateFromRow(row: ExchangeRateRow, invert: boolean): number | null {
  const rate = Number(row.rate);
  if (!Number.isFinite(rate) || rate === 0) return null;
  return invert ? 1 / rate : rate;
}

/**
 * The rate for DISPLAYING `from` amounts in `to`: the live rate when
 * one exists (same resolution as resolveExchangeRate), otherwise the
 * most recent expired rate marked stale, otherwise null. Same-
 * currency is exactly 1 and never stale.
 */
export function resolveDisplayRate(
  rows: ExchangeRateRow[] | null | undefined,
  from: string,
  to: string,
  now: Date = new Date(),
): DisplayRate | null {
  const fromCode = (from || '').toUpperCase();
  const toCode = (to || '').toUpperCase();
  if (!fromCode || !toCode) return null;
  if (fromCode === toCode) return { rate: 1, stale: false, asOf: null };
  if (!rows?.length) return null;

  const sorted = [...rows].sort(
    (a, b) => new Date(b.valid_from).getTime() - new Date(a.valid_from).getTime(),
  );
  const pick = (pool: ExchangeRateRow[]): DisplayRate | null => {
    const direct = pool.find(
      (r) => r.from_currency === fromCode && r.to_currency === toCode,
    );
    if (direct) {
      const rate = rateFromRow(direct, false);
      if (rate !== null) return { rate, stale: false, asOf: direct.valid_from };
    }
    const inverse = pool.find(
      (r) => r.from_currency === toCode && r.to_currency === fromCode,
    );
    if (inverse) {
      const rate = rateFromRow(inverse, true);
      if (rate !== null) return { rate, stale: false, asOf: inverse.valid_from };
    }
    return null;
  };

  const live = pick(sorted.filter((r) => isRateLive(r, now)));
  if (live) return live;

  // No live rate: the newest row for the pair in either direction,
  // explicitly stale. Future-dated rows are not "known" rates yet.
  const known = pick(
    sorted.filter((r) => new Date(r.valid_from).getTime() <= now.getTime()),
  );
  return known ? { ...known, stale: true } : null;
}

/**
 * Convert a stored (base-currency) amount for display. Returns null
 * when no rate is known — the caller renders the native amount
 * instead of relabelling the number with another currency's symbol.
 */
export function convertForDisplay(
  amount: number,
  rows: ExchangeRateRow[] | null | undefined,
  from: string,
  to: string,
  now: Date = new Date(),
): { amount: number; rate: DisplayRate } | null {
  if (!Number.isFinite(amount)) return null;
  const rate = resolveDisplayRate(rows, from, to, now);
  if (!rate) return null;
  return { amount: amount * rate.rate, rate };
}
