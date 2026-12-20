import { toUserFacingError } from "@/utils/userFacingError";
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Info, RefreshCw } from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/contexts/AuthContext";
import { useCurrency } from "@/contexts/CurrencyContext";
import { usePlatformSettings } from "@/hooks/useSubaccounts";
import { useToast } from "@/hooks/use-toast";
import { invalidateMoneyState } from "@/utils/moneyFreshness";
import {
  PAYPAL_AVAILABLE,
  PAYPAL_COMING_SOON_LABEL,
  PAYPAL_PAYOUTS_ACTIVATING_MESSAGE,
} from "@/config/paypal";
import {
  computePayoutFee,
  isPayPalPayoutCurrency,
  payoutStatusLabel,
  PAYPAL_PAYOUT_FEE_PERCENT_DEFAULT,
  PAYOUT_DAILY_LIMIT,
  PAYOUT_MIN_AMOUNT,
  ZMW_PAYOUT_MESSAGE,
} from "@/utils/paypalPayout";
import {
  StepUpCodeField,
  useSendSafetyGate,
} from "@/components/security/SendSafetyGate";
import { fiatAmountToCents } from "@/lib/sendSafety";

interface WalletLike {
  id: string;
  currency: string;
  balance?: number;
}

interface WithdrawalView {
  id: string;
  amount: number;
  currency: string;
  fee_amount: number;
  recipient_email: string;
  status: string;
  failure_reason: string | null;
  created_at: string;
}

/** The function's own plain-language error, never a generic one. */
async function functionErrorMessage(error: any, data: any): Promise<string> {
  if (data?.error) return data.error;
  const context = error?.context;
  if (context && typeof context.json === "function") {
    try {
      const body = await context.json();
      if (body?.error) return body.error;
    } catch {
      // fall through to the generic message below
    }
  }
  return error?.message || "This withdrawal could not be processed. No money has moved.";
}

/**
 * Withdraw to PayPal — the fiat exit that pairs with PayPal
 * deposits. The form previews the fee and total; the server
 * (paypal-payout → reserve_paypal_withdrawal) recomputes
 * everything, enforces the funding cap and the limits, and its
 * refusal copy is shown verbatim. The funding cap is the user's
 * PayPal-sourced portion (the provenance counter — the mark
 * follows the money when it's sent between users) PLUS, for USD,
 * whatever room remains in the platform float allowance
 * (20261213). The available figure below shows that combined
 * total as ONE number: an owner-read of the counter
 * (paypal_provenance_balances, RLS owner SELECT) plus the float
 * remainder from the function's float action.
 */
