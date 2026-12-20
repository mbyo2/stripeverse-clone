import { useNavigate } from "react-router";
import { ScopeBadge, ScopeNotice } from "@/components/ScopeBadge";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { WalletPageSkeleton } from "@/components/ui/skeletons";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Drawer, DrawerContent, DrawerHeader, DrawerTitle, DrawerTrigger } from "@/components/ui/drawer";
import { Separator } from "@/components/ui/separator";
import Header from "@/components/Header";
import WalletBalance from "@/components/wallet/WalletBalance";
import QuickActions from "@/components/wallet/QuickActions";
import VirtualCardManager from "@/components/wallet/VirtualCardManager";
import PaymentMethodList from "@/components/wallet/PaymentMethodList";
import TransactionHistory from "@/components/wallet/TransactionHistory";
import { PlusCircle, MinusCircle, Wallet as WalletIcon, CreditCard, Clock, ArrowRight, ChevronRight, Info, Bitcoin } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { usePaymentMethods } from "@/hooks/usePaymentMethods";
import { useState } from "react";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useIsMobile } from "@/hooks/use-mobile";
import { useWallet } from "@/hooks/useWallet";
import { useRecoveringRetry } from "@/hooks/useRecoveringRetry";
import PageErrorState from "@/components/PageErrorState";
import { usePayPalDepositReturn } from "@/hooks/usePayPalDepositReturn";
import { useMoonpay } from "@/hooks/useMoonpay";
import { PAYPAL_AVAILABLE } from "@/config/paypal";
import { MOBILE_MONEY_AVAILABLE } from "@/config/mobileMoney";
import { getDepositMethodOptions, selectDefaultDepositMethod } from "@/utils/depositMethods";
import PayPalFundingOptions from "@/components/payments/PayPalFundingOptions";
import { DEFAULT_PAYPAL_FUNDING, paypalFundingActionLabel, type PayPalFunding } from "@/utils/paypalFunding";
import PayPalWithdraw from "@/components/wallet/PayPalWithdraw";
import BankWithdraw from "@/components/wallet/BankWithdraw";
import ExistingPayoutsView from "@/components/wallet/ExistingPayoutsView";
import {
  useFeatureVisibility,
  useHasPayoutRecords,
} from "@/hooks/useFeatureVisibility";
import {
  PAYPAL_DEPOSIT_WITHDRAWAL_DISCLOSURE,
  selectPayPalWithdrawalWallet,
} from "@/utils/paypalPayout";
import { useMultiCurrencyWallets } from "@/hooks/useMultiCurrency";
import { useAccount } from "@/contexts/AccountContext";
import { useToast } from "@/hooks/use-toast";

