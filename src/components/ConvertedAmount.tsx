import React from 'react';
import { useCurrency } from '@/contexts/CurrencyContext';

interface ConvertedAmountProps {
  /** Stored amount, denominated in `baseCurrency`. */
  amount: number;
  /** The currency the stored amount is actually denominated in. */
  baseCurrency: string;
  className?: string;
  /** Secondary line (native amount + rate). Hidden when the display
   *  currency already is the base currency. */
  showNative?: boolean;
  nativeClassName?: string;
}

/**
 * A balance/headline figure that follows the currency selector by
 * CONVERTING the stored base amount at the current FX rate — never
 * by relabelling it (K0.50 in USD is ≈ $0.02, not $0.50). The true
 * stored amount stays visible on the secondary line, with the rate
 * used and an honest "stale rate" note when the FX feed is overdue.
 * With no known rate the native amount is shown as-is.
 */
export const ConvertedAmount: React.FC<ConvertedAmountProps> = ({
  amount,
  baseCurrency,
  className = '',
  showNative = true,
  nativeClassName = 'block text-xs font-normal text-muted-foreground tabular-nums mt-0.5',
}) => {
  const { currency, formatConverted, formatInCurrency, displayRate } = useCurrency();
  const base = (baseCurrency || 'ZMW').toUpperCase();
  const rate = base === currency ? null : displayRate(base);

  return (
    <span className={className}>
      {formatConverted(amount, base)}
      {showNative && base !== currency && (
        <span className={nativeClassName}>
          {rate
            ? `${formatInCurrency(amount, base)} · 1 ${base} = ${rate.rate.toPrecision(4)} ${currency}${rate.stale ? ' · stale rate' : ''}`
            : `${formatInCurrency(amount, base)} · FX rate unavailable`}
        </span>
      )}
    </span>
  );
};

export default ConvertedAmount;
