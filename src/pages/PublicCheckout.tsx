import { toUserFacingError } from "@/utils/userFacingError";
import { useState, useEffect, useRef } from 'react';
import { useParams, Link } from 'react-router';
import { supabase } from '@/integrations/supabase/client';
import { CheckoutSkeleton } from '@/components/ui/skeletons';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Separator } from '@/components/ui/separator';
import { CreditCard, Lock, CheckCircle, AlertCircle, Loader2, Receipt, Wallet, Bitcoin, Store, Zap, Smartphone, DollarSign } from 'lucide-react';
import BitcoinLinkPayment from '@/components/payments/BitcoinLinkPayment';
import MobileMoneyLinkPayment from '@/components/payments/MobileMoneyLinkPayment';
import StablecoinPayPanel from '@/components/payments/StablecoinPayPanel';
import { parseStablecoinCapability, type StablecoinCapability } from '@/services/stablecoinCheckout';
import { useToast } from '@/hooks/use-toast';
import { useInvalidateMoneyState } from '@/utils/moneyFreshness';
import { isSafeHttpUrl } from '@/utils/safeRedirect';
import {
  feeBreakdownForLink,
  resolveLinkAmount,
  validateLinkPayment,
  type LinkPaymentMethod,
} from '@/utils/paymentLinkSettlement';

interface PaymentLinkData {
  id: string;
  /** Link owner's user id (describe payload) — own-link guard. */
  user_id: string;
  title: string;
  description: string | null;
  amount: number | null;
  currency: string;
  status: string;
  account_id: string | null;
  /** Who funds the platform fee — the link's stored, seller-chosen
   *  value, enforced server-side at settlement. */
  fee_payer?: string;
  /** The platform's current link fee rate (%), for live breakdowns
   *  on any-amount links. */
  fee_rate_percent?: number | null;
  /** Server-computed fee picture for fixed-price links. */
  fee_amount?: number | null;
  buyer_total?: number | null;
  seller_receives?: number | null;
  /** Mobile money's fee picture (describe): who pays the 1%
   *  service charge, and the buyer total for fixed-price links.
   *  Null on any-amount links — the page computes it live from
   *  the same rule. */
  momo_fee_bearer?: "seller" | "buyer";
  momo_service_charge?: number | null;
  momo_buyer_total?: number | null;
  /** Return context for shop checkouts ("Return to store"). */
  redirect_url: string | null;
}