const PayPalWithdraw = ({ wallet }: { wallet: WalletLike | null }) => {
  const { user } = useAuth();
  const { toast } = useToast();
  const { formatConverted, currency: displayCurrency } = useCurrency();
  const queryClient = useQueryClient();
  const { data: settings } = usePlatformSettings();
  const feePercent = Number(
    settings?.paypal_payout_fee_percent ?? PAYPAL_PAYOUT_FEE_PERCENT_DEFAULT,
  );

  const safetyGate = useSendSafetyGate();
  const [email, setEmail] = useState("");
  const [amount, setAmount] = useState("");

  const currency = wallet?.currency ?? "";
  const supported = isPayPalPayoutCurrency(currency);
  const parsedAmount = parseFloat(amount);
  const fee =
    !isNaN(parsedAmount) && parsedAmount > 0 ? computePayoutFee(parsedAmount, feePercent) : 0;
  const total = !isNaN(parsedAmount) && parsedAmount > 0 ? parsedAmount + fee : 0;

  const historyQuery = useQuery({
    queryKey: ["paypal-withdrawals", user?.id],
    enabled: !!user?.id,
    queryFn: async () => {
      const { data, error } = await supabase.functions.invoke("paypal-payout", {
        body: { action: "list" },
      });
      if (error) throw error;
      return (data?.withdrawals ?? []) as WithdrawalView[];
    },
  });

  // How much of this wallet's currency balance arrived via PayPal
  // and can therefore leave via PayPal — an owner-read of the
  // provenance counter the reserve RPC enforces (RLS: own rows
  // only). The table is not in the generated types yet, hence the
  // untyped client, the same pattern other untyped tables use.
  const provenanceQuery = useQuery({
    queryKey: ["paypal-provenance", user?.id, currency],
    enabled: !!user?.id && supported,
    queryFn: async () => {
      const { data, error } = await (supabase as any)
        .from("paypal_provenance_balances")
        .select("sourced_amount")
        .eq("user_id", user!.id)
        .eq("currency", currency)
        .maybeSingle();
      if (error) throw error;
      return data ? Number(data.sourced_amount) : 0;
    },
  });

  // The platform float (USD only): how much room is left in the
  // super_admin-set allowance after non-failed withdrawals. The
  // available figure below is provenance + this remainder — ONE
  // number for the user; the split stays internal. The reserve RPC
  // re-derives both sides under lock, so this preview can race but
  // can never over-promise at settlement.
  //
  // The same float response also carries the Payouts rail gate
  // (payouts_enabled, migration 20261242), so this query now runs
  // for every payout currency — the form and the function's create
  // refusal read the flag from the one response and cannot disagree.
  const floatQuery = useQuery({
    queryKey: ["paypal-float"],
    enabled: !!user?.id && supported,
    queryFn: async () => {
      const { data, error } = await supabase.functions.invoke("paypal-payout", {
        body: { action: "float" },
      });
      if (error) throw error;
      return {
        remainingUsd: Number(data?.remaining_usd ?? 0),
        payoutsEnabled: data?.payouts_enabled === true,
      };
    },
  });

  // Fail closed while the gate state is unknown: the form only
  // becomes submittable once the float response has positively said
  // the rail is on. (The function enforces the same gate before any
  // reservation, so even a raced click is refused with the crafted
  // not_configured copy — never a reservation.)
  const payoutsEnabled = floatQuery.data?.payoutsEnabled === true;

  const availableToWithdraw =
    provenanceQuery.data !== undefined
      ? provenanceQuery.data +
        (currency === "USD" ? (floatQuery.data?.remainingUsd ?? 0) : 0)
      : undefined;

  const refreshHistory = () => {
    queryClient.invalidateQueries({ queryKey: ["paypal-withdrawals"] });
    queryClient.invalidateQueries({ queryKey: ["paypal-provenance"] });
    queryClient.invalidateQueries({ queryKey: ["paypal-float"] });
    // A created/refunded withdrawal changes the wallet balance and
    // the activity list too — refresh all money state, not just the
    // wallet root.
    invalidateMoneyState(queryClient);
  };

  const createMutation = useMutation({
    mutationFn: async () => {
      if (!user?.id) throw new Error("User not authenticated");
      const { data, error } = await supabase.functions.invoke("paypal-payout", {
        body: {
          action: "create",
          amount: parsedAmount,
          currency,
          recipient_email: email.trim(),
          wallet_id: wallet?.id,
          idempotency_key: `payout-${user.id}-${Date.now()}`,
        },
      });
      if (error || !data?.success) {
        throw new Error(await functionErrorMessage(error, data));
      }
      return data;
    },
    onSuccess: (data) => {
      setAmount("");
      refreshHistory();
      toast({
        title: data.status === "completed" ? "Withdrawal completed" : "Withdrawal sent",
        description:
          data.message ||
          "Your withdrawal is processing — it completes when PayPal confirms it.",
      });
    },
    onError: (error: any) => {
      refreshHistory();
      toast({
        title: "Withdrawal not completed",
        description: toUserFacingError(error, "An unknown error occurred"),
        variant: "destructive",
      });
    },
  });

  const statusMutation = useMutation({
    mutationFn: async (withdrawalId: string) => {
      const { data, error } = await supabase.functions.invoke("paypal-payout", {
        body: { action: "status", withdrawal_id: withdrawalId },
      });
      if (error || !data?.success) {
        throw new Error(await functionErrorMessage(error, data));
      }
      return data;
    },
    onSuccess: () => refreshHistory(),
    onError: (error: any) => {
      toast({
        title: "Couldn't refresh status",
        description: toUserFacingError(error, "An unknown error occurred"),
        variant: "destructive",
      });
    },
  });

  if (!PAYPAL_AVAILABLE) {
    return (
      <div className="space-y-5 p-4">
        <p className="text-sm text-muted-foreground text-center">
          PayPal withdrawals are {PAYPAL_COMING_SOON_LABEL.toLowerCase()} — they aren't available yet.
        </p>
        <WithdrawalHistory
          rows={historyQuery.data ?? []}
          onRefresh={(id) => statusMutation.mutate(id)}
          refreshing={statusMutation.isPending}
        />
      </div>
    );
  }

  if (!supported) {
    return (
      <div className="space-y-5 p-4">
        <Alert>
          <Info className="h-4 w-4" />
          <AlertDescription>
            {currency === "ZMW"
              ? ZMW_PAYOUT_MESSAGE
              : `PayPal withdrawals aren't supported in ${currency || "this currency"}. They are available from USD, EUR and GBP wallets (and other PayPal payout currencies).`}
          </AlertDescription>
        </Alert>
        <WithdrawalHistory
          rows={historyQuery.data ?? []}
          onRefresh={(id) => statusMutation.mutate(id)}
          refreshing={statusMutation.isPending}
        />
      </div>
    );
  }

  // Rail gate (migration 20261242): while PayPal Payouts activation
  // is incomplete the rail cannot settle ANY withdrawal, so the form
  // is replaced by the honest activating state BEFORE the user can
  // enter an amount — nobody walks into a reservation that is
  // guaranteed to fail. History stays visible below.
  if (floatQuery.isSuccess && !payoutsEnabled) {
    return (
      <div className="space-y-5 p-4">
        <Alert>
          <Info className="h-4 w-4" />
          <AlertDescription>{PAYPAL_PAYOUTS_ACTIVATING_MESSAGE}</AlertDescription>
        </Alert>
        <WithdrawalHistory
          rows={historyQuery.data ?? []}
          onRefresh={(id) => statusMutation.mutate(id)}
          refreshing={statusMutation.isPending}
        />
      </div>
    );
  }

  return (
    <div className="space-y-5 p-4">
      <div className="space-y-2">
        <Label htmlFor="payout-email" className="text-sm font-medium">
          Recipient PayPal email
        </Label>
        <Input
          id="payout-email"
          type="email"
          placeholder="you@example.com"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          className="h-12 rounded-lg"
        />
        <p className="text-xs text-muted-foreground">
          The payout is sent to this PayPal account. Money that arrived via PayPal
          can always be withdrawn back — it keeps that right when it's sent
          between users — and when the platform can cover more from its own
          PayPal account, that is included in the amount available below.
        </p>
      </div>
      <div className="space-y-2">
        <Label htmlFor="payout-amount" className="text-sm font-medium">
          Amount ({currency})
        </Label>
        <Input
          id="payout-amount"
          type="number"
          placeholder="0.00"
          value={amount}
          onChange={(e) => setAmount(e.target.value)}
          className="text-2xl h-14 font-semibold text-center rounded-lg"
          min="0"
        />
        <p className="text-xs text-muted-foreground text-center">
          Minimum {PAYOUT_MIN_AMOUNT.toFixed(2)} {currency} · Daily limit{" "}
          {PAYOUT_DAILY_LIMIT.toLocaleString()}.00 {currency}
        </p>
        {availableToWithdraw !== undefined && (
          <p className="text-xs text-muted-foreground text-center">
            Available to withdraw to PayPal: {availableToWithdraw.toFixed(2)} {currency}
            {displayCurrency !== currency && (
              <> (≈ {formatConverted(availableToWithdraw, currency)})</>
            )}
          </p>
        )}
      </div>
      {parsedAmount > 0 && (
        <div className="rounded-lg bg-muted/50 p-3 space-y-1 text-sm">
          <div className="flex justify-between">
            <span className="text-muted-foreground">Recipient receives</span>
            <span className="font-medium">
              {parsedAmount.toFixed(2)} {currency}
            </span>
          </div>
          <div className="flex justify-between">
            <span className="text-muted-foreground">
              Fee{feePercent > 0 ? ` (${feePercent}%)` : ""}
            </span>
            <span className="font-medium">
              {fee.toFixed(2)} {currency}
            </span>
          </div>
          <div className="flex justify-between border-t pt-1">
            <span className="text-muted-foreground">Taken from your wallet</span>
            <span className="font-semibold">
              {total.toFixed(2)} {currency}
            </span>
          </div>
        </div>
      )}
      {safetyGate.stepUpNeeded && <StepUpCodeField gate={safetyGate} />}
      <Button
        onClick={async () => {
          // Send-safety gate (migration 20261292): allowlist +
          // step-up bound to the recipient email + amount in cents.
          const cents = fiatAmountToCents(amount);
          if (cents === null) return;
          if (await safetyGate.pass(email.trim(), cents, "paypal")) {
            createMutation.mutate();
          }
        }}
        className="w-full h-12 rounded-full text-base font-semibold"
        disabled={
          !payoutsEnabled ||
          !email.trim() ||
          isNaN(parsedAmount) ||
          parsedAmount < PAYOUT_MIN_AMOUNT ||
          createMutation.isPending
        }
      >
        {createMutation.isPending ? "Sending..." : "Withdraw to PayPal"}
      </Button>
      <p className="text-xs text-muted-foreground text-center">
        A withdrawal shows as completed only when PayPal confirms it. If PayPal can't
        complete it, the full amount — including any fee — returns to your wallet.
      </p>
      <WithdrawalHistory
        rows={historyQuery.data ?? []}
        onRefresh={(id) => statusMutation.mutate(id)}
        refreshing={statusMutation.isPending}
      />
    </div>
  );
};

