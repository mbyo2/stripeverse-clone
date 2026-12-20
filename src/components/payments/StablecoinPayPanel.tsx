import { useEffect, useMemo, useRef, useState } from "react";
import { QRCodeSVG } from "qrcode.react";
import { AlertTriangle, CheckCircle2, Copy, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { formatMicro } from "@/lib/usdtCustodial";
import { newIdempotencyKey } from "@/services/p2pService";
import {
  createLinkStablecoinIntent,
  fetchLinkStablecoinIntent,
  type StablecoinCapability,
  type StablecoinIntent,
} from "@/services/stablecoinCheckout";

/**
 * Stablecoin payment panel for payment-link checkout. Rendered
 * ONLY when the server's describe payload advertises a stablecoin
 * capability (hide-unfinished rule) — with no backend, this
 * component never mounts and no fake option exists.
 *
 * Fee truth: the rate + bearer from the capability payload are
 * shown BEFORE the payer commits, and the exact micro-unit fee /
 * total from the created intent are shown BEFORE they send. The
 * wrong-network / wrong-contract warning is explicit: sends on
 * another chain or contract are not credited.
 */
export default function StablecoinPayPanel({
  linkCode,
  capability,
  amount,
  email,
  onPaid,
}: {
  linkCode: string;
  capability: StablecoinCapability;
  /** Fiat amount for any-amount links; null for fixed-price. */
  amount: number | null;
  email?: string;
  onPaid: (intent: StablecoinIntent) => void;
}) {
  const [asset, setAsset] = useState(capability.assets[0].asset);
  const option = useMemo(
    () => capability.assets.find((a) => a.asset === asset) ?? capability.assets[0],
    [capability, asset],
  );
  const [chain, setChain] = useState(option.chains[0].chain);
  const chainOption =
    option.chains.find((c) => c.chain === chain) ?? option.chains[0];
  const [intent, setIntent] = useState<StablecoinIntent | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const idemRef = useRef(newIdempotencyKey());
  const paidRef = useRef(false);

  // Poll while awaiting payment; stop on terminal states.
  useEffect(() => {
    if (!intent) return;
    if (["paid", "expired", "cancelled"].includes(intent.status)) return;
    const t = setInterval(async () => {
      try {
        const next = await fetchLinkStablecoinIntent(intent.id);
        setIntent(next);
        if (next.status === "paid" && !paidRef.current) {
          paidRef.current = true;
          onPaid(next);
        }
      } catch {
        // Transient poll failure: keep the last known state, the
        // next tick retries. Never invent a status.
      }
    }, 8000);
    return () => clearInterval(t);
  }, [intent, onPaid]);

  const feePercent = (option.fee_bps / 100).toFixed(2).replace(/\.?0+$/, "");

  const create = async () => {
    setBusy(true);
    setError(null);
    try {
      const created = await createLinkStablecoinIntent({
        linkCode,
        asset: option.asset,
        chain: chainOption.chain,
        amount: amount ?? undefined,
        email,
        idempotencyKey: idemRef.current,
      });
      setIntent(created);
    } catch (e) {
      idemRef.current = newIdempotencyKey();
      setError(e instanceof Error ? e.message : "We couldn't start this payment.");
    } finally {
      setBusy(false);
    }
  };

  if (intent) {
    return (
      <div className="space-y-4 rounded-lg border border-border p-4">
        <div className="flex flex-col items-center gap-3">
          <div className="rounded-lg bg-white p-3">
            <QRCodeSVG value={intent.deposit_address} size={180} />
          </div>
          <p className="text-center text-sm">
            Send exactly{" "}
            <strong>
              {formatMicro(intent.amount_due_micro)} {intent.asset}
            </strong>{" "}
            on <strong>{chainOption.label}</strong> to:
          </p>
          <div className="flex w-full items-center gap-2">
            <code className="min-w-0 flex-1 truncate rounded bg-muted px-2 py-1.5 text-xs">
              {intent.deposit_address}
            </code>
            <Button
              type="button"
              variant="outline"
              size="icon"
              aria-label="Copy address"
              onClick={() => void navigator.clipboard?.writeText(intent.deposit_address)}
            >
              <Copy className="h-4 w-4" />
            </Button>
          </div>
        </div>
        <dl className="space-y-1 text-sm">
          <div className="flex justify-between">
            <dt className="text-muted-foreground">Price</dt>
            <dd>
              {formatMicro(intent.price_micro)} {intent.asset}
            </dd>
          </div>
          <div className="flex justify-between">
            <dt className="text-muted-foreground">
              Platform fee ({intent.fee_bearer === "buyer" ? "you pay" : "seller pays"})
            </dt>
            <dd>
              {formatMicro(intent.fee_micro)} {intent.asset}
            </dd>
          </div>
          <div className="flex justify-between font-medium">
            <dt>Total to send</dt>
            <dd>
              {formatMicro(intent.amount_due_micro)} {intent.asset}
            </dd>
          </div>
        </dl>
        <p className="flex gap-2 text-xs text-muted-foreground">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-warning" />
          Send only {intent.asset} on {chainOption.label} (contract{" "}
          <code className="break-all">{intent.contract}</code>). Sends on another
          network or contract cannot be credited automatically.
        </p>
        <p className="text-sm" role="status">
          {intent.status === "paid" ? (
            <span className="flex items-center gap-2 font-medium">
              <CheckCircle2 className="h-4 w-4 text-emerald-500" /> Paid and confirmed.
            </span>
          ) : intent.status === "expired" || intent.status === "cancelled" ? (
            "This payment request has expired. Start again to get a fresh address and quote."
          ) : (
            <>
              Waiting for payment — {intent.confirmations} of{" "}
              {intent.required_confirmations} confirmations. Expires{" "}
              {new Date(intent.expires_at).toLocaleTimeString()}.
            </>
          )}
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-4 rounded-lg border border-border p-4">
      <div className="grid grid-cols-2 gap-3">
        <div className="space-y-1.5">
          <Label htmlFor="stable-asset">Asset</Label>
          <Select
            value={asset}
            onValueChange={(v) => {
              setAsset(v as typeof asset);
              const next = capability.assets.find((a) => a.asset === v);
              if (next) setChain(next.chains[0].chain);
            }}
          >
            <SelectTrigger id="stable-asset">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {capability.assets.map((a) => (
                <SelectItem key={a.asset} value={a.asset}>
                  {a.asset}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="stable-chain">Network</Label>
          <Select value={chain} onValueChange={setChain}>
            <SelectTrigger id="stable-chain">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {option.chains.map((c) => (
                <SelectItem key={c.chain} value={c.chain}>
                  {c.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </div>
      <p className="text-sm text-muted-foreground">
        Platform fee: <strong className="text-foreground">{feePercent}%</strong>,
        paid by the {option.fee_bearer}. The exact {option.asset} total — fee
        included — is shown before you send anything. Payments confirm after{" "}
        {chainOption.required_confirmations} network confirmations on{" "}
        {chainOption.label}.
      </p>
      {error && (
        <p className="text-sm text-destructive" role="alert">
          {error}
        </p>
      )}
      <Button onClick={create} disabled={busy} className="w-full">
        {busy && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
        Pay with {option.asset}
      </Button>
    </div>
  );
}
