import { useEffect, useMemo, useRef, useState } from "react";
import { ScopeBadge } from "@/components/ScopeBadge";
import { useNavigate, useSearchParams } from "react-router";
import Header from "@/components/Header";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { SkeletonListRows } from "@/components/ui/skeletons";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useBitcoinWallet } from "@/hooks/useBitcoinWallet";
import { useRecoveringRetry } from "@/hooks/useRecoveringRetry";
import PageErrorState from "@/components/PageErrorState";
import { isAuthFailure } from "@/lib/authFailure";
import { useInvalidateMoneyState } from "@/utils/moneyFreshness";
import { resolveEdgeFunctionError } from "@/utils/edgeFunctionError";
import { interpretOnchainSendResponse } from "@/utils/btcSend";
import { useMultiCurrencyWallets } from "@/hooks/useMultiCurrency";
import { formatBitcoinAmount, formatCurrency } from "@/lib/utils";
import { formatBtcRowAmount, friendlyTxStatus } from "@/lib/btcHistory";
import { toUserFacingError } from "@/utils/userFacingError";
import { useToast } from "@/hooks/use-toast";
import { supabase } from "@/integrations/supabase/client";
import QRCode from "qrcode.react";
import { Copy, QrCode, Zap, Loader2, Send, ArrowLeftRight, KeyRound, ArrowUpRight, ArrowDownLeft, Bitcoin, CreditCard } from "lucide-react";
import { useMoonpay } from "@/hooks/useMoonpay";
import { useFeatureVisibility } from "@/hooks/useFeatureVisibility";
import { MOONPAY_COMING_SOON_COPY, MOONPAY_COMING_SOON_LABEL } from "@/config/moonpay";
import { LightningSend } from "@/components/bitcoin/LightningSend";
import { authorizeSend } from "@/lib/sendSafety";
import { LnurlSend } from "@/components/bitcoin/LnurlSend";
import { QrScanButton } from "@/components/QrScanButton";
import {
  classifySendInput,
  type LnurlIntent,
  type UnifiedSendInput,
} from "@/lib/unifiedSendInput";

const satsToBtc = (sats?: number) => (sats ? sats / 100_000_000 : 0);

function OnchainDeposit({ onDone }: { onDone: () => void }) {
  const { toast } = useToast();
  const [address, setAddress] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const getAddress = async () => {
    setLoading(true);
    try {
      // Uses the existing btc-onchain function (receive action) —
      // derives from BTC_XPUB via the live watch-only setup.
      const { data, error } = await supabase.functions.invoke("btc-onchain", {
        body: { action: "receive" },
      });
      if (error) throw error;
      setAddress(data.address);
    } catch (e: any) {
      toast({ title: "Failed to generate address", description: await resolveEdgeFunctionError(e, "Could not generate a deposit address. Please try again."), variant: "destructive" });
    } finally {
      setLoading(false);
    }
  };

  const copy = () => {
    if (address) {
      navigator.clipboard.writeText(address);
      toast({ title: "Address copied" });
    }
  };

  return (
    <div className="space-y-4">
      <p className="text-sm text-muted-foreground">
        Send BTC to your unique deposit address. Funds appear after 2 confirmations
        for deposits under 500,000 sats, and 3 confirmations for larger deposits
        (usually about 20–30 minutes).
      </p>
      {!address ? (
        <Button onClick={getAddress} disabled={loading} className="w-full">
          {loading ? <Loader2 className="h-4 w-4 animate-spin mr-2" /> : <QrCode className="h-4 w-4 mr-2" />}
          Generate deposit address
        </Button>
      ) : (
        <div className="space-y-3">
          <div className="flex justify-center">
            <div className="rounded bg-white p-3">
              <QRCode value={`bitcoin:${address}`} size={180} />
            </div>
          </div>
          <div className="p-3 rounded-lg bg-muted font-mono text-xs break-all">{address}</div>
          <div className="flex gap-2">
            <Button variant="outline" onClick={copy} className="flex-1">
              <Copy className="h-4 w-4 mr-2" /> Copy
            </Button>
            <Button variant="outline" onClick={getAddress} disabled={loading} className="flex-1">
              New address
            </Button>
          </div>
          <Button onClick={onDone} className="w-full">Done</Button>
        </div>
      )}
    </div>
  );
}

const LIGHTNING_UNAVAILABLE_MESSAGE =
  "Lightning deposits are not available yet — please use an on-chain Bitcoin deposit for now.";

