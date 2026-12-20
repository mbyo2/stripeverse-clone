import { useEffect, useMemo, useRef, useState } from "react";
import { QRCodeSVG } from "qrcode.react";
import { AlertTriangle, Copy, DollarSign, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { ScopeBadge } from "@/components/ScopeBadge";
import { formatMicro } from "@/lib/usdtCustodial";
import { newIdempotencyKey } from "@/services/p2pService";
import {
  createPosStablecoinRequest,
  fetchPosStablecoinCapability,
  type PosStablecoinRequest,
  type StablecoinCapability,
} from "@/services/stablecoinCheckout";
import { parseStablecoinToMicro, stablecoinFeeQuote } from "@/utils/p2pMarketplace";

/**
 * Stablecoin POS request card. Mounts on the POS page but renders
 * NOTHING until the pos edge function advertises a stablecoin
 * capability (proposed contract — see stablecoinCheckout.ts).
 * Custodial USDT is disabled today, so in production this card is
 * absent rather than a dead "coming soon" tile (hide-unfinished).
 * When advertised: exact fee quote BEFORE creating, exact amount /
 * address / network / contract for the customer, honest status.
 */
export default function StablecoinPosCard() {
  const [capability, setCapability] = useState<StablecoinCapability | null>(null);
  const [asset, setAsset] = useState<string>("");
  const [chain, setChain] = useState<string>("");
  const [amount, setAmount] = useState("");
  const [reference, setReference] = useState("");
  const [creating, setCreating] = useState(false);
  const [request, setRequest] = useState<PosStablecoinRequest | null>(null);
  const idemRef = useRef(newIdempotencyKey());

  useEffect(() => {
    let alive = true;
    void fetchPosStablecoinCapability().then((cap) => {
      if (!alive || !cap) return;
      setCapability(cap);
      setAsset(cap.assets[0].asset);
      setChain(cap.assets[0].chains[0].chain);
    });
    return () => {
      alive = false;
    };
  }, []);

  const option = useMemo(
    () => capability?.assets.find((a) => a.asset === asset) ?? capability?.assets[0],
    [capability, asset],
  );
  const chainOption = option?.chains.find((c) => c.chain === chain) ?? option?.chains[0];
  const amountMicro = parseStablecoinToMicro(amount);
  const quote =
    option && amountMicro
      ? stablecoinFeeQuote(amountMicro, option.fee_bps, option.fee_bearer)
      : null;

  if (!capability || !option || !chainOption) return null;

  const create = async () => {
    if (!amountMicro) {
      toast.error(`Enter the amount in ${option.asset} (up to 6 decimal places).`);
      return;
    }
    if (amountMicro < option.min_amount_micro) {
      toast.error(
        `Minimum is ${formatMicro(option.min_amount_micro)} ${option.asset}.`,
      );
      return;
    }
    if (option.max_amount_micro && amountMicro > option.max_amount_micro) {
      toast.error(
        `Maximum is ${formatMicro(option.max_amount_micro)} ${option.asset}.`,
      );
      return;
    }
    setCreating(true);
    try {
      const created = await createPosStablecoinRequest({
        asset: option.asset,
        chain: chainOption.chain,
        amountMicro,
        merchantReference: reference.trim() || `POS-${Date.now()}`,
        expiryMinutes: 60,
        idempotencyKey: idemRef.current,
      });
      setRequest(created);
      idemRef.current = newIdempotencyKey();
      toast.success("Stablecoin request created — show the QR to your customer.");
    } catch (e) {
      idemRef.current = newIdempotencyKey();
      toast.error(e instanceof Error ? e.message : "Could not create the request.");
    } finally {
      setCreating(false);
    }
  };

  return (
    <Card className="mt-6">
      <CardHeader>
        <CardTitle className="flex flex-wrap items-center gap-2">
          <DollarSign className="h-5 w-5" /> Stablecoin POS
          <ScopeBadge scope="global" label="Global" />
        </CardTitle>
        <CardDescription>
          Take {capability.assets.map((a) => a.asset).join(" / ")} at your till.
          The customer sends on the exact network shown — other networks or
          contracts cannot be credited automatically.
        </CardDescription>
      </CardHeader>
      <CardContent className="grid gap-6 md:grid-cols-2">
        <div className="space-y-4">
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label htmlFor="pos-stable-asset">Asset</Label>
              <Select
                value={asset}
                onValueChange={(v) => {
                  setAsset(v);
                  const next = capability.assets.find((a) => a.asset === v);
                  if (next) setChain(next.chains[0].chain);
                }}
              >
                <SelectTrigger id="pos-stable-asset">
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
              <Label htmlFor="pos-stable-chain">Network</Label>
              <Select value={chain} onValueChange={setChain}>
                <SelectTrigger id="pos-stable-chain">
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
          <div className="space-y-1.5">
            <Label htmlFor="pos-stable-amount">Amount ({option.asset})</Label>
            <Input
              id="pos-stable-amount"
              type="number"
              min="0"
              step="0.01"
              inputMode="decimal"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              placeholder="e.g. 25.00"
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="pos-stable-ref">Your reference (till / order number)</Label>
            <Input
              id="pos-stable-ref"
              value={reference}
              onChange={(e) => setReference(e.target.value)}
              maxLength={64}
              placeholder="e.g. TILL4-0092"
            />
          </div>
          {quote && (
            <dl className="space-y-1 rounded-lg bg-muted p-3 text-sm">
              <div className="flex justify-between">
                <dt className="text-muted-foreground">Price</dt>
                <dd>
                  {formatMicro(quote.priceMicro)} {option.asset}
                </dd>
              </div>
              <div className="flex justify-between">
                <dt className="text-muted-foreground">
                  Platform fee {(quote.feeBps / 100).toFixed(2)}% (
                  {quote.feeBearer === "buyer" ? "customer pays" : "you pay"})
                </dt>
                <dd>
                  {formatMicro(quote.feeMicro)} {option.asset}
                </dd>
              </div>
              <div className="flex justify-between font-medium">
                <dt>Customer sends</dt>
                <dd>
                  {formatMicro(quote.totalMicro)} {option.asset}
                </dd>
              </div>
              <div className="flex justify-between">
                <dt className="text-muted-foreground">You are credited</dt>
                <dd>
                  {formatMicro(quote.sellerReceivesMicro)} {option.asset}
                </dd>
              </div>
            </dl>
          )}
          <Button onClick={create} disabled={creating || !amountMicro} className="w-full">
            {creating && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
            Create {option.asset} request
          </Button>
        </div>

        <div>
          {request ? (
            <div className="flex flex-col items-center gap-3">
              <div className="rounded-lg bg-white p-3">
                <QRCodeSVG value={request.deposit_address} size={180} />
              </div>
              <p className="text-center text-sm">
                Customer sends exactly{" "}
                <strong>
                  {formatMicro(request.amount_due_micro)} {request.asset}
                </strong>{" "}
                on <strong>{chainOption.label}</strong> · reference{" "}
                {request.merchant_reference}
              </p>
              <Badge variant="secondary">{request.status.replace(/_/g, " ")}</Badge>
              <div className="flex w-full items-center gap-2">
                <Input readOnly value={request.deposit_address} className="font-mono text-xs" />
                <Button
                  variant="outline"
                  size="icon"
                  aria-label="Copy address"
                  onClick={() => void navigator.clipboard?.writeText(request.deposit_address)}
                >
                  <Copy className="h-4 w-4" />
                </Button>
              </div>
              <p className="flex gap-2 text-xs text-muted-foreground">
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-warning" />
                Contract <code className="break-all">{request.contract}</code> —
                paid after {request.required_confirmations} confirmations.
                Expires {new Date(request.expires_at).toLocaleTimeString()}.
              </p>
            </div>
          ) : (
            <div className="py-10 text-center text-muted-foreground">
              Your stablecoin request will appear here with its QR code.
            </div>
          )}
        </div>
      </CardContent>
    </Card>
  );
}
