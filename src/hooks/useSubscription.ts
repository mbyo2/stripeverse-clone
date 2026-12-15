import { useCallback } from 'react';
import { supabase } from '@/integrations/supabase/client';
import { useAuth } from '@/contexts/AuthContext';

// Subscriptions were removed entirely (CEO decision 2026-10-26):
// every account is the same account, charged only a percentage fee
// when it transacts. This hook used to invoke the check-subscription
// edge function (which created subscriber rows) and read tier
// limits; defect wave J (2026-12-15) removed those calls. What
// remains is the usage-limit check other code still reads, plus
// honest constants for the legacy return shape: there is no tier,
// so hasFeatureAccess never gates on one. Role-based feature
// access lives in RoleContext.
export interface SubscriptionData {
  subscription_tier: string;
  subscription_status: string;
  subscription_end: string | null;
  auto_renewal: boolean;
}

export interface UsageData {
  transactions_count: number;
  transactions_amount: number;
  cards_created: number;
  api_calls: number;
  month_year: string;
}

export interface TierLimits {
  tier: string;
  monthly_transactions: number;
  monthly_transaction_amount: number;
  virtual_cards_limit: number;
  api_calls_per_hour: number;
  features: string[];
}

const NO_SUBSCRIPTION: SubscriptionData = {
  subscription_tier: 'none',
  subscription_status: 'none',
  subscription_end: null,
  auto_renewal: false,
};

export const useSubscription = () => {
  const { user } = useAuth();

  const checkUsageLimit = useCallback(
    async (limitType: string, amount: number = 1): Promise<boolean> => {
      if (!user?.id) return false;
      try {
        const { data, error } = await supabase.rpc('check_usage_limit', {
          p_user_id: user.id,
          p_limit_type: limitType,
          p_amount: amount,
        });
        if (error) throw error;
        return data;
      } catch (error) {
        console.error('Error checking usage limit:', error);
        return false;
      }
    },
    [user?.id],
  );

  // No tiers exist, so there are no tier limits to return and no
  // feature is tier-gated.
  const getCurrentTierLimits = useCallback((): TierLimits | null => null, []);
  const hasFeatureAccess = useCallback(
    (_feature: string): boolean => !!user?.id,
    [user?.id],
  );
  const refreshSubscription = useCallback(() => {}, []);

  const usage: UsageData = {
    transactions_count: 0,
    transactions_amount: 0,
    cards_created: 0,
    api_calls: 0,
    month_year: new Date().toISOString().slice(0, 7),
  };

  return {
    subscription: NO_SUBSCRIPTION,
    usage,
    tierLimits: null as Record<string, TierLimits> | null,
    isLoading: false,
    checkUsageLimit,
    getCurrentTierLimits,
    hasFeatureAccess,
    refreshSubscription,
  };
};
