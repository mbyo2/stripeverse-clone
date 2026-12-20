import { Card, CardContent } from "@/components/ui/card";
import { 
  CreditCard, 
  Send, 
  QrCode, 
  History,
  Smartphone,
  Receipt,
  Bitcoin,
  ArrowDownLeft,
  Wallet
} from "lucide-react";
import { useNavigate } from "react-router";
import { useFeatureVisibility } from "@/hooks/useFeatureVisibility";
import type { FeatureKey } from "@/lib/featureVisibility";

const QuickActions = () => {
  const navigate = useNavigate();
  // Actions into unfinished features follow the feature registry
  // (CEO directive 2026-10-30) and are not rendered for regular
  // users: "Cards" leads to the wallet's virtual-card section,
  // "Mobile"/"Bills" to the not-yet-live bill payments, "Crypto"
  // to the EVM payout wallet.
  const { canSee } = useFeatureVisibility();

  const actions = [
    {
      icon: Send,
      label: "Send",
      description: "Transfer money",
      onClick: () => navigate("/transfer"),
    },
    {
      icon: ArrowDownLeft,
      label: "Receive",
      description: "Deposit BTC · USDT",
      onClick: () => navigate("/wallet/custodial"),
    },
    {
      icon: Wallet,
      label: "Custodial",
      description: "BTC · USDT · USDC · USD · ZMW",
      onClick: () => navigate("/wallet/custodial"),
    },
    {
      icon: CreditCard,
      label: "Cards",
      description: "Virtual cards",
      feature: "virtualCards" as FeatureKey,
      onClick: () => navigate("/wallet"),
    },
    {
      icon: QrCode,
      label: "QR Pay",
      description: "Scan & pay",
      // QR payments are LIVE (/qr-payments: generate, scan and pay
      // via atomic-transfer). This button previously toasted
      // "coming soon" for a shipped feature (Workstream C hunt).
      onClick: () => navigate("/qr-payments"),
    },
    {
      icon: History,
      label: "History",
      description: "All transactions",
      onClick: () => navigate("/transactions"),
    },
    {
      icon: Smartphone,
      label: "Mobile",
      description: "Top up airtime",
      feature: "billPayments" as FeatureKey,
      // Airtime is a bill-payments category; /bill-payments states
      // plainly that billers aren't live yet. This button previously
      // navigated to /wallet — the page it already sits on — so it
      // appeared to do nothing (Workstream C hunt).
      onClick: () => navigate("/bill-payments"),
    },
    {
      icon: Receipt,
      label: "Bills",
      description: "Pay utilities",
      feature: "billPayments" as FeatureKey,
      onClick: () => navigate("/bill-payments"),
    },
    {
      icon: Bitcoin,
      label: "Crypto",
      description: "USDT · external wallet",
      onClick: () => navigate("/wallet/crypto"),
    },
  ];

  return (
    <div className="mb-8">
      <div className="flex flex-wrap items-start justify-center sm:justify-between gap-x-2 gap-y-6 px-1">
        {actions.filter((action) => !("feature" in action) || canSee(action.feature)).map((action, index) => {
          const Icon = action.icon;
          return (
            <button
              key={index}
              onClick={action.onClick}
              className="flex flex-col items-center text-center w-[76px] sm:w-24 group"
            >
              <div className="w-14 h-14 rounded-full bg-secondary flex items-center justify-center mb-2 group-hover:bg-secondary/70 transition-colors">
                <Icon className="h-6 w-6 text-secondary-foreground" />
              </div>
              <span className="text-xs font-medium text-foreground leading-tight">{action.label}</span>
              <span className="text-[11px] text-muted-foreground leading-tight mt-0.5">{action.description}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
};

export default QuickActions;
