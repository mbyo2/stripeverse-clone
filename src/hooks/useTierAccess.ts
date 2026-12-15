
import { useAuth } from '@/contexts/AuthContext';

// Subscriptions and tiers were removed (2026-10-26); defect wave J
// (2026-12-15) removed this hook's check-subscription invoke and
// tier RPCs, which created/read subscriber rows for plans that do
// not exist. Feature access is role-based (RoleContext.hasAccess);
// this shim keeps the legacy shape honest: no tier, no
// subscription, and no tier gate for a signed-in user.
export const useTierAccess = () => {
  const { user } = useAuth();

  const checkFeatureAccess = async (_featureId: string): Promise<boolean> =>
    !!user?.id;

  return {
    checkFeatureAccess,
    userTierFeatures: [] as string[],
    userSubscription: null,
    isLoading: false,
  };
};