const WithdrawalHistory = ({
  rows,
  onRefresh,
  refreshing,
}: {
  rows: WithdrawalView[];
  onRefresh: (id: string) => void;
  refreshing: boolean;
}) => {
  if (rows.length === 0) return null;
  return (
    <div className="space-y-2">
      <h3 className="text-sm font-medium">PayPal withdrawals</h3>
      <div className="space-y-2">
        {rows.map((row) => (
          <div
            key={row.id}
            className="flex items-center justify-between gap-2 rounded-lg border p-3"
          >
            <div className="min-w-0">
              <p className="text-sm font-medium">
                {row.amount.toFixed(2)} {row.currency} → {row.recipient_email}
              </p>
              <p className="text-xs text-muted-foreground">
                {new Date(row.created_at).toLocaleString()}
              </p>
              {row.status === "failed" && row.failure_reason && (
                <p className="text-xs text-destructive">{row.failure_reason}</p>
              )}
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <Badge
                variant={
                  row.status === "completed"
                    ? "default"
                    : row.status === "failed"
                      ? "destructive"
                      : "secondary"
                }
              >
                {payoutStatusLabel(row.status)}
              </Badge>
              {(row.status === "pending" || row.status === "processing") && (
                <Button
                  variant="ghost"
                  size="icon"
                  onClick={() => onRefresh(row.id)}
                  disabled={refreshing}
                  aria-label="Refresh status"
                >
                  <RefreshCw className="h-4 w-4" />
                </Button>
              )}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
};

export default PayPalWithdraw;