const PublicCheckout = () => {
  const { code } = useParams<{ code: string }>();
  const { toast } = useToast();
  const invalidateMoney = useInvalidateMoneyState();

  const [linkData, setLinkData] = useState<PaymentLinkData | null>(null);
  const [bitcoinAvailable, setBitcoinAvailable] = useState(false);
  const [bitcoinSelected, setBitcoinSelected] = useState(false);
  const [mobileMoneyAvailable, setMobileMoneyAvailable] = useState(false);
  const [momoSelected, setMomoSelected] = useState(false);
  /** Stablecoin (USDT/USDC) appears ONLY when describe advertises
   *  it — custodial USDT is disabled today, so no tile renders
   *  until the backend contract ships (Stream E). */
  const [stablecoinCapability, setStablecoinCapability] = useState<StablecoinCapability | null>(null);
  const [stableSelected, setStableSelected] = useState(false);
  /** Mobile-money buyers pay exactly the link amount (the rail's
   *  platform charge is billed to the seller separately), so the
   *  success screen must not show the wallet rail's fee breakdown. */
  const [momoPaid, setMomoPaid] = useState(false);
  /** Which Bitcoin rail the buyer picked at the method level —
   *  on-chain ("Bitcoin") or Lightning. The attempt component's tabs
   *  follow this choice. */
  const [bitcoinRail, setBitcoinRail] = useState<'onchain' | 'lightning'>('onchain');
  const [settlementAccountName, setSettlementAccountName] = useState<string | null>(null);
  const [payerId, setPayerId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [paymentMethod, setPaymentMethod] = useState<LinkPaymentMethod>('card');
  const [customAmount, setCustomAmount] = useState('');
  const [email, setEmail] = useState('');
  const [processing, setProcessing] = useState(false);
  const [success, setSuccess] = useState(false);
  const [receiptRef, setReceiptRef] = useState('');
  const [payErrorMsg, setPayErrorMsg] = useState<string | null>(null);

  // Fee-bearer display truth lives in feeBreakdownForLink (unit-pinned
  // with the describe contract): buyer-pays links get a price + fee =
  // total breakdown before paying; seller-pays links get null and the
  // page shows the single total, exactly as it always has.
  const feeBreakdownFor = (priceAmount: number) => feeBreakdownForLink(linkData, priceAmount);

  // One idempotency key per page session: if a pay attempt's response is
  // lost (network drop, timeout), retrying with the same key replays the
  // original settlement server-side instead of charging twice.
  const idempotencyKeyRef = useRef<string | null>(null);
  const getIdempotencyKey = () => {
    if (!idempotencyKeyRef.current) idempotencyKeyRef.current = crypto.randomUUID();
    return idempotencyKeyRef.current;
  };

  useEffect(() => {
    if (!code) { setError('Invalid payment link'); setLoading(false); return; }
    (async () => {
      // Load the link through the checkout function (service-role
      // side), NOT a direct payment_links select: under table RLS a
      // signed-in non-owner could not read the link at all (anon had
      // the public read; authenticated policies were owner-scoped), so
      // exactly the people wallet payment exists for — signed-in
      // third parties — were told "not found". The function also
      // serves the settlement account's name, which is owner-only
      // data under RLS.
      const { data: described, error: fnError } = await supabase.functions.invoke('payment-link-checkout', {
        body: { action: 'describe', link_code: code },
      });

      let failure: string | null = null;
      if (fnError) {
        // FunctionsHttpError carries the function's JSON on `context`;
        // its 404 message is the truthful one ("not found or no
        // longer active") — surface it instead of guessing.
        failure = 'Payment link not found or expired';
        const context = (fnError as { context?: Response }).context;
        if (context) {
          try {
            const payload = await context.clone().json();
            if (payload && typeof payload.error === 'string') failure = payload.error;
          } catch { /* keep the fallback message */ }
        }
      } else if (!described?.success || !described?.link) {
        failure = (typeof described?.error === 'string' && described.error) || 'Payment link not found or expired';
      }

      if (failure) {
        // The function's error strings are crafted today, but this is
        // a guest-facing surface: route them through the mapper so a
        // technical string can never be rendered raw (CEO rule).
        setError(toUserFacingError(failure, 'Payment link not found or expired'));
      } else {
        setLinkData(described.link as PaymentLinkData);
        setBitcoinAvailable(described.bitcoin_available === true);
        setMobileMoneyAvailable(described.mobile_money_available === true);
        setStablecoinCapability(parseStablecoinCapability(described.stablecoin));
        if (described.settlement_account_name) {
          setSettlementAccountName(described.settlement_account_name as string);
        }
      }
      setLoading(false);
    })();
  }, [code]);

  // Wallet payment is offered when the visitor is signed in. Guests
  // pay with Bitcoin — the only external rail connected today; the
  // unconnected methods (card / mobile money / bank) are not listed
  // at all, so they can never be clicked through to a failure.
  useEffect(() => {
    supabase.auth.getSession().then(({ data }) => {
      setPayerId(data.session?.user.id ?? null);
      // A signed-in payer's receipt email is already known — prefill
      // it instead of asking them to type it again.
      const knownEmail = data.session?.user.email;
      if (knownEmail) setEmail((current) => current || knownEmail);
    });
    const { data: sub } = supabase.auth.onAuthStateChange((_event, session) => {
      setPayerId(session?.user.id ?? null);
    });
    return () => sub.subscription.unsubscribe();
  }, []);

  useEffect(() => {
    if (payerId) {
      setPaymentMethod('wallet');
      setBitcoinSelected(false);
      setMomoSelected(false);
    }
  }, [payerId]);

  // A guest's only live way to pay is Bitcoin, so it is the guest
  // default the moment the link says the platform can receive it —
  // never the dead "Card" tile.
  useEffect(() => {
    if (bitcoinAvailable && !payerId) setBitcoinSelected(true);
  }, [bitcoinAvailable, payerId]);

  const handlePay = async () => {
    if (!linkData || !code) return;
    const amount = resolveLinkAmount(linkData, customAmount);
    const validationError = validateLinkPayment({
      link: linkData, amount, method: paymentMethod, payerId,
    });
    if (validationError) { toast({ title: validationError, variant: 'destructive' }); return; }
    if (!email) { toast({ title: 'Enter your email for your receipt', variant: 'destructive' }); return; }

    setProcessing(true);

    try {
      // Settle via the payment-link-checkout edge function: the money
      // lands in the LINK OWNER's wallet for this link's settlement
      // account (execute_payment_link_settlement, service-role side).
      // This page never writes balances or link counters itself.
      const { data: payResult, error: payError } = await supabase.functions.invoke('payment-link-checkout', {
        body: {
          link_code: code,
          amount,
          payment_method: paymentMethod,
          idempotency_key: getIdempotencyKey(),
          email,
        }
      });

      if (payError) {
        // FunctionsHttpError carries the function's JSON on `context`;
        // surface its real message (e.g. insufficient balance).
        let message = payError.message;
        const context = (payError as { context?: Response }).context;
        if (context) {
          try {
            const payload = await context.clone().json();
            if (payload && typeof payload.error === 'string') message = payload.error;
          } catch { /* keep the generic message */ }
        }
        throw new Error(message);
      }
      if (!payResult?.success) {
        throw new Error(payResult?.error || 'Payment could not be processed. No money was charged.');
      }

      // Settled: the payer's wallet was debited (and the owner's
      // credited). If the payer is signed in here, refresh the shared
      // balance/activity state so the rest of the app shows it.
      invalidateMoney();

      // Request a receipt (best effort — the payment is already
      // settled). Email receipts are not configured yet, so the
      // function answers not_configured and the copy below says
      // no email was sent.
      const txId = payResult?.transaction_id;
      if (txId) {
        await supabase.functions.invoke('send-receipt', {
          body: { transaction_id: txId, recipient_email: email, type: 'payment' }
        }).catch(() => { /* receipt failure never unmakes a payment */ });
        setReceiptRef(`RCP-${txId.slice(0, 8).toUpperCase()}`);
      }

      setSuccess(true);
    } catch (err: any) {
      // NEVER fake a successful payment. Show the error and let the user retry.
      console.error('PublicCheckout payment failed:', err);
      setPayErrorMsg(toUserFacingError(err, 'Payment could not be processed. No money was charged.'));
      toast({ title: 'Payment failed', description: 'No money was charged. Please try again.', variant: 'destructive' });
    } finally {
      setProcessing(false);
    }
  };

  if (loading) return (
    <div className="min-h-screen bg-background px-4 py-10">
      <CheckoutSkeleton />
    </div>
  );

  if (error) return (
    <div className="min-h-screen bg-background flex items-center justify-center p-4">
      <Card className="max-w-md w-full">
        <CardContent className="pt-6 text-center">
          <AlertCircle className="h-12 w-12 mx-auto text-destructive mb-4" />
          <h2 className="text-lg font-semibold mb-2">Payment Unavailable</h2>
          <p className="text-muted-foreground mb-6">{error}</p>
          <Button onClick={() => window.location.reload()} className="w-full">
            Try Again
          </Button>
        </CardContent>
      </Card>
    </div>
  );

  if (payErrorMsg) return (
    <div className="min-h-screen bg-background flex items-center justify-center p-4">
      <Card className="max-w-md w-full">
        <CardContent className="pt-8 pb-8 text-center space-y-4">
          <AlertCircle className="h-14 w-14 mx-auto text-destructive" />
          <h2 className="text-xl font-semibold">Payment Failed</h2>
          <p className="text-sm text-muted-foreground">{payErrorMsg}</p>
          <p className="text-sm font-medium text-foreground">No money was charged.</p>
          <Button onClick={() => setPayErrorMsg(null)} className="w-full">
            Try Again
          </Button>
        </CardContent>
      </Card>
    </div>
  );

  // Mobile money's own fee picture: in buyer mode the buyer pays
  // the product amount plus the 1% service charge and the seller
  // receives the full product amount; in seller mode the buyer pays
  // exactly the product amount. Fixed-price links carry the
  // server-computed breakdown from describe; any-amount links
  // compute it live from the same rule.
  const checkoutPrice = linkData?.amount || Number(customAmount) || 0;
  const momoFeeBearer = linkData?.momo_fee_bearer === "buyer" ? "buyer" : "seller";
  const momoServiceCharge =
    linkData?.momo_service_charge ??
    (momoFeeBearer === "buyer" ? Math.round(checkoutPrice * 0.01 * 100) / 100 : 0);
  const momoBuyerTotal =
    linkData?.momo_buyer_total ?? Math.round((checkoutPrice + momoServiceCharge) * 100) / 100;

  if (success) {
    const paidPrice = linkData?.amount || Number(customAmount) || 0;
    const paidBd = momoPaid ? null : feeBreakdownFor(paidPrice);
    return (
    <div className="min-h-screen bg-background flex items-center justify-center p-4">
      <Card className="max-w-md w-full">
        <CardContent className="pt-8 pb-8 text-center space-y-4">
          <CheckCircle className="h-14 w-14 mx-auto text-green-500" />
          <h2 className="text-xl font-semibold">Payment Successful!</h2>
          <div className="bg-muted rounded-lg p-4 space-y-2">
            <p className="text-2xl font-bold">{linkData?.currency} {(momoPaid ? momoBuyerTotal : (paidBd?.total ?? paidPrice)).toFixed(2)}</p>
            <p className="text-sm text-muted-foreground">to {linkData?.title}</p>
            {paidBd && (
              <p className="text-xs text-muted-foreground">
                {linkData?.currency} {paidBd.price.toFixed(2)} to the seller + {linkData?.currency} {paidBd.fee.toFixed(2)} platform fee
              </p>
            )}
            {momoPaid && momoServiceCharge > 0 && (
              <p className="text-xs text-muted-foreground">
                {linkData?.currency} {paidPrice.toFixed(2)} to the seller + {linkData?.currency} {momoServiceCharge.toFixed(2)} service charge
              </p>
            )}
          </div>
          {receiptRef && (
            <div className="flex items-center justify-center gap-2 text-sm text-muted-foreground">
              <Receipt className="h-4 w-4" />
              <span>Receipt: {receiptRef}</span>
            </div>
          )}
          <p className="text-sm text-muted-foreground">Keep your receipt reference above — email receipts aren't available yet, so no email has been sent to {email}.</p>
          {isSafeHttpUrl(linkData?.redirect_url) ? (
            <Button asChild className="w-full">
              <a href={linkData.redirect_url}>
                <Store className="mr-2 h-4 w-4" /> Return to store
              </a>
            </Button>
          ) : (
            <Button asChild variant="outline" className="w-full">
              <a href="/">Go to BMaGlass Pay</a>
            </Button>
          )}
        </CardContent>
      </Card>
    </div>
    );
  }

  const amount = linkData?.amount || Number(customAmount) || 0;
  // The wallet rail's buyer-fee breakdown must never be quoted for
  // mobile money — momo has its own fee picture (momoFeeBearer /
  // momoServiceCharge / momoBuyerTotal, computed above).
  const bd = momoSelected || stableSelected ? null : feeBreakdownFor(amount);
  const payTotal = bd?.total ?? amount;
  // Method tiles (CEO order 2026-10-26): for now this checkout takes
  // Bitcoin only — the fiat connections (direct mobile-money
  // connections, PayPal) are
  // not live yet. Bitcoin appears in BOTH its forms as first-class
  // choices, so a Lightning payer sees Lightning immediately instead
  // of opening a generic "Bitcoin" tile first. Card / mobile money /
  // bank are NOT listed at all (CEO directive 2026-10-30: unfinished
  // rails stop being shown rather than displayed as unavailable —
  // this supersedes the visible-but-disabled half of the
  // 2026-10-26 instruction; the "Bitcoin only for now" notice below
  // still sets the expectation). The BMaGlass Wallet tile is the
  // one internal rail and stays fully live for signed-in payers.
  // Bitcoin is listed FIRST (standing CEO rule, reaffirmed
  // 2026-10-28) — ahead of the wallet tile even for signed-in payers.
  const methods = [
    ...(bitcoinAvailable ? [
      { id: 'bitcoin' as const, icon: Bitcoin, label: 'Bitcoin', available: true },
      { id: 'lightning' as const, icon: Zap, label: 'Lightning', available: true },
    ] : []),
    ...(payerId ? [{ id: 'wallet' as const, icon: Wallet, label: 'BMaGlass Wallet', available: true }] : []),
    // Mobile money appears only when the SELLER has connected their
    // own mobile money account (describe says so) — an unconnected
    // method is never listed, per the same rule as card/bank.
    ...(mobileMoneyAvailable ? [{ id: 'mobile_money' as const, icon: Smartphone, label: 'Mobile Money', available: true }] : []),
    ...(stablecoinCapability ? [{ id: 'stablecoin' as const, icon: DollarSign, label: stablecoinCapability.assets.map(a => a.asset).join(' / '), available: true }] : []),
  ];

  return (
    <div className="min-h-screen bg-background flex items-center justify-center px-4 pt-4 pb-20">
      <div className="max-w-lg w-full space-y-6">
        <div className="text-center">
          <div className="w-10 h-10 rounded-lg bg-primary/10 flex items-center justify-center mx-auto mb-3">
            <CreditCard className="h-5 w-5 text-primary" />
          </div>
          <h1 className="text-xl font-bold text-foreground">BMaGlass<span className="text-primary">Pay</span></h1>
          <p className="text-sm text-muted-foreground mt-1">Secure Checkout</p>
        </div>

        <Card>
          <CardHeader>
            <CardTitle className="text-lg">{linkData?.title}</CardTitle>
            {linkData?.description && <p className="text-sm text-muted-foreground">{linkData.description}</p>}
            {settlementAccountName && (
              <p className="text-xs text-muted-foreground flex items-center gap-1.5 pt-1">
                <Wallet className="h-3.5 w-3.5" />
                Payments settle to: {settlementAccountName}
              </p>
            )}
          </CardHeader>
          <CardContent className="space-y-6">
            {linkData?.amount ? (
              bd ? (
                <div className="p-4 bg-muted rounded-lg space-y-2">
                  <div className="flex items-center justify-between text-sm">
                    <span className="text-muted-foreground">Price</span>
                    <span className="font-medium">{linkData.currency} {bd.price.toFixed(2)}</span>
                  </div>
                  <div className="flex items-center justify-between text-sm">
                    <span className="text-muted-foreground">Platform fee</span>
                    <span className="font-medium">{linkData.currency} {bd.fee.toFixed(2)}</span>
                  </div>
                  <Separator />
                  <div className="flex items-center justify-between">
                    <span className="text-sm font-medium">Total to pay</span>
                    <span className="text-2xl font-bold text-foreground">{linkData.currency} {bd.total.toFixed(2)}</span>
                  </div>
                  <p className="text-xs text-muted-foreground">The seller receives the full {linkData.currency} {bd.price.toFixed(2)} — the platform fee is added on top for you.</p>
                </div>
              ) : (
                <div className="text-center p-4 bg-muted rounded-lg">
                  <p className="text-sm text-muted-foreground">Amount Due</p>
                  <p className="text-3xl font-bold text-foreground">{linkData.currency} {linkData.amount.toFixed(2)}</p>
                </div>
              )
            ) : (
              <div className="space-y-3">
                <div>
                  <Label>Amount ({linkData?.currency})</Label>
                  <Input type="number" placeholder="0.00" value={customAmount} onChange={e => setCustomAmount(e.target.value)} />
                </div>
                {bd && (
                  <div className="p-4 bg-muted rounded-lg space-y-2">
                    <div className="flex items-center justify-between text-sm">
                      <span className="text-muted-foreground">Price</span>
                      <span className="font-medium">{linkData?.currency} {bd.price.toFixed(2)}</span>
                    </div>
                    <div className="flex items-center justify-between text-sm">
                      <span className="text-muted-foreground">Platform fee</span>
                      <span className="font-medium">{linkData?.currency} {bd.fee.toFixed(2)}</span>
                    </div>
                    <Separator />
                    <div className="flex items-center justify-between">
                      <span className="text-sm font-medium">Total to pay</span>
                      <span className="text-xl font-bold text-foreground">{linkData?.currency} {bd.total.toFixed(2)}</span>
                    </div>
                  </div>
                )}
              </div>
            )}

            {!bitcoinSelected && methods.length > 0 && (
              <div>
                <Label>Email Address</Label>
                <Input type="email" placeholder="you@example.com" value={email} onChange={e => setEmail(e.target.value)} />
              </div>
            )}

            <Separator />

            <div className="space-y-3">
              <Label>Payment Method</Label>
              {methods.length === 0 ? (
                <div className="flex gap-3 rounded-lg border border-border bg-muted/50 p-3 text-sm">
                  <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
                  <p>
                    <span className="font-medium">No way to pay is available for this link right now.</span>
                    {' '}Bitcoin payments are temporarily unavailable, and no other payment
                    method has been set up for this checkout yet. Please try again later, or
                    contact the seller for another way to pay.
                  </p>
                </div>
              ) : (
              <>
              {!payerId && !mobileMoneyAvailable && !stablecoinCapability && (
                <div className="flex gap-3 rounded-lg border border-primary/30 bg-primary/5 p-3 text-sm">
                  <Bitcoin className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
                  <p>
                    <span className="font-medium">For now, this checkout takes Bitcoin only</span>
                    {' '}— pay on-chain or with Lightning, straight from your own wallet.
                    Card and mobile money are coming later.
                  </p>
                </div>
              )}
              <div className={`grid gap-2 ${methods.length >= 5 ? 'grid-cols-5' : methods.length > 3 ? 'grid-cols-4' : 'grid-cols-3'}`}>
                {methods.map(m => {
                  const selected =
                    m.id === 'bitcoin' ? bitcoinSelected && bitcoinRail === 'onchain'
                    : m.id === 'lightning' ? bitcoinSelected && bitcoinRail === 'lightning'
                    : m.id === 'mobile_money' ? momoSelected
                    : m.id === 'stablecoin' ? stableSelected
                    : !bitcoinSelected && !momoSelected && !stableSelected && paymentMethod === m.id;
                  return (
                    <button
                      key={m.id}
                      disabled={!m.available}
                      onClick={() => {
                        if (m.id === 'bitcoin') {
                          setBitcoinRail('onchain');
                          setBitcoinSelected(true);
                          setMomoSelected(false);
                          setStableSelected(false);
                        } else if (m.id === 'lightning') {
                          setBitcoinRail('lightning');
                          setBitcoinSelected(true);
                          setMomoSelected(false);
                          setStableSelected(false);
                        } else if (m.id === 'mobile_money') {
                          setBitcoinSelected(false);
                          setMomoSelected(true);
                          setStableSelected(false);
                        } else if (m.id === 'stablecoin') {
                          setBitcoinSelected(false);
                          setMomoSelected(false);
                          setStableSelected(true);
                        } else {
                          setBitcoinSelected(false);
                          setMomoSelected(false);
                          setStableSelected(false);
                          setPaymentMethod(m.id);
                        }
                      }}
                      className={`flex flex-col items-center gap-1.5 p-3 rounded-lg border transition-colors ${
                        !m.available
                          ? 'border-border opacity-50 cursor-not-allowed'
                          : selected ? 'border-primary bg-primary/5' : 'border-border hover:bg-muted'
                      }`}
                    >
                      <m.icon className={`h-5 w-5 ${selected ? 'text-primary' : 'text-muted-foreground'}`} />
                      <span className="text-xs font-medium">{m.label}</span>
                    </button>
                  );
                })}
              </div>
              {!payerId && (
                <p className="text-xs text-muted-foreground">
                  Have a BMaGlass account?{' '}
                  <Link to="/login" className="text-primary underline underline-offset-2">Sign in</Link>{' '}
                  to pay instantly from your wallet balance.
                </p>
              )}
              </>
              )}
            </div>

            {!bitcoinSelected && !momoSelected && !stableSelected && paymentMethod === 'wallet' && (
              <div className="p-3 bg-muted rounded-lg text-sm text-muted-foreground">
                {bd
                  ? <>{linkData?.currency} {bd.total.toFixed(2)} will be taken from your BMaGlass wallet balance — {linkData?.currency} {bd.price.toFixed(2)} to the seller plus the {linkData?.currency} {bd.fee.toFixed(2)} platform fee.</>
                  : <>The amount will be taken from your BMaGlass wallet balance ({linkData?.currency}) and paid to the seller immediately.</>}
              </div>
            )}

            {/* Card / mobile money / bank carry no explainer any more:
                their tiles are disabled above with a "Not available
                yet" label, so there is no selection state to explain
                and no Pay button that could reach a failure. */}

            {!bitcoinSelected && !momoSelected && !stableSelected && paymentMethod === 'wallet' && (
              <Button onClick={handlePay} disabled={processing} className="w-full h-12 text-base">
                {processing ? <Loader2 className="h-4 w-4 animate-spin mr-2" /> : <Lock className="h-4 w-4 mr-2" />}
                {processing ? 'Processing...' : `Pay ${linkData?.currency} ${payTotal.toFixed(2)}`}
              </Button>
            )}

            {momoSelected && (
              linkData.amount == null && !(Number(customAmount) > 0) ? (
                <div className="p-3 bg-muted rounded-lg text-sm text-muted-foreground">
                  Enter the amount above first — you'll approve exactly that amount on your phone.
                </div>
              ) : (
                <MobileMoneyLinkPayment
                  linkCode={code!}
                  amount={linkData.amount == null ? Number(customAmount) : linkData.amount}
                  currency={linkData.currency}
                  email={email || undefined}
                  feeBearer={momoFeeBearer}
                  serviceCharge={momoServiceCharge}
                  buyerTotal={momoBuyerTotal}
                  onPaid={(txId) => {
                    if (txId) setReceiptRef(`RCP-${txId.slice(0, 8).toUpperCase()}`);
                    setMomoPaid(true);
                    invalidateMoney();
                    setSuccess(true);
                  }}
                />
              )
            )}

            {stableSelected && stablecoinCapability && (
              linkData.amount == null && !(Number(customAmount) > 0) ? (
                <div className="p-3 bg-muted rounded-lg text-sm text-muted-foreground">
                  Enter the amount above first — your stablecoin quote is locked to it.
                </div>
              ) : (
                <StablecoinPayPanel
                  linkCode={code!}
                  capability={stablecoinCapability}
                  amount={linkData.amount == null ? Number(customAmount) : null}
                  email={email || undefined}
                  onPaid={(intent) => {
                    setReceiptRef(`RCP-${intent.id.slice(0, 8).toUpperCase()}`);
                    invalidateMoney();
                    setSuccess(true);
                  }}
                />
              )
            )}

            {bitcoinSelected && (
              linkData.amount == null && !(Number(customAmount) > 0) ? (
                <div className="p-3 bg-muted rounded-lg text-sm text-muted-foreground">
                  Enter the amount above first — your Bitcoin quote is locked to it for 60 minutes.
                </div>
              ) : (
                <BitcoinLinkPayment
                  linkCode={code!}
                  amount={linkData.amount == null ? Number(customAmount) : null}
                  currency={linkData.currency}
                  redirectUrl={isSafeHttpUrl(linkData.redirect_url) ? linkData.redirect_url : null}
                  initialRail={bitcoinRail}
                />
              )
            )}

            <div className="flex items-center justify-center gap-2 text-xs text-muted-foreground">
              <Lock className="h-3 w-3" />
              <span>Secured by BMaGlassPay · 256-bit SSL encryption</span>
            </div>
          </CardContent>
        </Card>
      </div>
    </div>
  );
};

export default PublicCheckout;
