import React from 'react';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { useCurrency, SupportedCurrency } from '@/contexts/CurrencyContext';
import { Globe } from 'lucide-react';

interface CurrencySelectorProps {
  showLabel?: boolean;
  className?: string;
  compact?: boolean;
}

export const CurrencySelector: React.FC<CurrencySelectorProps> = ({
  showLabel = false,
  className = '',
  compact = false,
}) => {
  const { currency, setCurrency, supportedCurrencies, ratesStatus } = useCurrency();

  return (
    <div className={`flex items-center gap-2 ${className}`}>
      {showLabel && (
        <label className="text-sm text-muted-foreground whitespace-nowrap">
          Currency:
        </label>
      )}
      {/* Honest FX state next to the selector: balances convert at
          the last known rate when the feed is overdue, and stay in
          their own currency when no rate is known at all. */}
      {showLabel && ratesStatus === 'stale' && (
        <span className="text-xs text-amber-600 dark:text-amber-400 whitespace-nowrap">
          stale rate
        </span>
      )}
      {showLabel && ratesStatus === 'unavailable' && (
        <span className="text-xs text-amber-600 dark:text-amber-400 whitespace-nowrap">
          FX unavailable
        </span>
      )}
      <Select value={currency} onValueChange={(value) => setCurrency(value as SupportedCurrency)}>
        <SelectTrigger className={compact ? 'w-[90px]' : 'w-[180px]'}>
          <Globe className="h-4 w-4 mr-2 text-muted-foreground" />
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {supportedCurrencies.map((curr) => (
            <SelectItem key={curr.code} value={curr.code}>
              {compact ? curr.code : `${curr.code} - ${curr.name}`}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
};

export default CurrencySelector;