function LightningDeposit({ onDone, onUseOnchain }: { onDone: () => void; onUseOnchain: () => void }) {
  const { toast } = useToast();
  const [sats, setSats] = useState(10000);
  const [invoice, setInvoice] = useState<{ bolt11: string; payment_id: string } | null>(null);
  const [loading, setLoading] = useState(false);
  const [checking, setChecking] = useState(false);
  // Set when the backend answers with its designed not-configured /
  // unavailable 503: the panel then renders the honest unavailable
  // state (no error box) and routes to the on-chain tab instead.
  const [unavailable, setUnavailable] = useState(false);
  // Persistent in-dialog error: a transient toast alone left users
  // staring at an unchanged form with no explanation when invoice
  // creation failed (live QA, 2026-10-22 — the failure was invisible).
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const invoiceRef = useRef<{ bolt11: string; payment_id: string } | null>(null);
  invoiceRef.current = invoice;

  const create = async () => {
    setLoading(true);
    setErrorMsg(null);
    try {
      const { data, error } = await supabase.functions.invoke("lightning-service", {
        body: { action: "create_invoice", amount_sats: sats },
      });
      if (error) throw error;
      // A 2xx with an incomplete payload is still a failure — never
      // treat it as a created invoice.
      if (!data?.bolt11 || !data?.payment_id) {
        throw new Error(LIGHTNING_UNAVAILABLE_MESSAGE);
      }
      setInvoice(data);
    } catch (e: any) {
      const msg = await resolveEdgeFunctionError(e, "Could not create a Lightning invoice. Please try again.");
      // The designed 503 copy (not configured / provider unavailable)
      // is a deployment state, not a user error: show the honest
      // unavailable panel rather than an error box.
      if (msg.includes("Lightning deposits are not available yet")) {
        setUnavailable(true);
        return;
      }
      setErrorMsg(msg);
      toast({ title: "Failed to create invoice", description: msg, variant: "destructive" });
    } finally {
      setLoading(false);
    }
  };

  // One status check against the open invoice. Returns the status so
  // the auto-poller can stop itself; manual checks toast the outcome.
  const checkPaid = async (manual: boolean): Promise<string | null> => {
    const inv = invoiceRef.current;
    if (!inv) return null;
    if (manual) setChecking(true);
    try {
      const { data, error } = await supabase.functions.invoke("lightning-service", {
        body: { action: "check_status", breez_invoice_id: inv.payment_id },
      });
      if (error) throw error;
      if (data.status === "paid") {
        toast({ title: "Payment received!" });
        onDone();
        return "paid";
      }
      if (data.status === "expired") {
        setInvoice(null);
        setErrorMsg("That Lightning invoice expired before it was paid — create a new one to try again.");
        return "expired";
      }
      if (manual) {
        toast({ title: "Still pending", description: "The invoice hasn't been paid yet." });
      }
      return "pending";
    } catch (e: any) {
      if (manual) {
        toast({ title: "Check failed", description: await resolveEdgeFunctionError(e, "Could not check the payment status. Please try again."), variant: "destructive" });
      }
      return null;
    } finally {
      if (manual) setChecking(false);
    }
  };

  // Auto-poll every 5s while an unpaid invoice is open in the dialog;
  // stops on paid/expired and cleans up on unmount / tab switch (the
  // tab content unmounts) / invoice reset.
  useEffect(() => {
    if (!invoice) return;
    let stopped = false;
    const id = setInterval(async () => {
      const status = await checkPaid(false);
      if (stopped || status === "paid" || status === "expired") {
        clearInterval(id);
      }
    }, 5000);
    return () => {
      stopped = true;
      clearInterval(id);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [invoice]);

  const copy = () => {
    if (invoice) {
      navigator.clipboard.writeText(invoice.bolt11);
      toast({ title: "Invoice copied" });
    }
  };

  if (unavailable) {
    return (
      <div className="space-y-4">
        <div className="rounded-lg border border-border bg-muted/50 p-3">
          <p className="text-sm flex items-start gap-2">
            <Zap className="h-4 w-4 mt-0.5 shrink-0" />
            {LIGHTNING_UNAVAILABLE_MESSAGE}
          </p>
        </div>
        <Button onClick={onUseOnchain} className="w-full">
          Use on-chain deposit
        </Button>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <p className="text-sm text-muted-foreground">
        Instant Lightning deposits — no waiting for confirmations.
      </p>
      {!invoice ? (
        <>
          {errorMsg && (
            <div className="rounded-lg border border-destructive/50 bg-destructive/10 p-3 text-sm text-destructive">
              {errorMsg}
            </div>
          )}
          <div className="grid gap-2">
            <Label htmlFor="sats">Amount (sats)</Label>
            <Input id="sats" type="number" min={1} value={sats} onChange={(e) => setSats(Number(e.target.value))} />
          </div>
          <Button onClick={create} disabled={loading} className="w-full">
            {loading ? <Loader2 className="h-4 w-4 animate-spin mr-2" /> : <Zap className="h-4 w-4 mr-2" />}
            Create Lightning invoice
          </Button>
        </>
      ) : (
        <div className="space-y-3">
          <div className="flex justify-center">
            <div className="rounded bg-white p-3">
              <QRCode value={invoice.bolt11} size={180} />
            </div>
          </div>
          <div className="p-3 rounded-lg bg-muted font-mono text-xs break-all max-h-32 overflow-y-auto">
            {invoice.bolt11}
          </div>
          <div className="flex gap-2">
            <Button variant="outline" onClick={copy} className="flex-1">
              <Copy className="h-4 w-4 mr-2" /> Copy
            </Button>
            <Button onClick={() => void checkPaid(true)} disabled={checking} className="flex-1">
              {checking ? <Loader2 className="h-4 w-4 animate-spin mr-2" /> : null}
              I've paid
            </Button>
          </div>
          <p className="text-xs text-muted-foreground text-center">
            Checking for your payment automatically every few seconds…
          </p>
        </div>
      )}
    </div>
  );
}

/**
 * Unified routing (close-out B1) + LNURL actions (close-out B2): a
 * pasted or scanned Lightning address / LNURL classifies as a typed
 * LNURL intent, surfaced here through the onLnurlIntent callback the
 * send forms call, and handed to the LnurlSend flow — which resolves
 * the destination and pays (or claims a withdraw) through the
 * lightning-service lnurl_* actions: reserve-first, settlement only
 * by read-back, exactly the reviewed amount.
 */
function LnurlIntentPanel({
  intent,
  onBack,
  onDone,
}: {
  intent: LnurlIntent;
  onBack: () => void;
  onDone: () => void;
}) {
  const destination =
    intent.type === "lightningAddress" ? intent.address : intent.lnurl;
  return (
    <div className="space-y-4">
      <LnurlSend
        intent={{ kind: intent.type, destination }}
        onDone={onDone}
      />
      <Button variant="outline" className="w-full" onClick={onBack}>
        Back to send
      </Button>
    </div>
  );
}

function SendOnchain({
  onDone,
  onClose,
  initialDestination,
  onRouteBolt11,
  onLnurlIntent,
}: {
  onDone: () => void;
  /** Closes the Send dialog (the result panels' Done button). */
  onClose?: () => void;
  /** Unified routing: an address handed over from the Lightning tab. */
  initialDestination?: { address: string; amountSats?: number; key: number } | null;
  /** Called when the entered destination is a Lightning invoice. */
  onRouteBolt11?: (invoice: string) => void;
  /** Called when the entered destination is an LNURL intent. */
  onLnurlIntent?: (intent: LnurlIntent) => void;
}) {
  const { toast } = useToast();
  const invalidateMoney = useInvalidateMoneyState();
  const [address, setAddress] = useState("");
  const [sats, setSats] = useState("");
  const [sending, setSending] = useState(false);
  // One idempotency key per send intent: a retried click can never
  // broadcast twice. Reset only after a completed send.
  const [idemKey, setIdemKey] = useState(() => crypto.randomUUID());
  // Send-safety gate (20261260): allowlist + authenticator step-up.
  const [stepUpCode, setStepUpCode] = useState("");
  const [stepUpNeeded, setStepUpNeeded] = useState(false);
  const [result, setResult] = useState<
    | { kind: "broadcast"; txid: string; fee_sats: number }
    | { kind: "verifying"; txid: string | null; message: string }
    | { kind: "queued"; deadline: string | null; reservedFeeSats: number }
    | { kind: "awaiting"; message: string }
    | null
  >(null);
  // Protection P3: a live, read-only fee estimate for the entered
  // amount (btc-onchain estimate_send — the same rate + coin
  // selection the send reserves at). Shown before confirming; the
  // EXACT fee is only fixed when the withdrawal broadcasts.
  const [feeEstimate, setFeeEstimate] = useState<
    | { kind: "ok"; feeSats: number; rateSatVb: number }
    | { kind: "insufficient" }
    | null
  >(null);
  // P4 withdrawal batching: the send can ride the next low-fee batch
  // (default) or go out instantly on the solo path. The estimate
  // response carries the live batch policy; when batching is off
  // server-side the choice is hidden and Instant is used.
  const [sendMethod, setSendMethod] = useState<"batch" | "instant">("batch");
  const [batchInfo, setBatchInfo] = useState<{ enabled: boolean; maxWaitHours: number } | null>(null);
  const batchAvailable = batchInfo?.enabled !== false;
  const effectiveMethod = batchAvailable ? sendMethod : "instant";
  const maxWaitHours = batchInfo?.maxWaitHours ?? 6;

  // Unified routing: a destination handed over from the Lightning
  // tab (or a BIP21 link's address) pre-fills this form — the user
  // still checks it and taps Send themselves.
  useEffect(() => {
    if (!initialDestination) return;
    setAddress(initialDestination.address);
    if (initialDestination.amountSats !== undefined) {
      setSats(String(initialDestination.amountSats));
    }
  }, [initialDestination]);

  useEffect(() => {
    const addr = address.trim();
    const amt = Number(sats);
    if (!addr || !Number.isInteger(amt) || amt <= 0) {
      setFeeEstimate(null);
      return;
    }
    let cancelled = false;
    const t = setTimeout(async () => {
      try {
        const { data, error } = await supabase.functions.invoke("btc-onchain", {
          body: { action: "estimate_send", to_address: addr, amount_sats: amt },
        });
        if (cancelled) return;
        if (error || !data?.estimate_available) {
          setFeeEstimate(null);
          return;
        }
        if (typeof data.batch_enabled === "boolean") {
          setBatchInfo({
            enabled: data.batch_enabled,
            maxWaitHours: Number(data.batch_max_wait_hours) || 6,
          });
        }
        if (data.sufficient) {
          setFeeEstimate({
            kind: "ok",
            feeSats: Number(data.estimated_fee_sats),
            rateSatVb: Number(data.fee_rate_sat_vb),
          });
        } else {
          setFeeEstimate({ kind: "insufficient" });
        }
      } catch {
        if (!cancelled) setFeeEstimate(null);
      }
    }, 600);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [address, sats]);

  /**
   * Unified routing (close-out B1): this form accepts ANY Bitcoin
   * destination — typed, pasted, or scanned. The shared classifier
   * decides what it is: an on-chain address (or a BIP21 link) fills
   * this form; a Lightning invoice routes to the Lightning tab with
   * the invoice filled in; a Lightning address / LNURL surfaces as
   * a typed intent; anything else answers with the classifier's
   * plain-language reason. Nothing here ever sends on its own — the
   * user still checks the filled form and taps Send.
   */
  const handleScanned = (raw: string) => {
    const payload = classifySendInput(raw);
    if (payload.kind === "onchain") {
      setAddress(payload.destination);
      if (payload.amountSats !== undefined) {
        setSats(String(payload.amountSats));
      }
      toast({
        title: "Address filled in from the QR code",
        description: "Check it carefully before sending — scans fill the form, they never send.",
      });
      return;
    }
    routeOtherDestination(payload);
  };

  /** Route a non-on-chain classification to where it belongs. */
  const routeOtherDestination = (payload: UnifiedSendInput) => {
    if (payload.kind === "bolt11") {
      if (payload.expired) {
        toast({
          title: "This invoice has expired",
          description:
            "Lightning invoices are only valid for a short time — ask the sender for a new one and paste that instead. Nothing was sent.",
          variant: "destructive",
        });
        return;
      }
      if (onRouteBolt11) {
        onRouteBolt11(payload.destination);
        toast({
          title: "That's a Lightning invoice",
          description:
            "We've opened the Lightning tab with it filled in — check the amount there before paying.",
        });
      }
      return;
    }
    if (payload.kind === "lightningAddress" || payload.kind === "lnurl") {
      if (onLnurlIntent) onLnurlIntent(payload.intent);
      return;
    }
    if (payload.kind === "invalid") {
      toast({
        title: "Couldn't use that destination",
        description: payload.reason,
        variant: "destructive",
      });
    }
  };

  /**
   * Paste routing: a plain address pastes as-is, but a BIP21 link,
   * an invoice, or an LNURL landing in this field is classified and
   * routed instead of being pasted into a field it can never work in.
   */
  const handlePaste = (e: React.ClipboardEvent<HTMLInputElement>) => {
    const text = e.clipboardData.getData("text");
    if (!text.trim()) return;
    const payload = classifySendInput(text);
    if (payload.kind === "onchain" && !payload.viaBip21) return;
    e.preventDefault();
    if (payload.kind === "onchain") {
      setAddress(payload.destination);
      if (payload.amountSats !== undefined) {
        setSats(String(payload.amountSats));
      }
      toast({
        title: "Bitcoin payment link read",
        description:
          "We filled in the address from the link — check it carefully before sending.",
      });
      return;
    }
    routeOtherDestination(payload);
  };

  /**
   * Send guard: whatever sits in the destination field when Send is
   * tapped is classified first — a destination that belongs
   * somewhere else routes there instead of being sent on-chain.
   */
  const destinationReady = (): boolean => {
    const payload = classifySendInput(address);
    if (payload.kind === "onchain") {
      if (payload.viaBip21) {
        setAddress(payload.destination);
        if (payload.amountSats !== undefined && !sats) {
          setSats(String(payload.amountSats));
        }
      }
      return true;
    }
    routeOtherDestination(payload);
    return false;
  };

  /**
   * Send-safety gate (migration 20261260): runs BEFORE the send is
   * attempted. The server re-checks everything and a trigger on
   * btc_withdrawals is the hard backstop; this call exists so the
   * user gets the specific, plain-language reason (allowlist,
   * cooling-off, authenticator step-up) instead of a failed send.
   * Returns true when the send may proceed.
   */
  const passSendSafetyGate = async (): Promise<boolean> => {
    const res = await authorizeSend(
      address.trim(),
      Number(sats),
      stepUpCode.trim() || null,
    );
    if (res.ok) {
      setStepUpNeeded(false);
      setStepUpCode("");
      return true;
    }
    if (res.code === "STEP_UP_REQUIRED") {
      setStepUpNeeded(true);
      toast({
        title: "One more check",
        description:
          res.message ??
          "Enter your authenticator code to confirm this withdrawal.",
      });
      return false;
    }
    toast({
      title: "Withdrawal stopped",
      description: res.message ?? "This withdrawal was stopped by a safety check.",
      variant: "destructive",
    });
    return false;
  };

  const send = async () => {
    if (!destinationReady()) return;
    if (!(await passSendSafetyGate())) return;
    setSending(true);
    try {
      const { data, error } = await supabase.functions.invoke("btc-onchain", {
        body: {
          action: "send",
          to_address: address.trim(),
          amount_sats: Number(sats),
          idempotency_key: idemKey,
        },
      });
      if (error) throw error;
      // A 2xx is not always a broadcast: btc-onchain answers 202 with
      // status "verifying" (and no fee_sats) when the broadcast outcome
      // is ambiguous — the withdrawal stays reserved server-side and
      // must NOT be retried. Route every response through the
      // interpreter rather than assuming success fields exist.
      const outcome = interpretOnchainSendResponse(data);
      if (outcome.kind === "awaiting") {
        // Queued behind a cross-rail bridge (migration 20261251):
        // the sats are reserved and the send completes on its own —
        // or is refunded in full. Idempotency key NOT rotated.
        setResult({ kind: "awaiting", message: outcome.message });
        toast({ title: "Payment being prepared", description: outcome.message });
        invalidateMoney();
        onDone();
        return;
      }
      if (outcome.kind === "verifying") {
        setResult({ kind: "verifying", txid: outcome.txid, message: outcome.message });
        toast({ title: "Withdrawal being verified", description: outcome.message });
        // Funds are now held in the reserved row: refresh shared money
        // state so balances reflect the hold. The idempotency key is
        // deliberately NOT rotated — this send must not be repeated.
        invalidateMoney();
        onDone();
        return;
      }
      if (outcome.kind !== "broadcast") {
        toast({
          title: "Withdrawal status unclear",
          description: "We couldn't confirm the result of this withdrawal. Please check your recent activity before trying again.",
          variant: "destructive",
        });
        return;
      }
      setResult({ kind: "broadcast", txid: outcome.txid, fee_sats: outcome.feeSats });
      toast({ title: "Withdrawal broadcast", description: `Fee: ${outcome.feeSats.toLocaleString()} sats` });
      setIdemKey(crypto.randomUUID());
      // The withdrawal wrote ledger rows: refresh shared money state
      // so the Wallet page / Dashboard activity reflects it.
      invalidateMoney();
      onDone();
    } catch (e: any) {
      toast({ title: "Withdrawal failed", description: await resolveEdgeFunctionError(e, "The withdrawal could not be completed."), variant: "destructive" });
    } finally {
      setSending(false);
    }
  };

  /**
   * P4: queue into the low-fee batch instead of broadcasting now.
   * The server reserves the amount plus the solo fee estimate shown
   * above — that reserved fee is the most this withdrawal can ever
   * cost; whatever the batch doesn't use comes back at broadcast.
   */
  const queue = async () => {
    if (!destinationReady()) return;
    if (!(await passSendSafetyGate())) return;
    setSending(true);
    try {
      const { data, error } = await supabase.functions.invoke("btc-onchain", {
        body: {
          action: "queue_send",
          to_address: address.trim(),
          amount_sats: Number(sats),
          idempotency_key: idemKey,
        },
      });
      if (error) throw error;
      if (data?.status === "awaiting_rebalance") {
        // Queued behind a cross-rail bridge instead of the batch:
        // same promise — it completes on its own or refunds in full.
        setResult({
          kind: "awaiting",
          message: typeof data?.message === "string" && data.message
            ? toUserFacingError(data.message, "Your payment is being prepared — we're moving funds between our wallets so it can go through. This usually takes under an hour.")
            : "Your payment is being prepared — we're moving funds between our wallets so it can go through. This usually takes under an hour.",
        });
        toast({ title: "Payment being prepared", description: "We're moving funds between our wallets so it can go through." });
        invalidateMoney();
        onDone();
        return;
      }
      setResult({
        kind: "queued",
        deadline: data?.batch_deadline ?? null,
        reservedFeeSats: Number(data?.reserved_fee_sats ?? 0),
      });
      toast({
        title: "Withdrawal queued",
        description: "It will go out in the next low-fee batch — you can cancel it any time before it sends.",
      });
      setIdemKey(crypto.randomUUID());
      invalidateMoney();
      onDone();
    } catch (e: any) {
      toast({ title: "Could not queue the withdrawal", description: await resolveEdgeFunctionError(e, "The withdrawal could not be queued."), variant: "destructive" });
    } finally {
      setSending(false);
    }
  };

  if (result) {
    if (result.kind === "queued") {
      return (
        <div className="space-y-3">
          <p className="text-sm font-medium">Your withdrawal is queued for the next low-fee batch</p>
          <p className="text-sm text-muted-foreground">
            {Number(sats).toLocaleString()} sats will be sent to {address.trim()} in the next
            low-fee window{result.deadline
              ? <> — and always by <span className="font-medium text-foreground">{new Date(result.deadline).toLocaleString()}</span></>
              : ""}.
          </p>
          <p className="text-sm text-muted-foreground">
            We reserved a network fee of up to {result.reservedFeeSats.toLocaleString()} sats —
            you will only pay your share of the batch's actual fee, and the rest comes
            straight back to your balance when the batch sends.
          </p>
          <p className="text-sm text-muted-foreground">
            Changed your mind? You can cancel it from your Bitcoin wallet for a full
            refund any time before it sends.
          </p>
          <Button onClick={() => { setResult(null); onClose?.(); }} className="w-full">Done</Button>
        </div>
      );
    }
    if (result.kind === "awaiting") {
      return (
        <div className="space-y-3">
          <p className="text-sm font-medium">Your payment is being prepared</p>
          <p className="text-sm text-muted-foreground">{result.message}</p>
          <p className="text-sm text-muted-foreground">
            {Number(sats).toLocaleString()} sats to {address.trim()} — the amount is
            reserved from your balance while this completes. If it can't go through in
            time, the full amount comes straight back to your balance. You don't need
            to do anything, and you don't need to send it again.
          </p>
          <Button onClick={() => { setResult(null); onClose?.(); }} className="w-full">Done</Button>
        </div>
      );
    }
    if (result.kind === "verifying") {
      return (
        <div className="space-y-3">
          <p className="text-sm font-medium">Your withdrawal is being verified</p>
          <p className="text-sm text-muted-foreground">{result.message}</p>
          {result.txid && (
            <div className="p-3 rounded-lg bg-muted font-mono text-xs break-all">{result.txid}</div>
          )}
          <p className="text-sm text-muted-foreground">
            Your Bitcoin is held safely while this is checked — please do not send it again.
          </p>
          <Button onClick={() => { setResult(null); onClose?.(); }} className="w-full">Done</Button>
        </div>
      );
    }
    return (
      <div className="space-y-3">
        <p className="text-sm">Your withdrawal is on its way. Transaction ID:</p>
        <div className="p-3 rounded-lg bg-muted font-mono text-xs break-all">{result.txid}</div>
        <p className="text-sm text-muted-foreground">Network fee paid: {result.fee_sats.toLocaleString()} sats</p>
        <Button onClick={() => { setResult(null); onClose?.(); }} className="w-full">Done</Button>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div className="grid gap-2">
        <div className="flex items-center justify-between gap-2">
          <Label htmlFor="dest">Destination (mainnet)</Label>
          <QrScanButton onScan={handleScanned} />
        </div>
        <Input id="dest" placeholder="bc1… — or paste an invoice, LNURL, or Lightning address" value={address} onChange={(e) => setAddress(e.target.value)} onPaste={handlePaste} />
        <p className="text-xs text-muted-foreground">
          Paste any Bitcoin destination — we'll take you to the right
          place for it.
        </p>
      </div>
      <div className="grid gap-2">
        <Label htmlFor="sendSats">Amount (sats)</Label>
        <Input id="sendSats" type="number" min={1} value={sats} onChange={(e) => setSats(e.target.value)} />
      </div>
      <p className="text-xs text-muted-foreground">
        A network fee is added on top, calculated from live network rates when you send.
        Minimum withdrawal 32,000 sats.
      </p>
      {feeEstimate?.kind === "ok" && (
        <p className="text-xs text-muted-foreground">
          Estimated network fee: ~{feeEstimate.feeSats.toLocaleString()} sats at the
          current network rate ({feeEstimate.rateSatVb} sat/vB). This is an estimate —
          the exact fee is confirmed when your withdrawal broadcasts.
        </p>
      )}
      {feeEstimate?.kind === "insufficient" && (
        <p className="text-xs text-muted-foreground">
          This amount can't be covered by confirmed funds yet, so no fee estimate is
          available — the exact fee is confirmed when your withdrawal broadcasts.
        </p>
      )}
      {batchAvailable && (
        <div className="grid gap-2" role="radiogroup" aria-label="Sending speed">
          <button
            type="button"
            role="radio"
            aria-checked={effectiveMethod === "batch"}
            onClick={() => setSendMethod("batch")}
            className={`text-left rounded-lg border p-3 transition-colors ${effectiveMethod === "batch" ? "border-primary bg-primary/5" : "border-border"}`}
          >
            <span className="flex items-center justify-between gap-2">
              <span className="text-sm font-medium">Low-fee batch</span>
              <Badge variant="secondary">Cheaper</Badge>
            </span>
            <span className="block text-xs text-muted-foreground mt-1">
              Sends in the next low-fee batch — usually within the hour, always within{" "}
              {maxWaitHours} hours.{" "}
              {feeEstimate?.kind === "ok" ? (
                <>
                  Your fee is never more than the estimate above, and is usually
                  less — you only pay your share of the batch's fee.
                </>
              ) : (
                <>
                  You only pay your share of the batch's actual fee, capped at
                  the estimate taken when you queue.
                </>
              )}
            </span>
          </button>
          <button
            type="button"
            role="radio"
            aria-checked={effectiveMethod === "instant"}
            onClick={() => setSendMethod("instant")}
            className={`text-left rounded-lg border p-3 transition-colors ${effectiveMethod === "instant" ? "border-primary bg-primary/5" : "border-border"}`}
          >
            <span className="text-sm font-medium">Instant</span>
            <span className="block text-xs text-muted-foreground mt-1">
              Sends right away on its own, at the current network rate.
            </span>
          </button>
        </div>
      )}
      {stepUpNeeded && (
        <div className="grid gap-2 rounded-lg border border-primary/40 bg-primary/5 p-3">
          <Label htmlFor="stepUpCode">Authenticator code</Label>
          <Input
            id="stepUpCode"
            inputMode="numeric"
            autoComplete="one-time-code"
            placeholder="6-digit code"
            maxLength={6}
            value={stepUpCode}
            onChange={(e) => setStepUpCode(e.target.value.replace(/\D/g, ""))}
          />
          <p className="text-xs text-muted-foreground">
            This withdrawal is above your safety threshold, so it needs the
            current code from your authenticator app. Enter it, then press
            Send again.
          </p>
        </div>
      )}
      <Button
        onClick={effectiveMethod === "batch" ? queue : send}
        disabled={sending || !address || !sats}
        className="w-full"
      >
        {sending ? <Loader2 className="h-4 w-4 animate-spin mr-2" /> : <Send className="h-4 w-4 mr-2" />}
        {effectiveMethod === "batch" ? "Queue for low-fee batch" : "Send Bitcoin"}
      </Button>
    </div>
  );
}

type TradeQuote = {
  quote_id: string;
  side: "buy" | "sell";
  mid_rate_zmw: number;
  fee_bps: number;
  fee_zmw: number;
  amount_zmw: number;
  amount_sats: number;
  expires_at: string;
};

/**
 * Sell Bitcoin into ZMW. Sell-only by CEO order (2026-11-04): the
 * Buy side was removed from the custodial page after a live audit —
 * buy execution hard-refuses while the platform treasury holds no
 * Bitcoin inventory ("insufficient platform inventory"), so a Buy
 * tab here was a dead end. Do not re-add a Buy tab until buy
 * execution is proven live end-to-end.
 */
function TradePanel({ onDone }: { onDone: () => void }) {
  const { toast } = useToast();
  const invalidateMoney = useInvalidateMoneyState();
  const [satsInput, setSatsInput] = useState("");
  const [quote, setQuote] = useState<TradeQuote | null>(null);
  const [idemKey, setIdemKey] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [executing, setExecuting] = useState(false);
  const [secondsLeft, setSecondsLeft] = useState(0);
  const { refetch: refetchFiat } = useMultiCurrencyWallets();

  useEffect(() => {
    if (!quote) return;
    const tick = () => setSecondsLeft(Math.max(0, Math.floor((new Date(quote.expires_at).getTime() - Date.now()) / 1000)));
    tick();
    const id = setInterval(tick, 500);
    return () => clearInterval(id);
  }, [quote]);

  const getQuote = async () => {
    setLoading(true);
    try {
      const body = { action: "quote", side: "sell", amount_sats: Number(satsInput) };
      const { data, error } = await supabase.functions.invoke("btc-trade", { body });
      if (error) throw error;
      const q = data as Partial<TradeQuote> | null;
      const nums = [q?.amount_sats, q?.amount_zmw, q?.fee_zmw, q?.fee_bps, q?.mid_rate_zmw].map(Number);
      if (!q || typeof q.quote_id !== "string" || typeof q.expires_at !== "string" || nums.some((n) => !Number.isFinite(n))) {
        throw new Error("Malformed quote response");
      }
      setQuote({ ...q, amount_sats: nums[0], amount_zmw: nums[1], fee_zmw: nums[2], fee_bps: nums[3], mid_rate_zmw: nums[4] } as TradeQuote);
      setIdemKey(crypto.randomUUID());
    } catch (e: any) {
      toast({ title: "Could not get a quote", description: await resolveEdgeFunctionError(e, "Could not get a quote right now. Please try again."), variant: "destructive" });
    } finally {
      setLoading(false);
    }
  };

  const execute = async () => {
    if (!quote || !idemKey) return;
    setExecuting(true);
    try {
      const { error } = await supabase.functions.invoke("btc-trade", {
        body: { action: "execute", quote_id: quote.quote_id, idempotency_key: idemKey },
      });
      if (error) throw error;
      toast({
        title: "Bitcoin sold",
        description: `${formatCurrency(quote.amount_zmw)} credited to your ZMW wallet`,
      });
      setQuote(null);
      setIdemKey(null);
      setSatsInput("");
      // A trade moves the ZMW wallet too: refresh shared money state
      // (not just this panel's wallet list) for the Wallet page and
      // Dashboard.
      invalidateMoney();
      await refetchFiat();
      onDone();
    } catch (e: any) {
      toast({ title: "Trade failed", description: await resolveEdgeFunctionError(e, "The trade could not be completed."), variant: "destructive" });
    } finally {
      setExecuting(false);
    }
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex flex-wrap items-center gap-2 text-lg">
          <ArrowLeftRight className="h-5 w-5" /> Sell Bitcoin
          <ScopeBadge feature="sellForZmw" />
        </CardTitle>
        <CardDescription>
          Sell Bitcoin from your custodial balance — the ZMW lands in your ZMW wallet straight away.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <div className="grid gap-2">
          <Label htmlFor="sellSats">You sell (sats)</Label>
          <Input id="sellSats" type="number" min={1000} placeholder="e.g. 50000" value={satsInput} onChange={(e) => { setSatsInput(e.target.value); setQuote(null); }} />
        </div>

        {!quote ? (
          <Button onClick={getQuote} disabled={loading || !satsInput} className="w-full mt-4">
            {loading ? <Loader2 className="h-4 w-4 animate-spin mr-2" /> : null}
            Get quote
          </Button>
        ) : (
          <div className="mt-4 space-y-3">
            <div className="rounded-lg bg-muted p-4 space-y-1 text-sm">
              <p>You sell: <strong>{quote.amount_sats.toLocaleString()} sats</strong></p>
              <p>You receive: <strong>{formatCurrency(quote.amount_zmw)}</strong></p>
              <p className="text-muted-foreground">Rate: {formatCurrency(quote.mid_rate_zmw)} per BTC · Fee: {formatCurrency(quote.fee_zmw)} ({(quote.fee_bps / 100).toFixed(2)}%)</p>
              <p className={secondsLeft === 0 ? "text-destructive" : "text-muted-foreground"}>
                {secondsLeft > 0 ? `Quote locked for ${secondsLeft}s` : "Quote expired — get a new quote"}
              </p>
            </div>
            <div className="flex gap-2">
              <Button variant="outline" className="flex-1" onClick={() => { setQuote(null); setIdemKey(null); }}>Cancel</Button>
              <Button className="flex-1" disabled={executing || secondsLeft === 0} onClick={execute}>
                {executing ? <Loader2 className="h-4 w-4 animate-spin mr-2" /> : null}
                Confirm sell
              </Button>
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

/**
 * Card (MoonPay) buy entry — sits beside the Sell panel in the
 * Bitcoin wallet area. This is the CUSTODIAL wallet's entry.
 *
 * Truthful gate, mirroring the card gates in Wallet: while
 * platform_settings.moonpay_enabled is off, the entry is disabled
 * as "Available soon" and the copy points the user at the
 * self-custody wallet, where card buying through MoonPay works
 * now (CEO directive 2026-10-27 — the two paths are never
 * blurred); while it is on, "Buy with card" starts a purchase
 * through useMoonpay (which itself surfaces MoonPay's
 * not-configured answer truthfully if the keys are not in yet).
 * Purchases are in USD — MoonPay does not support ZMW — and the
 * Bitcoin is delivered straight to the user's wallet.
 */
function MoonpayBuyCard() {
  const { enabled, loading, startMoonpayBuy, isStartingMoonpayBuy } = useMoonpay();
  // Custodial MoonPay card buy follows the feature registry (CEO
  // directive 2026-10-30): while moonpay_enabled is off the card is
  // not rendered for regular users at all — no "coming soon" panel.
  // (Self-custody MoonPay buying is a separate, live surface and is
  // not affected.)
  const { canSee } = useFeatureVisibility();
  if (!canSee("custodialMoonpay")) return null;
  const [usdInput, setUsdInput] = useState("");

  const buy = async () => {
    const amount = Number(usdInput);
    await startMoonpayBuy({
      fiatCurrency: "USD",
      fiatAmount: Number.isFinite(amount) && amount > 0 ? amount : undefined,
    });
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-lg">
          <CreditCard className="h-5 w-5" /> Card (MoonPay)
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        {!enabled ? (
          <>
            <p className="text-sm text-muted-foreground">{MOONPAY_COMING_SOON_COPY}</p>
            <Button disabled className="w-full">
              Card (MoonPay) — {MOONPAY_COMING_SOON_LABEL}
            </Button>
          </>
        ) : (
          <>
            <p className="text-sm text-muted-foreground">
              Buy Bitcoin with a debit or credit card, delivered straight to your
              wallet. Purchases are in US dollars and completed on MoonPay.
            </p>
            <div className="grid gap-2">
              <Label htmlFor="moonpayUsd">You pay (USD, optional — MoonPay confirms the final amount)</Label>
              <Input
                id="moonpayUsd"
                type="number"
                min={1}
                placeholder="e.g. 50"
                value={usdInput}
                onChange={(e) => setUsdInput(e.target.value)}
              />
            </div>
            <Button onClick={buy} disabled={loading || isStartingMoonpayBuy} className="w-full">
              {isStartingMoonpayBuy ? <Loader2 className="h-4 w-4 animate-spin mr-2" /> : <CreditCard className="h-4 w-4 mr-2" />}
              Buy with card
            </Button>
          </>
        )}
      </CardContent>
    </Card>
  );
}

/**
 * P4: the user's queued / in-flight batched withdrawals. A 'queued'
 * row can still be cancelled (full reservation refund via
 * btc-onchain cancel_batch_send); a 'batched' row is already claimed
 * into a batch and follows the broadcast from there. Reads the
 * owner's own rows under RLS; refreshes whenever the page's money
 * state refreshes (refreshKey).
 */
function PendingBtcWithdrawals({ refreshKey }: { refreshKey: number }) {
  const { toast } = useToast();
  const invalidateMoney = useInvalidateMoneyState();
  const [rows, setRows] = useState<any[]>([]);
  const [confirmingId, setConfirmingId] = useState<string | null>(null);
  const [cancellingId, setCancellingId] = useState<string | null>(null);

  const load = async () => {
    const { data } = await supabase
      // btc_withdrawals is not in the generated types yet (types
      // regen is deferred) — same `as any` pattern as API.tsx.
      .from("btc_withdrawals" as any)
      .select("id, to_address, amount_sats, fee_sats, status, txid, batch_deadline, created_at")
      .eq("mode", "batch")
      .in("status", ["queued", "batched", "awaiting_rebalance"])
      .order("created_at", { ascending: true });
    setRows(data ?? []);
  };

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refreshKey]);

  if (rows.length === 0) return null;

  const cancel = async (row: any) => {
    setCancellingId(row.id);
    try {
      const { data, error } = await supabase.functions.invoke("btc-onchain", {
        body: { action: "cancel_batch_send", withdrawal_id: row.id },
      });
      if (error) throw error;
      toast({
        title: "Withdrawal cancelled",
        description: `${Number(data?.refunded_sats ?? 0).toLocaleString()} sats returned to your balance.`,
      });
      setConfirmingId(null);
      invalidateMoney();
      await load();
    } catch (e: any) {
      toast({
        title: "Could not cancel",
        description: await resolveEdgeFunctionError(e, "This withdrawal could not be cancelled."),
        variant: "destructive",
      });
    } finally {
      setCancellingId(null);
    }
  };

  const shortAddress = (a: string) => (a.length > 20 ? `${a.slice(0, 10)}…${a.slice(-8)}` : a);

  return (
    <Card className="mb-6">
      <CardHeader>
        <CardTitle className="text-lg">Queued Bitcoin withdrawals</CardTitle>
        <CardDescription>
          These withdrawals are waiting for a low-fee window. You only pay your share of
          the batch's actual network fee — anything reserved above that comes back to you.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <ul className="divide-y divide-border">
          {rows.map((row) => (
            <li key={row.id} className="py-3 space-y-1">
              {row.status === "awaiting_rebalance" ? (
                <>
                  <p className="text-sm font-medium">Bitcoin withdrawal — being prepared</p>
                  <p className="text-sm text-muted-foreground">
                    {Number(row.amount_sats).toLocaleString()} sats to {shortAddress(row.to_address)}
                    {" "}· we're moving funds between our wallets so this can go through —
                    it usually takes under an hour. If it can't complete in time, your
                    sats come back to your balance in full automatically.
                  </p>
                </>
              ) : row.status === "queued" ? (
                <>
                  <p className="text-sm font-medium">Bitcoin withdrawal — waiting for a low-fee window</p>
                  <p className="text-sm text-muted-foreground">
                    {Number(row.amount_sats).toLocaleString()} sats to {shortAddress(row.to_address)}
                    {row.batch_deadline
                      ? <> · latest by {new Date(row.batch_deadline).toLocaleString()}</>
                      : ""}
                  </p>
                  {confirmingId === row.id ? (
                    <div className="flex flex-wrap gap-2 pt-1">
                      <Button
                        size="sm"
                        variant="destructive"
                        onClick={() => void cancel(row)}
                        disabled={cancellingId === row.id}
                      >
                        {cancellingId === row.id
                          ? <Loader2 className="h-4 w-4 animate-spin mr-2" />
                          : null}
                        Yes, cancel and refund {(Number(row.amount_sats) + Number(row.fee_sats)).toLocaleString()} sats
                      </Button>
                      <Button size="sm" variant="outline" onClick={() => setConfirmingId(null)}>
                        Keep it queued
                      </Button>
                    </div>
                  ) : (
                    <Button
                      size="sm"
                      variant="outline"
                      className="mt-1"
                      onClick={() => setConfirmingId(row.id)}
                    >
                      Cancel withdrawal
                    </Button>
                  )}
                </>
              ) : (
                <>
                  <p className="text-sm font-medium">
                    {row.txid ? "Bitcoin withdrawal — sent, confirming on the network" : "Bitcoin withdrawal — in a batch, sending…"}
                  </p>
                  <p className="text-sm text-muted-foreground">
                    {Number(row.amount_sats).toLocaleString()} sats to {shortAddress(row.to_address)}
                  </p>
                  {row.txid && (
                    <p className="font-mono text-xs break-all text-muted-foreground">{row.txid}</p>
                  )}
                </>
              )}
            </li>
          ))}
        </ul>
      </CardContent>
    </Card>
  );
}

export default function BitcoinWallet() {
  const navigate = useNavigate();
  const { wallet, isLoading, walletError, isWalletError, refetchWallet, transactions, isTxLoading, refetchTx } = useBitcoinWallet();
  const retryWithRecovery = useRecoveringRetry();
  const { toast } = useToast();
  // Custodial Send follows the feature registry (CEO order
  // 2026-11-04, below at the Send dialog).
  const { canSee } = useFeatureVisibility();
  const [open, setOpen] = useState(false);
  const [sendOpen, setSendOpen] = useState(false);
  // Mobile bottom-nav deep links (world-release fix 2026-12-20):
  // ?action=receive / ?action=send open the matching dialog, then
  // the param is cleared so re-tapping the nav item reopens it.
  const [searchParams, setSearchParams] = useSearchParams();
  const navAction = searchParams.get("action");
  useEffect(() => {
    if (navAction === "receive") setOpen(true);
    else if (navAction === "send") setSendOpen(true);
    else return;
    setSearchParams({}, { replace: true });
  }, [navAction, setSearchParams]);
  // Bumped on every money-state refresh so the P4 queued-withdrawals
  // section re-reads its rows alongside wallet + activity.
  const [pendingRefresh, setPendingRefresh] = useState(0);
  // Controlled so the Lightning panel can route the user onto the
  // On-chain tab (custodial Lightning deposits are unavailable).
  const [depositTab, setDepositTab] = useState("onchain");
  const [sendTab, setSendTab] = useState("onchain");
  // Unified routing (close-out B1): destinations handed between the
  // send tabs by the classifier, plus the LNURL intent panel state.
  // The key bumps remount the receiving form so a routed destination
  // always lands in a fresh form, never a half-used one.
  const [routedInvoice, setRoutedInvoice] = useState<{ invoice: string; key: number } | null>(null);
  const [routedAddress, setRoutedAddress] = useState<{ address: string; amountSats?: number; key: number } | null>(null);
  const [lnurlIntent, setLnurlIntent] = useState<LnurlIntent | null>(null);

  const routeBolt11 = (invoice: string) => {
    setRoutedInvoice({ invoice, key: Date.now() });
    setSendTab("lightning");
  };
  const routeOnchain = (address: string, amountSats?: number) => {
    setRoutedAddress({ address, amountSats, key: Date.now() });
    setSendTab("onchain");
  };

  useEffect(() => {
    document.title = "Bitcoin Wallet | BTC balance & deposits";
    const meta = document.querySelector('meta[name="description"]');
    if (meta) meta.setAttribute('content', 'Manage your Bitcoin wallet: view BTC balance, deposit on-chain or via Lightning, and track recent BTC transactions.');
  }, []);

  const handleDone = async () => {
    await Promise.all([refetchWallet(), refetchTx()]);
    setPendingRefresh((n) => n + 1);
    setOpen(false);
  };

  const btcBalance = useMemo(() => formatBitcoinAmount(satsToBtc(wallet?.balance_sats || 0)), [wallet]);

  // A genuine load failure gets the designed error state with a
  // recovering retry — never a silent zero balance. An AUTH failure
  // is not rendered as an error at all: the app-wide net recovers
  // the session (silent refresh, or /login via ProtectedRoute), so
  // the page holds its loading shape while that settles.
  const authRecovering = isWalletError && isAuthFailure(walletError);
  if (isWalletError && !authRecovering) {
    return (
      <div className="min-h-screen flex flex-col bg-background">
        <Header />
        <main className="flex-1">
          <section className="mx-auto w-full max-w-[1200px] px-4 sm:px-6 pt-8 pb-20 md:py-10">
            <PageErrorState
              title="We couldn't load your Bitcoin wallet"
              message="Your balance and recent activity didn't load. Check your connection and try again."
              onRetry={() => void retryWithRecovery(refetchWallet)}
            />
          </section>
        </main>
      </div>
    );
  }

  return (
    <div className="min-h-screen flex flex-col bg-background">
      <Header />
      <main className="flex-1">
        <section className="mx-auto w-full max-w-[1200px] px-4 sm:px-6 pt-8 pb-20 md:py-10">
          <div className="flex flex-wrap items-center gap-3 mb-6">
            <h1 className="text-greeting">Bitcoin Wallet</h1>
            <ScopeBadge feature="bitcoinWallet" />
            <ScopeBadge feature="lightning" label="Lightning · Global" />
          </div>

          {/* Balance hero — the PayPal anatomy (CEO rollout
              2026-11-11): the BTC balance is this surface's headline
              number, carried on the sky hero card (dark hairline card
              in dark mode). Deposit and Send below stay ALWAYS
              visible, exactly as before — only their dress changes. */}
          <Card className="mb-6 bg-[#60CDFF] dark:bg-card border-transparent dark:border-border text-slate-950 dark:text-card-foreground">
            <CardHeader>
              <CardTitle className="flex items-center gap-2 text-lg">
                Balance
                <Badge variant="outline" className="border-slate-950/40 text-slate-950 dark:border-primary/50 dark:text-primary">Custodial account</Badge>
              </CardTitle>
              <CardDescription className="text-slate-950/70 dark:text-muted-foreground">
                BMaGlass holds the keys for this account — access is recovered by signing in,
                and you can sell against your ZMW balance. Your self-custody wallet (below)
                is separate: there, you hold the keys.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <div>
                {isLoading || authRecovering ? (
                  <>
                    <Skeleton className="h-10 w-44 bg-slate-950/15 dark:bg-primary-foreground/10" aria-label="Loading balance" />
                    <Skeleton className="h-4 w-52 max-w-full mt-2 bg-slate-950/15 dark:bg-primary-foreground/10" aria-hidden="true" />
                  </>
                ) : (
                  <>
                    <p className="text-heronum tabular-nums">{btcBalance}</p>
                    <p className="text-sm text-slate-950/70 dark:text-muted-foreground mt-2 tabular-nums">
                      Asset: BTC · {(wallet?.balance_sats ?? 0).toLocaleString()} sats
                      {wallet && wallet.available_sats !== wallet.balance_sats
                        ? ` · ${wallet.available_sats.toLocaleString()} available`
                        : ""}
                    </p>
                  </>
                )}
              </div>

              <div className="flex flex-wrap gap-3 mt-6">
              <Dialog
                open={open}
                onOpenChange={(next) => {
                  setOpen(next);
                  // Reopening Deposit always lands on the working
                  // On-chain tab, as it did when Tabs was uncontrolled.
                  if (!next) setDepositTab("onchain");
                }}
              >
                <DialogTrigger asChild>
                  <Button size="lg" className="bg-gold text-gold-foreground hover:bg-gold-hover">Deposit BTC</Button>
                </DialogTrigger>
                <DialogContent>
                  <DialogHeader>
                    <DialogTitle>Deposit Bitcoin</DialogTitle>
                  </DialogHeader>

                  <Tabs value={depositTab} onValueChange={setDepositTab} className="w-full">
                    <TabsList className="grid w-full grid-cols-2">
                      <TabsTrigger value="onchain">On-chain</TabsTrigger>
                      <TabsTrigger value="lightning">Lightning</TabsTrigger>
                    </TabsList>
                    <TabsContent value="onchain" className="pt-4">
                      <OnchainDeposit onDone={handleDone} />
                    </TabsContent>
                    <TabsContent value="lightning" className="pt-4">
                      <LightningDeposit onDone={handleDone} onUseOnchain={() => setDepositTab("onchain")} />
                    </TabsContent>
                  </Tabs>
                </DialogContent>
              </Dialog>

              {/* Send and Deposit are always visible to every
                  viewer (CEO standing rule 2026-11-08: 'Send and
                  receive/deposit should always be there'). Whether
                  a send can settle right now is decided inside the
                  flow by the server — withdrawal guard, rebalance
                  queue, plain-language refusal — never by hiding
                  this dialog. */}
              <Dialog
                open={sendOpen}
                onOpenChange={(next) => {
                  setSendOpen(next);
                  // Reopening Send always lands on the On-chain tab,
                  // mirroring the Deposit dialog's behaviour.
                  if (!next) {
                    setSendTab("onchain");
                    setLnurlIntent(null);
                  }
                }}
              >
                <DialogTrigger asChild>
                  <Button size="lg" variant="outline" className="bg-white/70 text-slate-950 border-transparent hover:bg-white hover:text-slate-950 dark:bg-transparent dark:text-primary dark:border-primary dark:hover:bg-primary/5 dark:hover:text-primary">Send BTC</Button>
                </DialogTrigger>
                <DialogContent>
                  <DialogHeader>
                    <DialogTitle>Send Bitcoin</DialogTitle>
                  </DialogHeader>

                  {lnurlIntent ? (
                    <LnurlIntentPanel intent={lnurlIntent} onBack={() => setLnurlIntent(null)} onDone={handleDone} />
                  ) : (
                    <Tabs value={sendTab} onValueChange={setSendTab} className="w-full">
                      <TabsList className="grid w-full grid-cols-2">
                        <TabsTrigger value="onchain">On-chain</TabsTrigger>
                        <TabsTrigger value="lightning">Lightning</TabsTrigger>
                      </TabsList>
                      <TabsContent value="onchain" className="pt-4">
                        <SendOnchain
                          onDone={handleDone}
                          onClose={() => setSendOpen(false)}
                          initialDestination={routedAddress}
                          onRouteBolt11={routeBolt11}
                          onLnurlIntent={setLnurlIntent}
                        />
                      </TabsContent>
                      <TabsContent value="lightning" className="pt-4">
                        <LightningSend
                          key={routedInvoice?.key ?? "plain"}
                          onDone={handleDone}
                          initialInvoice={routedInvoice?.invoice}
                          onRouteOnchain={routeOnchain}
                          onLnurlIntent={setLnurlIntent}
                        />
                      </TabsContent>
                    </Tabs>
                  )}
                </DialogContent>
              </Dialog>
              </div>
            </CardContent>
          </Card>

          <PendingBtcWithdrawals refreshKey={pendingRefresh} />

          <div className="grid grid-cols-1 lg:grid-cols-3 gap-6 items-start">
            <div className="lg:col-span-2 space-y-6">
          <TradePanel onDone={handleDone} />

          <MoonpayBuyCard />

          <Card>
            <CardHeader>
              <CardTitle className="text-lg">Recent BTC activity</CardTitle>
            </CardHeader>
            <CardContent>
              {isTxLoading ? (
                <SkeletonListRows rows={3} />
              ) : transactions.length === 0 ? (
                <div className="text-center py-6">
                  <div className="w-14 h-14 rounded-full bg-muted flex items-center justify-center mx-auto mb-4">
                    <Bitcoin className="h-6 w-6 text-muted-foreground" />
                  </div>
                  <p className="font-medium">No Bitcoin transactions yet</p>
                  <p className="text-sm text-muted-foreground mt-1">When you deposit, send or sell Bitcoin, the activity will appear here.</p>
                </div>
              ) : (
                <ul className="divide-y divide-border">
                  {transactions.map((t: any) => {
                    const outgoing = t.direction === "outgoing" || (!t.direction && Number(t.amount || 0) < 0);
                    const label = t.description
                      || (t.metadata?.type === "lightning_deposit" ? "Lightning deposit"
                        : t.metadata?.type === "lightning_payment" ? "Lightning payment"
                        : t.metadata?.type === "withdrawal" ? "Bitcoin withdrawal"
                        : "BTC transaction");
                    return (
                      <li key={t.id} className="flex items-center justify-between py-4 first:pt-0 last:pb-0">
                        <div className="flex items-center gap-3">
                          <div className="w-10 h-10 rounded-full bg-muted flex items-center justify-center shrink-0">
                            {outgoing ? (
                              <ArrowUpRight className="h-4 w-4 text-muted-foreground" />
                            ) : (
                              <ArrowDownLeft className="h-4 w-4 text-muted-foreground" />
                            )}
                          </div>
                          <div>
                            <p className="font-medium text-[15px]">{label}</p>
                            <p className="text-[13px] text-muted-foreground">{new Date(t.created_at).toLocaleString()}</p>
                          </div>
                        </div>
                        <div className="text-right">
                          <p className="font-semibold tabular-nums">{outgoing ? "−" : "+"}{formatBtcRowAmount(t)}</p>
                          <p className="text-[13px] text-muted-foreground">{friendlyTxStatus(t.status)}</p>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </CardContent>
          </Card>
            </div>

          <Card className="border-amber-500/50">
            <CardHeader>
              <CardTitle className="flex items-center gap-2 text-lg">
                <KeyRound className="h-5 w-5" /> Your self-custody wallet
                <Badge variant="outline" className="border-amber-500 text-amber-600 whitespace-nowrap shrink-0">SELF-CUSTODY</Badge>
              </CardTitle>
              <CardDescription>
                Prefer to hold your own keys? A self-custody wallet lives only on your device,
                protected by a seed phrase that only you have. BMaGlass cannot recover it —
                losing the phrase means losing the funds. You can hold both wallets and move
                Bitcoin between them with an ordinary send.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <Button variant="outline" onClick={() => navigate("/bitcoin-wallet/self-custody")}>
                Open self-custody wallet
              </Button>
            </CardContent>
          </Card>
          </div>
        </section>
      </main>
    </div>
  );
}
