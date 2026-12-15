import { useState } from "react";
import { QRCodeSVG } from "qrcode.react";
import { toast } from "sonner";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  TRON_USDT_CONTRACT,
  TRON_USDT_DECIMALS,
  fetchTronUsdtBalance,
  formatTokenAmount,
  isValidTronAddress,
  type TronAccountBalance,
} from "@/lib/web3/usdt";
import { AlertTriangle, Check, Copy, Loader2 } from "lucide-react";

/**
 * Tron TRC-20 USDT — watch / receive only.
 *
 * Sending TRC-20 needs a Tron signer (e.g. TronLink). There is no clean
 * free path to sign from this page, and BMaGlass Pay will never ask for a
 * seed phrase or private key — so sends stay in the user's own Tron
 * wallet. Balances are read on demand from TronGrid's public API (no key;
 * anonymous tier is rate-limited, so this never polls).
 */
export const TronUsdtCard = () => {
  const [address, setAddress] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [balance, setBalance] = useState<TronAccountBalance | null>(null);
  const [checkedAddress, setCheckedAddress] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const check = async () => {
    const trimmed = address.trim();
    if (!isValidTronAddress(trimmed)) {
      setError("That is not a valid Tron address (it should start with T and pass its checksum). Check for typos — a wrong address can lose funds permanently.");
      setBalance(null);
      setCheckedAddress(null);
      return;
    }
    setError(null);
    setLoading(true);
    const result = await fetchTronUsdtBalance(trimmed);
    setLoading(false);
    if (result === null) {
      // Rate limit / network failure: say so, never invent a zero.
      setError("TronGrid did not answer (its free public tier rate-limits). Wait a few seconds and try again — this is not a zero balance.");
      setBalance(null);
      setCheckedAddress(null);
      return;
    }
    setBalance(result);
    setCheckedAddress(trimmed);
  };

  const copyAddress = async () => {
    if (!checkedAddress) return;
    try {
      await navigator.clipboard.writeText(checkedAddress);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      toast.error("Copy failed — select the address and copy it manually.");
    }
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle>USDT on Tron (TRC-20) — watch &amp; receive</CardTitle>
        <CardDescription>
          Paste your public Tron address to see its USDT balance and a receive QR. Sending
          TRC-20 is done in your own Tron wallet (e.g. TronLink) — BMaGlass Pay never asks for
          your seed phrase or private key.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="space-y-2">
          <Label htmlFor="tron-address">Your Tron address</Label>
          <div className="flex gap-2">
            <Input
              id="tron-address"
              value={address}
              onChange={(e) => setAddress(e.target.value)}
              placeholder="T…"
              className="min-w-0 flex-1 font-mono"
              autoComplete="off"
              spellCheck={false}
            />
            <Button type="button" className="shrink-0" onClick={check} disabled={loading || !address.trim()}>
              {loading && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              Check balance
            </Button>
          </div>
          {error && <p className="text-sm text-destructive">{error}</p>}
        </div>

        {balance !== null && checkedAddress && (
          <div className="grid gap-6 md:grid-cols-2">
            <div className="space-y-2">
              <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                USDT balance (TRC-20)
              </p>
              <p className="text-3xl font-semibold tabular-nums">
                {formatTokenAmount(balance.usdtBaseUnits, TRON_USDT_DECIMALS)} USDT
              </p>
              <p className="text-sm text-muted-foreground tabular-nums">
                ≈ $
                {(Number(balance.usdtBaseUnits) / 10 ** TRON_USDT_DECIMALS).toLocaleString(
                  undefined,
                  { minimumFractionDigits: 2, maximumFractionDigits: 2 },
                )}{" "}
                · {formatTokenAmount(balance.trxSun, 6)} TRX for network fees
              </p>
              <p className="text-xs text-muted-foreground">
                Read from TronGrid's public API just now. Refresh by checking again — the free
                tier rate-limits, so this page does not poll.
              </p>
            </div>
            <div className="space-y-3">
              <div className="flex justify-center rounded-lg bg-white p-4">
                <QRCodeSVG value={checkedAddress} size={168} />
              </div>
              <p className="break-all font-mono text-xs">{checkedAddress}</p>
              <Button type="button" size="sm" variant="outline" onClick={copyAddress}>
                {copied ? <Check className="mr-1 h-3.5 w-3.5" /> : <Copy className="mr-1 h-3.5 w-3.5" />}
                {copied ? "Copied" : "Copy address"}
              </Button>
            </div>
          </div>
        )}

        <div className="flex items-start gap-2 rounded-md border border-yellow-500/40 bg-yellow-500/10 p-3 text-xs">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-yellow-600" />
          <span>
            Receive only <strong>Tron TRC-20</strong> USDT (Tether-issued, contract{" "}
            <span className="break-all font-mono">{TRON_USDT_CONTRACT}</span>) at a Tron address.
            EVM-chain USDT (0x… addresses) cannot be sent to a Tron address, and vice versa.
          </span>
        </div>
      </CardContent>
    </Card>
  );
};
