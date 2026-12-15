import React, { createContext, useContext, useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { supabase } from '@/integrations/supabase/client';
import {
  convertForDisplay,
  resolveDisplayRate,
  type DisplayRate,
  type ExchangeRateRow,
} from '@/utils/exchangeRates';

export type SupportedCurrency = 'ZMW' | 'USD' | 'EUR' | 'GBP';

interface CurrencyConfig {
  code: SupportedCurrency;
  name: string;
  symbol: string;
  locale: string;
}

export const SUPPORTED_CURRENCIES: CurrencyConfig[] = [
  { code: 'ZMW', name: 'Zambian Kwacha', symbol: 'K', locale: 'en-ZM' },
  { code: 'USD', name: 'US Dollar', symbol: '$', locale: 'en-US' },
  { code: 'EUR', name: 'Euro', symbol: '€', locale: 'de-DE' },
  { code: 'GBP', name: 'British Pound', symbol: '£', locale: 'en-GB' },
];

export type RatesStatus = 'loading' | 'live' | 'stale' | 'unavailable';

interface CurrencyContextType {
  currency: SupportedCurrency;
  currencyConfig: CurrencyConfig;
  setCurrency: (currency: SupportedCurrency) => void;
  formatAmount: (amount: number, overrideCurrency?: SupportedCurrency) => string;
  formatInCurrency: (amount: number, currencyCode: string) => string;
  /**
   * Convert a stored amount from its OWN (base) currency into the
   * selected display currency at the current FX rate. Returns null
   * when no rate is known — never the unconverted number.
   */
  convertAmount: (amount: number, fromCurrency: string) => number | null;
  /**
   * Render a stored amount in the selected display currency,
   * CONVERTED at the current rate (K0.50 → ≈ $0.02, never $0.50).
   * With no known rate it renders the native amount in its own
   * currency instead of relabelling it.
   */
  formatConverted: (amount: number, fromCurrency: string) => string;
  /** The display rate from a base currency, incl. staleness, or null. */
  displayRate: (fromCurrency: string) => DisplayRate | null;
  /** live = inside validity window; stale = last known rate, FX feed
   *  overdue/down (UI must say so); unavailable = no rate known. */
  ratesStatus: RatesStatus;
  /** valid_from of the newest rate row held (ISO), for "as of". */
  ratesAsOf: string | null;
  supportedCurrencies: CurrencyConfig[];
}

const CurrencyContext = createContext<CurrencyContextType | undefined>(undefined);

const STORAGE_KEY = 'preferred_currency';
const RATES_CACHE_KEY = 'display_exchange_rates_v1';
const DEFAULT_CURRENCY: SupportedCurrency = 'ZMW';
// Wallet base currencies a display conversion may start from (the
// fetch-exchange-rates job writes every pair among these ten).
const RATE_BASE_CURRENCIES = [
  'USD', 'EUR', 'GBP', 'ZMW', 'NGN', 'KES', 'ZAR', 'GHS', 'TZS', 'UGX',
];
const RATES_REFRESH_MS = 5 * 60 * 1000;

function loadCachedRates(): ExchangeRateRow[] {
  try {
    const raw = localStorage.getItem(RATES_CACHE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as { rows?: ExchangeRateRow[] };
    return Array.isArray(parsed.rows) ? parsed.rows : [];
  } catch {
    return [];
  }
}

// Region → currency fallback, seeded from the supported list's own
// locales and extended to the euro area and Crown dependencies (used
// only when Intl.Locale cannot report a currency list itself).
const REGION_TO_CURRENCY: Record<string, SupportedCurrency> = {
  ...Object.fromEntries(
    SUPPORTED_CURRENCIES.map((c) => {
      const region = c.locale.split('-').pop()?.toUpperCase() ?? '';
      return [region, c.code];
    }),
  ),
  ...Object.fromEntries(
    [
      'AT', 'BE', 'CY', 'EE', 'FI', 'FR', 'GR', 'HR', 'IE', 'IT', 'LT',
      'LU', 'LV', 'MT', 'NL', 'PT', 'SI', 'SK', 'AD', 'MC', 'SM', 'VA',
      'ME',
    ].map((region) => [region, 'EUR' as SupportedCurrency]),
  ),
  GG: 'GBP',
  JE: 'GBP',
  IM: 'GBP',
};

/**
 * First-visit display currency for a visitor with NO saved preference,
 * derived from their browser locale: a Zambian locale → ZMW; a locale
 * whose currency is one of the other supported currencies → that
 * currency; anything else (including no/unparsable locale) → USD.
 * BMaGlass Pay is global — ZMW is home, not a worldwide default.
 */
export function detectDefaultCurrency(
  locale?: string | null,
): SupportedCurrency {
  if (!locale) return 'USD';
  try {
    const parsed = new Intl.Locale(locale);
    if (parsed.region === 'ZM') return 'ZMW';
    const withCurrencies = parsed as Intl.Locale & {
      getCurrencies?: () => string[];
    };
    const fromIntl =
      typeof withCurrencies.getCurrencies === 'function'
        ? withCurrencies.getCurrencies()[0]
        : undefined;
    const candidate =
      fromIntl ?? (parsed.region ? REGION_TO_CURRENCY[parsed.region] : undefined);
    if (
      candidate &&
      candidate !== 'ZMW' &&
      SUPPORTED_CURRENCIES.some((c) => c.code === candidate)
    ) {
      return candidate as SupportedCurrency;
    }
    return 'USD';
  } catch {
    return 'USD';
  }
}

/**
 * Selector-level FX status. "Live" only when EVERY ordered pair among
 * the supported display currencies resolves to a live rate — the old
 * any-row-live check called the feed live when one pair (say GBP→EUR)
 * was fresh while the ZMW→USD rate a balance actually converted at
 * had expired (swarm A QA). Any stale/missing pair with rows held is
 * honestly "stale"; no rows at all is loading/unavailable.
 */
export function computeRatesStatus(
  rows: ExchangeRateRow[],
  fetched: boolean,
  now: Date = new Date(),
): RatesStatus {
  if (rows.length === 0) return fetched ? 'unavailable' : 'loading';
  for (const from of SUPPORTED_CURRENCIES) {
    for (const to of SUPPORTED_CURRENCIES) {
      if (from.code === to.code) continue;
      const rate = resolveDisplayRate(rows, from.code, to.code, now);
      if (!rate || rate.stale) return 'stale';
    }
  }
  return 'live';
}

export const CurrencyProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [currency, setCurrencyState] = useState<SupportedCurrency>(() => {
    if (typeof window !== 'undefined') {
      // A saved preference ALWAYS wins over the locale default.
      const stored = localStorage.getItem(STORAGE_KEY);
      if (stored && SUPPORTED_CURRENCIES.some(c => c.code === stored)) {
        return stored as SupportedCurrency;
      }
      return detectDefaultCurrency(navigator.language);
    }
    return detectDefaultCurrency(undefined);
  });

  const currencyConfig = SUPPORTED_CURRENCIES.find(c => c.code === currency) || SUPPORTED_CURRENCIES[0];

  const setCurrency = useCallback((newCurrency: SupportedCurrency) => {
    setCurrencyState(newCurrency);
    localStorage.setItem(STORAGE_KEY, newCurrency);
  }, []);

  // ── Display FX rates: ONE source for every page ──────────────────
  // Read-only SELECT on exchange_rates (the table the
  // fetch-exchange-rates job refreshes every 10 minutes; rows are
  // valid for 1 hour). Switching currency never writes anything —
  // it only re-renders stored base amounts converted at these rates.
  // Last-known rows persist in localStorage so a reload (or an FX
  // outage) still converts, honestly marked stale, instead of
  // relabelling or blanking. Before login the anon SELECT grant is
  // what lets public pages convert too (migration
  // 20261280_exchange_rates_anon_read.sql); if the read is refused
  // the cached/native fallback below still applies.
  const [rateRows, setRateRows] = useState<ExchangeRateRow[]>(() =>
    typeof window !== 'undefined' ? loadCachedRates() : [],
  );
  const [ratesFetched, setRatesFetched] = useState(false);
  const fetchingRef = useRef(false);

  const fetchRates = useCallback(async () => {
    if (fetchingRef.current) return;
    fetchingRef.current = true;
    try {
      const { data, error } = await supabase
        .from('exchange_rates')
        .select('from_currency, to_currency, rate, valid_from, valid_until')
        .in('from_currency', RATE_BASE_CURRENCIES)
        .in('to_currency', SUPPORTED_CURRENCIES.map((c) => c.code))
        .order('valid_from', { ascending: false })
        .limit(400);
      if (!error && data && data.length > 0) {
        const rows = data as ExchangeRateRow[];
        setRateRows(rows);
        try {
          localStorage.setItem(
            RATES_CACHE_KEY,
            JSON.stringify({ rows, fetchedAt: new Date().toISOString() }),
          );
        } catch {
          // Cache is best-effort; in-memory rows still convert.
        }
      }
    } catch {
      // Network down: keep last-known rows (marked stale by age).
    } finally {
      fetchingRef.current = false;
      setRatesFetched(true);
    }
  }, []);

  useEffect(() => {
    void fetchRates();
    const timer = window.setInterval(() => void fetchRates(), RATES_REFRESH_MS);
    const onFocus = () => void fetchRates();
    window.addEventListener('focus', onFocus);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', onFocus);
    };
  }, [fetchRates]);

  const ratesAsOf = useMemo(() => {
    if (rateRows.length === 0) return null;
    return rateRows.reduce(
      (newest, r) => (r.valid_from > newest ? r.valid_from : newest),
      rateRows[0].valid_from,
    );
  }, [rateRows]);

  const ratesStatus: RatesStatus = useMemo(
    () => computeRatesStatus(rateRows, ratesFetched),
    [rateRows, ratesFetched],
  );

  const formatAmount = useCallback((amount: number, overrideCurrency?: SupportedCurrency): string => {
    const currToUse = overrideCurrency || currency;
    const config = SUPPORTED_CURRENCIES.find(c => c.code === currToUse) || currencyConfig;

    return new Intl.NumberFormat(config.locale, {
      style: 'currency',
      currency: currToUse,
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(amount);
  }, [currency, currencyConfig]);

  // CURRENCY INTEGRITY CONTRACT (CEO 2026-11-11 "currencies don't
  // mix"; CEO 2026-12-15 "pages showing 0.5 ZMW others 0.5 USD,
  // changing currency FX not working"):
  //  - Stored money keeps its OWN (base) currency forever: wallet
  //    balances, ledger rows, quotes and bills are denominated
  //    server-side in wallet/row/link currency. The switcher writes
  //    ONLY the localStorage preference and never touches a stored
  //    amount.
  //  - Balance/headline displays follow the selector by CONVERTING
  //    the base amount at the current FX rate via formatConverted —
  //    K0.50 in USD reads ≈ $0.02, never $0.50. The native figure
  //    rides alongside as the secondary line so the true stored
  //    amount is always visible.
  //  - Ledger rows, receipts and in-flight quotes stay native via
  //    formatInCurrency (they are records of what actually moved /
  //    will move, in that currency), with a converted equivalent
  //    only as a secondary hint.
  //  - formatAmount only LABELS a figure already denominated in the
  //    given/display currency; it never converts and must never be
  //    handed a base amount in a different currency.
  //  - No known rate → render native. A stale rate → convert but
  //    say "stale rate" (ratesStatus/displayRate). Relabelling the
  //    raw number with another symbol is the bug; it is not a
  //    fallback anywhere.
  const formatInCurrency = useCallback((amount: number, currencyCode: string): string => {
    return formatMoneyInCurrency(amount, currencyCode);
  }, []);

  const displayRate = useCallback(
    (fromCurrency: string): DisplayRate | null =>
      resolveDisplayRate(rateRows, fromCurrency, currency),
    [rateRows, currency],
  );

  const convertAmount = useCallback(
    (amount: number, fromCurrency: string): number | null => {
      const converted = convertForDisplay(amount, rateRows, fromCurrency, currency);
      return converted ? converted.amount : null;
    },
    [rateRows, currency],
  );

  const formatConverted = useCallback(
    (amount: number, fromCurrency: string): string => {
      const from = (fromCurrency || DEFAULT_CURRENCY).toUpperCase();
      if (from === currency) return formatMoneyInCurrency(amount, from);
      const converted = convertForDisplay(amount, rateRows, from, currency);
      if (!converted) return formatMoneyInCurrency(amount, from);
      // Tiny converted figures keep extra decimals instead of
      // rounding a real balance to $0.00 (K0.10 ≈ $0.0046).
      const abs = Math.abs(converted.amount);
      const maxFrac = abs > 0 && abs < 0.1 ? 4 : 2;
      return new Intl.NumberFormat(currencyConfig.locale, {
        style: 'currency',
        currency,
        minimumFractionDigits: 2,
        maximumFractionDigits: maxFrac,
      }).format(converted.amount);
    },
    [rateRows, currency, currencyConfig],
  );

  // Sync with localStorage changes from other tabs
  useEffect(() => {
    const handleStorageChange = (e: StorageEvent) => {
      if (e.key === STORAGE_KEY && e.newValue) {
        const newCurrency = e.newValue as SupportedCurrency;
        if (SUPPORTED_CURRENCIES.some(c => c.code === newCurrency)) {
          setCurrencyState(newCurrency);
        }
      }
    };

    window.addEventListener('storage', handleStorageChange);
    return () => window.removeEventListener('storage', handleStorageChange);
  }, []);

  return (
    <CurrencyContext.Provider
      value={{
        currency,
        currencyConfig,
        setCurrency,
        formatAmount,
        formatInCurrency,
        convertAmount,
        formatConverted,
        displayRate,
        ratesStatus,
        ratesAsOf,
        supportedCurrencies: SUPPORTED_CURRENCIES,
      }}
    >
      {children}
    </CurrencyContext.Provider>
  );
};

export const useCurrency = (): CurrencyContextType => {
  const context = useContext(CurrencyContext);
  if (!context) {
    throw new Error('useCurrency must be used within a CurrencyProvider');
  }
  return context;
};

/**
 * Narrow an arbitrary currency code (e.g. a transaction row's
 * `currency` column) to a supported one, or undefined when it is not
 * one we format — callers pass the result as formatAmount's override
 * so a row always renders in ITS OWN currency, and an unrecognised
 * code falls back to the viewer's display currency instead of
 * throwing inside Intl.NumberFormat.
 */
export function toSupportedCurrency(
  code: string | null | undefined,
): SupportedCurrency | undefined {
  return SUPPORTED_CURRENCIES.some((c) => c.code === code)
    ? (code as SupportedCurrency)
    : undefined;
}

/**
 * Format an amount in its OWN currency — the only correct way to
 * render a real balance or ledger figure. Pure and preference-free:
 * the same (amount, currency) pair renders identically no matter what
 * the display-currency switcher is set to, so a switch round-trip
 * (ZMW→USD→ZMW) returns the original figure untouched.
 */
export const formatMoneyInCurrency = (
  amount: number,
  currencyCode: string,
): string => {
  const code = (currencyCode || DEFAULT_CURRENCY).toUpperCase();
  const config = SUPPORTED_CURRENCIES.find(c => c.code === code);
  try {
    return new Intl.NumberFormat(config?.locale || 'en-US', {
      style: 'currency',
      currency: code,
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(amount);
  } catch {
    return `${code} ${amount.toFixed(2)}`;
  }
};

// Standalone format function for use outside of React components
export const formatCurrencyStandalone = (
  amount: number, 
  currency: SupportedCurrency = DEFAULT_CURRENCY
): string => {
  const config = SUPPORTED_CURRENCIES.find(c => c.code === currency) || SUPPORTED_CURRENCIES[0];
  return new Intl.NumberFormat(config.locale, {
    style: 'currency',
    currency: currency,
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(amount);
};