const Wallet = () => {
  const navigate = useNavigate();
  const { selectedAccountId, selectedAccountName } = useAccount();
  const { wallet, isLoading, walletError, refetchWallet, deposit, isDepositing } = useWallet(selectedAccountId);
  // The Withdraw surface must act on the account's PayPal-payout
  // wallet when one exists — NOT on `wallet` above: useWallet always
  // resolves the primary ZMW wallet, which used to send users who
  // hold a USD wallet in this very account to the convert-to-USD
  // panel, in a loop (convert, reopen Withdraw, same panel). The
  // selector prefers the payout wallet (USD first) and only falls
  // back to the primary wallet when the account holds no
  // payout-currency wallet at all — the one case where the convert
  // guidance is the truthful surface.
  const { data: accountWallets } = useMultiCurrencyWallets(selectedAccountId);
  const withdrawWallet = selectPayPalWithdrawalWallet(accountWallets, wallet ?? null);
  const retryWithRecovery = useRecoveringRetry();
  const { paymentMethods } = usePaymentMethods();
  const [amount, setAmount] = useState("");
  const isMobile = useIsMobile();
  const { toast } = useToast();
  const { enabled: moonpayEnabled, startMoonpayBuy, isStartingMoonpayBuy } = useMoonpay();
  // Feature registry (CEO directive 2026-10-30): which of this
  // page's sections this viewer may see at all.
  const { canSee, adminTier } = useFeatureVisibility();
  const hasPayoutRecords = useHasPayoutRecords();

  // Open on the first AVAILABLE deposit method (PayPal while mobile
  // money is unconfigured) instead of defaulting to a method that can
  // only answer 'not_configured'. Options carry their availability in
  // their labels; see src/utils/depositMethods.ts.
  const allDepositOptions = getDepositMethodOptions({
    paypalAvailable: PAYPAL_AVAILABLE,
    mobileMoneyAvailable: MOBILE_MONEY_AVAILABLE,
    moonpayAvailable: moonpayEnabled,
  });
  // Unfinished deposit rails leave the list entirely for regular
  // users (CEO directive 2026-10-30) instead of showing as
  // selectable-but-unavailable; the admin tier keeps the full
  // list, unavailable entries included, exactly as before.
  const depositOptions = adminTier
    ? allDepositOptions
    : allDepositOptions.filter((option) => option.available);
  const [depositMethod, setDepositMethod] = useState(() =>
    selectDefaultDepositMethod(depositOptions),
  );
  // When PayPal is the method, HOW the user pays through PayPal
  // (card via PayPal, or their PayPal account) — steering only; the
  // deposit itself is the same PayPal order either way.
  const [paypalFunding, setPaypalFunding] = useState<PayPalFunding>(
    DEFAULT_PAYPAL_FUNDING,
  );

  // Completes a PayPal deposit when the user returns from approval
  // (/wallet?paypal_return=deposit&token=<order id>).
  usePayPalDepositReturn();

  // Withdraw destination: PayPal (from the account's payout wallet,
  // above) or a Zambian bank account (from the primary ZMW wallet —
  // bank payouts are ZMW-only, migration 20261245). Both surfaces
  // (mobile Drawer, desktop Dialog) render this one content block.
  const [withdrawMethod, setWithdrawMethod] = useState<"paypal" | "bank">("paypal");
  const WithdrawContent = () => (
    <div>
      <div className="px-4 pt-4 grid grid-cols-2 gap-2" role="tablist" aria-label="Withdraw to">
        <Button
          type="button"
          role="tab"
          aria-selected={withdrawMethod === "paypal"}
          variant={withdrawMethod === "paypal" ? "default" : "outline"}
          className="h-11 rounded-full font-semibold"
          onClick={() => setWithdrawMethod("paypal")}
        >
          PayPal
        </Button>
        <Button
          type="button"
          role="tab"
          aria-selected={withdrawMethod === "bank"}
          variant={withdrawMethod === "bank" ? "default" : "outline"}
          className="h-11 rounded-full font-semibold"
          onClick={() => setWithdrawMethod("bank")}
        >
          Bank Account
        </Button>
      </div>
      {withdrawMethod === "paypal" ? (
        <PayPalWithdraw wallet={withdrawWallet} />
      ) : (
        <BankWithdraw wallet={wallet ?? null} />
      )}
    </div>
  );

  // Withdraw entry point (CEO directive 2026-10-30): new
  // withdrawals are switched off platform-wide, so the withdraw
  // forms are admin-tier only. A regular user who already holds
  // payout records keeps the button, opening a read-only view of
  // their own records (ExistingPayoutsView) — never the forms.
  const showWithdraw = adminTier || hasPayoutRecords === true;
  const withdrawTitle = adminTier ? "Withdraw" : "Your withdrawals";

  const handleSendMoney = () => {
    navigate("/transfer");
  };
  
  const handleAddMoney = () => {
    // PayPal gate: while PAYPAL_AVAILABLE is off the SelectItem is
    // disabled, and this guard keeps the redirect flow unreachable
    // regardless. (The gate is ON — PayPal went live 2026-10-22.)
    if (depositMethod === 'paypal' && !PAYPAL_AVAILABLE) return;
    // MoonPay gate: while moonpay_enabled is off the option is
    // disabled as "Available soon"; this guard keeps the flow
    // unreachable for everyone regardless of how it was set.
    if (depositMethod === 'moonpay_card' && !moonpayEnabled) return;
    const parsedAmount = parseFloat(amount);
    if (!isNaN(parsedAmount) && parsedAmount > 0) {
      if (depositMethod === 'moonpay_card') {
        // MoonPay buys Bitcoin (it is not a wallet top-up): the
        // amount is in USD — MoonPay does not support ZMW — and the
        // Bitcoin is delivered straight to the user's Bitcoin
        // wallet once MoonPay confirms the purchase.
        void startMoonpayBuy({ fiatAmount: parsedAmount, fiatCurrency: 'USD' });
        setAmount("");
        return;
      }
      // Target the wallet of the account the user is viewing — never
      // an arbitrary wallet on the account.
      deposit({
        amount: parsedAmount,
        paymentMethod: depositMethod,
        walletId: wallet?.id,
        currency: wallet?.currency,
        paypalFunding: depositMethod === 'paypal' ? paypalFunding : undefined,
      });
      setAmount("");
    }
  };

  const AddMoneyContent = () => (
    <div className="space-y-5 p-4">
      <div className="space-y-2">
        <Label htmlFor="amount" className="text-sm font-medium">
          Amount to add
        </Label>
        <Input
          id="amount"
          type="number"
          placeholder="0.00"
          value={amount}
          onChange={(e) => setAmount(e.target.value)}
          className="text-2xl h-14 font-semibold text-center rounded-lg"
          min="0"
        />
        <p className="text-xs text-muted-foreground text-center">Enter the amount you want to add to your wallet</p>
      </div>
      <div className="space-y-2">
        <Label htmlFor="deposit-method" className="text-sm font-medium">
          Deposit method
        </Label>
        {/* Bitcoin first (standing CEO rule): Bitcoin is added in the
            Bitcoin wallet, not into this cash wallet — this entry is
            the first method shown and takes the user to where a
            Bitcoin deposit actually completes. */}
        <button
          type="button"
          onClick={() => navigate('/bitcoin-wallet')}
          className="w-full flex items-center gap-3 rounded-lg border border-border bg-card p-3 text-left hover:border-primary/50 transition-colors"
        >
          <Bitcoin className="h-5 w-5 shrink-0 text-primary" />
          <span className="flex-1">
            <span className="block text-sm font-medium">Bitcoin</span>
            <span className="block text-xs text-muted-foreground">
              Add Bitcoin in your Bitcoin wallet — on-chain or Lightning.
            </span>
          </span>
          <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" />
        </button>
        <Select value={depositMethod} onValueChange={setDepositMethod}>
          <SelectTrigger id="deposit-method">
            <SelectValue placeholder="Select deposit method" />
          </SelectTrigger>
          <SelectContent>
            {depositOptions.map((option) => (
              <SelectItem
                key={option.value}
                value={option.value}
                disabled={option.disabled}
              >
                {option.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <p className="text-xs text-muted-foreground text-center">
          {depositMethod === 'paypal' && !PAYPAL_AVAILABLE
            ? "PayPal deposits are coming soon — they aren't available yet."
            : depositMethod === 'paypal'
            ? "You'll be redirected to PayPal. Your wallet is credited with the amount PayPal confirms — BMaGlass charges no receiving fee on deposits into your own wallet (the 1% PayPal fee applies to payments you receive through checkout and payment links). PayPal's own processing fee, where it applies, is charged by PayPal."
            : depositMethod === 'moonpay_card' && !moonpayEnabled
            ? "Buy Bitcoin with a debit or credit card, delivered straight to your wallet. Purchases are in US dollars and completed on MoonPay. For this wallet, card buying is available soon — you can buy by card now in your self-custody wallet."
            : depositMethod === 'moonpay_card'
            ? "Buy Bitcoin with a debit or credit card, delivered straight to your wallet. Purchases are in US dollars and completed on MoonPay."
            : "Mobile money deposits are not live yet — you'll be told before anything is charged."}
        </p>
        {depositMethod === 'paypal' && PAYPAL_AVAILABLE && wallet?.currency === 'ZMW' && (
          <Alert>
            <Info className="h-4 w-4" />
            <AlertDescription>
              PayPal doesn't accept Zambian kwacha (ZMW), so this deposit will
              be made in US dollars and credited to your USD wallet instead.
              The amount you enter above is in USD.
            </AlertDescription>
          </Alert>
        )}
        {depositMethod === 'paypal' && PAYPAL_AVAILABLE && (
          <p className="text-xs text-muted-foreground text-center">
            {PAYPAL_DEPOSIT_WITHDRAWAL_DISCLOSURE}
          </p>
        )}
        {depositMethod === 'paypal' && PAYPAL_AVAILABLE && (
          <PayPalFundingOptions value={paypalFunding} onChange={setPaypalFunding} />
        )}
      </div>
      <Button
        onClick={handleAddMoney}
        className="w-full h-12 rounded-full text-base font-semibold"
        disabled={!amount || parseFloat(amount) <= 0 || isDepositing || isStartingMoonpayBuy}
      >
        {isDepositing || isStartingMoonpayBuy
          ? "Processing..."
          : depositMethod === 'paypal' && PAYPAL_AVAILABLE
            // The button names the chosen way to pay through PayPal —
            // the same label /checkout shows for the same choice, from
            // the shared funding model, so the two can never drift.
            ? paypalFundingActionLabel(paypalFunding)
            : "Add Money"}
      </Button>
    </div>
  );

  if (isLoading) {
    return (
      <div className="min-h-screen flex flex-col bg-background">
        <Header />
        <main className="flex-1 pt-6 pb-16 px-4 sm:px-6 max-w-[1200px] mx-auto w-full">
          <WalletPageSkeleton />
        </main>
      </div>
    );
  }

  if (walletError) {
    return (
      <div className="min-h-screen flex flex-col bg-background">
        <Header />
        <main className="flex-1 pt-6 pb-16 px-4 sm:px-6 max-w-[1200px] mx-auto w-full">
          <PageErrorState
            title="We couldn't load your wallet"
            message="Your balance and cards didn't load. Check your connection and try again."
            onRetry={() => void retryWithRecovery(refetchWallet)}
          />
        </main>
      </div>
    );
  }

  return (
    <div className="min-h-screen flex flex-col bg-background">
      <Header />
      <main className="flex-1 pt-6 pb-16 px-4 sm:px-6 max-w-[1200px] mx-auto w-full">
        {/* Page Header */}
        <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4 mb-8">
          <div>
            <div className="flex flex-wrap items-center gap-3">
              <h1 className="text-greeting text-foreground">Wallet</h1>
              <ScopeBadge feature="fiatWallet" />
            </div>
            <p className="text-[13px] text-muted-foreground mt-1">
              Manage your money and cards
              {selectedAccountId && <> · Viewing <span className="font-medium text-foreground">{selectedAccountName}</span></>}
            </p>
            <ScopeNotice feature="fiatWallet" className="mt-2" />
          </div>
          
          <div className="flex flex-wrap gap-2">
          {isMobile ? (
            <Drawer>
              <DrawerTrigger asChild>
                <Button className="h-11 px-5 rounded-full font-semibold">
                  <PlusCircle className="mr-2 h-4 w-4" /> Add Money
                </Button>
              </DrawerTrigger>
              <DrawerContent>
                <DrawerHeader className="text-center">
                  <DrawerTitle>Add Money to Wallet</DrawerTitle>
                </DrawerHeader>
                <AddMoneyContent />
              </DrawerContent>
            </Drawer>
          ) : (
            <Dialog>
              <DialogTrigger asChild>
                <Button className="h-11 px-5 rounded-full font-semibold">
                  <PlusCircle className="mr-2 h-4 w-4" /> Add Money
                </Button>
              </DialogTrigger>
              <DialogContent className="sm:max-w-md">
                <DialogHeader>
                  <DialogTitle>Add Money to Wallet</DialogTitle>
                </DialogHeader>
                <AddMoneyContent />
              </DialogContent>
            </Dialog>
          )}

          {showWithdraw && (isMobile ? (
            <Drawer>
              <DrawerTrigger asChild>
                <Button variant="outline" className="h-11 px-5 rounded-full font-semibold">
                  <MinusCircle className="mr-2 h-4 w-4" /> Withdraw
                </Button>
              </DrawerTrigger>
              <DrawerContent>
                <DrawerHeader className="text-center">
                  <DrawerTitle>{withdrawTitle}</DrawerTitle>
                </DrawerHeader>
                {adminTier ? <WithdrawContent /> : <ExistingPayoutsView />}
              </DrawerContent>
            </Drawer>
          ) : (
            <Dialog>
              <DialogTrigger asChild>
                <Button variant="outline" className="h-11 px-5 rounded-full font-semibold">
                  <MinusCircle className="mr-2 h-4 w-4" /> Withdraw
                </Button>
              </DialogTrigger>
              <DialogContent className="sm:max-w-md">
                <DialogHeader>
                  <DialogTitle>{withdrawTitle}</DialogTitle>
                </DialogHeader>
                {adminTier ? <WithdrawContent /> : <ExistingPayoutsView />}
              </DialogContent>
            </Dialog>
          ))}
          </div>
        </div>
        
        {/* Wallet Balance Hero */}
        <WalletBalance onSendMoney={handleSendMoney} accountId={selectedAccountId} />
        
        {/* Quick Actions */}
        <QuickActions />
        
        {/* Main Content Grid — both cards follow the feature
            registry (CEO directive 2026-10-30): virtual cards are
            not available to regular users, and "payment methods"
            were stored nowhere (the add flow was local state only),
            so neither card renders for them. */}
        {(canSee('virtualCards') || canSee('paymentMethods')) && (
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6 mb-8">
          {/* Virtual Cards */}
          {canSee('virtualCards') && (
          <div className="lg:col-span-2">
            <Card className="h-full">
              <CardHeader className="pb-3">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <CreditCard className="h-5 w-5 text-primary" />
                    <CardTitle className="text-lg">Virtual Cards</CardTitle>
                  </div>
                  {/* No separate cards index exists — the manager below is
                      the full list, so there is no "View all" link. */}
                </div>
                <CardDescription>Manage your virtual payment cards</CardDescription>
              </CardHeader>
              <CardContent>
                <VirtualCardManager maxCards={3} />
              </CardContent>
            </Card>
          </div>
          )}

          {/* Payment Methods */}
          {canSee('paymentMethods') && (
          <div className="lg:col-span-1">
            <Card className="h-full">
              <CardHeader className="pb-3">
                <CardTitle className="text-lg">Payment Methods</CardTitle>
                <CardDescription>Your linked accounts</CardDescription>
              </CardHeader>
              <CardContent>
                <PaymentMethodList paymentMethods={paymentMethods} />
              </CardContent>
            </Card>
          </div>
          )}
        </div>
        )}
        
        {/* Recent Transactions */}
        <Card>
          <CardHeader className="pb-3">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Clock className="h-5 w-5 text-primary" />
                <CardTitle className="text-lg">Recent Activity</CardTitle>
              </div>
              <Button variant="link" size="sm" onClick={() => navigate('/transactions')} className="font-medium px-0">
                View all <ChevronRight className="h-4 w-4 ml-1" />
              </Button>
            </div>
          </CardHeader>
          <CardContent>
            <TransactionHistory limit={5} showFilters={false} embedded />
          </CardContent>
        </Card>
      </main>
    </div>
  );
};

export default Wallet;
