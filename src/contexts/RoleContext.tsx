
import React, {
  createContext,
  useState,
  useEffect,
  useContext,
  useCallback,
} from "react";
import { useAuth } from "@/contexts/AuthContext";
import { supabase } from "@/integrations/supabase/client";

export type Role =
  | "admin"
  | "super_admin"
  | "business"
  | "user"
  | "beta_tester"
  | "moderator"
  | "p2p_admin"
  | "support_admin"
  | "compliance_admin"
  | "finance_admin";
export type Feature =
  | "dashboard_access"
  | "feedback_submission"
  | "virtual_cards"
  | "transfers"
  | "analytics"
  | "business_tools"
  | "feedback_dashboard"
  | "airtime_purchase";

interface RoleContextProps {
  roles: Role[];
  isLoading: boolean;
  hasAccess: (feature: Feature) => boolean;
  hasRole: (role: Role) => boolean;
  refreshRoles: () => Promise<void>;
}

const RoleContext = createContext<RoleContextProps>({
  roles: [],
  isLoading: true,
  hasAccess: () => false,
  hasRole: () => false,
  refreshRoles: async () => {},
});

export const useRoles = () => useContext(RoleContext);

interface RoleProviderProps {
  children: React.ReactNode;
}

export const RoleProvider = ({ children }: RoleProviderProps) => {
  const { user, isLoading: authLoading, isAuthReady } = useAuth();
  const [roles, setRoles] = useState<Role[]>([]);
  const [isLoading, setIsLoading] = useState(true);

  // Feature access is role-only. Subscriptions were removed
  // (2026-10-26) and the entitlement-check call with them (defect
  // wave J, 2026-12-15): there are no tiers to check, so nothing
  // here may gate a feature behind a plan that cannot be bought.
  // Analytics reads the signed-in user's own transactions, so
  // every account gets it; business tools stay with the
  // business/admin roles; virtual cards are admin-only until
  // they open to regular users (featureVisibility registry).
  const hasAccess = useCallback(
    (feature: Feature): boolean => {
      if (isLoading || roles.length === 0) return false;
      if (roles.includes("admin") || roles.includes("super_admin")) return true;
      switch (feature) {
        case "dashboard_access":
        case "feedback_submission":
        case "transfers":
        case "analytics":
        case "airtime_purchase":
          return true;
        case "business_tools":
          return roles.includes("business");
        case "virtual_cards":
        case "feedback_dashboard":
          return false;
        default:
          return false;
      }
    },
    [isLoading, roles]
  );

  // Check if user has a specific role
  const hasRole = useCallback((role: Role): boolean => {
    return roles.includes(role);
  }, [roles]);

  const getRoles = useCallback(async () => {
    setIsLoading(true);
    if (user) {
      try {
        const { data: user_roles, error } = await supabase
          .from("user_roles")
          .select("role")
          .eq("user_id", user.id);

        if (error) {
          throw error;
        }

        if (user_roles && user_roles.length > 0) {
          const rolesArray = user_roles.map((item) => item.role) as Role[];
          setRoles(rolesArray);
        } else {
          setRoles(["user"]);
        }
      } catch (error: any) {
        console.error("Error fetching roles:", error.message);
        setRoles(["user"]);
      } finally {
        setIsLoading(false);
      }
    } else {
      setRoles([]);
      setIsLoading(false);
    }
  }, [user]);

  const refreshRoles = useCallback(async () => {
    await getRoles();
  }, [getRoles]);

  // Roles are an authenticated read: wait until the stored session
  // has been verified (AuthContext bootstrap) so the fetch never
  // goes out on an unchecked — possibly dead — token.
  useEffect(() => {
    if (!isAuthReady) return;
    void getRoles();
  }, [getRoles, isAuthReady]);

  const value: RoleContextProps = {
    roles,
    isLoading: authLoading || isLoading,
    hasAccess,
    hasRole,
    refreshRoles,
  };

  return <RoleContext.Provider value={value}>{children}</RoleContext.Provider>;
};
