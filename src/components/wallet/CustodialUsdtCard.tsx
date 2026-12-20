// CustodialUsdtCard: the Binance-style custodial USD/USDT balance
// (workstream K) inside the multi-currency wallet. Balance, deposit
// address + QR per chain, queued withdrawals, real convert, activity.
//
// Honesty rules rendered here:
//   * not_configured / not_enabled states say so plainly — no fake
//     address, no fake balance, no fake convert.
//   * USDT is Tether's liability (BSC: Binance-Peg), not a bank
//     deposit; the issuer can freeze it. Said before deposit.
//   * Withdrawals queue for approval; pool-queued withdrawals say
//     the pool is being funded and can be cancelled.

import React, { useCallback, useEffect, useState } from "react";
import { QRCodeSVG } from "qrcode.react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import { useToast } from "@/hooks/use-toast";
import {
  ArrowLeftRight, Copy, Globe, Loader2, RefreshCw, TriangleAlert,
} from "lucide-react";
import {
  cancelUsdtWithdrawal,
  checkUsdtDeposits,
  createUsdtWithdrawal,
  fetchUsdtDepositInfo,
  formatMicro,
  listUsdtDeposits,
  listUsdtWithdrawals,
  type UsdtDepositInfo,
  type UsdtDepositRow,
  type UsdtWithdrawal,
} from "@/lib/usdtCustodial";
import {
  ASSET_META, executeStableConvert, fetchStableConfig, formatMinor,
  quoteStableConvert, type CustodialAsset, type StableQuote,
} from "@/lib/custodialWallet";
import {
  StepUpCodeField,
  useSendSafetyGate,
} from "@/components/security/SendSafetyGate";
import {
  usdtAmountToMicro,
  usdtDestinationWarning,
  usdtSafetyDestination,
} from "@/lib/sendSafety";

const ASSETS: CustodialAsset[] = ["BTC", "USDT", "USDC", "USD", "ZMW"];

const statusLabel = (status: string) =>
  ({
    queued: "Queued for approval",
    queued_pool: "Queued — pool funding",
    approved: "Approved",
    broadcast: "Broadcast",
    confirmed: "Confirmed",
    rejected: "Rejected (refunded)",
    cancelled: "Cancelled (refunded)",
    failed: "Failed (refunded)",
    detected: "Confirming",
    credited: "Credited",
    below_minimum: "Below minimum — not credited",
  })[status] ?? status;

export default function CustodialUsdtCard() {
  const { toast } = useToast();
  const [info, setInfo] = useState<UsdtDepositInfo | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [chainId, setChainId] = useState("tron");
  const [withdrawals, setWithdrawals] = useState<UsdtWithdrawal[]>([]);
  const [deposits, setDeposits] = useState<UsdtDepositRow[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [stableConvertEnabled, setStableConvertEnabled] = useState(false);

  const [wdChain, setWdChain] = useState("tron");
  const [wdAddress, setWdAddress] = useState("");
  const [wdAmount, setWdAmount] = useState("");
  const safetyGate = useSendSafetyGate();

  const [cvFrom, setCvFrom] = useState<CustodialAsset>("USDT");
  const [cvTo, setCvTo] = useState<CustodialAsset>("BTC");
  const [cvAmount, setCvAmount] = useState("");
  const [quote, setQuote] = useState<StableQuote | null>(null);

  const refresh = useCallback(async () => {
    try {
      const [nextInfo, wd, dep] = await Promise.all([
        fetchUsdtDepositInfo(),
        listUsdtWithdrawals().catch(() => ({ withdrawals: [] })),
        listUsdtDeposits().catch(() => []),
      ]);
      setInfo(nextInfo);
      setStableConvertEnabled((await fetchStableConfig().catch(() => null))?.convert_enabled === true);
      setWithdrawals(wd.withdrawals);
      setDeposits(dep);
      setLoadError(null);
    } catch (e) {
      setLoadError(
        e instanceof Error ? e.message : "Could not load USDT balance.",
      );
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const chain = info?.chains.find((c) => c.id === chainId);
  const family = chain ? info?.families[chain.family] : undefined;
  const address = family?.addresses.find((a) => a.chain === chainId)?.address;
  const anyConfigured = info?.configured.evm || info?.configured.tron;

  const run = async (key: string, fn: () => Promise<void>) => {
    setBusy(key);
    try {
      await fn();
    } catch (e) {
      toast({
        title: "Could not complete",
        description: e instanceof Error ? e.message : "Please try again.",
        variant: "destructive",
      });
    } finally {
      setBusy(null);
    }
  };

  return (
    <Card className="mt-6 overflow-hidden">
      <CardHeader className="pb-3">
        <div className="flex flex-wrap items-center gap-2">
          <CardTitle className="text-lg">Dollar balance (USDT)</CardTitle>
          <Badge variant="secondary">
            <Globe className="h-3 w-3 mr-1" /> Global
          </Badge>
          {info && !info.config.deposits_enabled && (
            <Badge variant="outline">Opening soon</Badge>
          )}
        </div>
        <CardDescription>
          Hold a dollar balance, deposit USDT on Tron, Ethereum and more,
          convert between BTC, USDT, USDC, USD and ZMW at live rates. Full wallet: /wallet/custodial.
        </CardDescription>
      </CardHeader>
      <CardContent>
        {loadError && (
          <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-4 text-sm">
            {loadError}
          </div>
        )}
        {!info && !loadError && (
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" /> Loading USDT balance…
          </div>
        )}
        {info && (
          <>
            <div className="flex flex-wrap items-end justify-between gap-3">
              <div>
                <p className="text-3xl font-bold tabular-nums">
                  {formatMicro(info.account.balance_micro)}{" "}
                  <span className="text-base font-medium text-muted-foreground">USDT</span>
                </p>
                <p className="text-sm text-muted-foreground">
                  Available {formatMicro(info.account.available_micro)} USDT
                  {info.account.reserved_micro > 0 &&
                    ` · Reserved ${formatMicro(info.account.reserved_micro)} USDT (queued withdrawals)`}
                </p>
              </div>
              <Button
                variant="outline"
                size="sm"
                disabled={busy !== null}
                onClick={() =>
                  run("check", async () => {
                    await checkUsdtDeposits();
                    await refresh();
                    toast({ title: "Deposit check complete" });
                  })
                }
              >
                <RefreshCw className="h-4 w-4 mr-2" /> Check deposits
              </Button>
            </div>

            {!anyConfigured && (
              <div className="mt-4 rounded-lg border border-amber-500/30 bg-amber-500/10 p-4 text-sm">
                USDT deposits are not configured yet — no deposit address
                exists and no balance can be credited until the platform
                finishes setup. Nothing here is simulated.
              </div>
            )}

            <Tabs defaultValue="deposit" className="mt-6">
              <TabsList>
                <TabsTrigger value="deposit">Deposit</TabsTrigger>
                <TabsTrigger value="withdraw">Withdraw</TabsTrigger>
                <TabsTrigger value="convert">Convert</TabsTrigger>
                <TabsTrigger value="activity">Activity</TabsTrigger>
              </TabsList>

              <TabsContent value="deposit" className="mt-4 space-y-4">
                <div>
                  <Label>Network</Label>
                  <Select value={chainId} onValueChange={setChainId}>
                    <SelectTrigger><SelectValue /></SelectTrigger>
                    <SelectContent>
                      {info.chains.map((c) => (
                        <SelectItem key={c.id} value={c.id}>
                          {c.label} — {c.deployment}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                {(family?.status === "not_configured" || family?.status === "not_enabled") && (
                  <p className="text-sm text-muted-foreground">
                    {family.message}
                  </p>
                )}
                {!info.config.deposits_enabled && (
                  <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-4 text-sm">
                    Deposits are opening soon. No deposit address is shown
                    until deposits are enabled — please do not send USDT
                    yet, as withdrawals are not open either.
                  </div>
                )}
                {info.config.deposits_enabled && address && chain && (
                  <div className="flex flex-col sm:flex-row gap-4">
                    <div className="rounded-lg bg-white p-3 self-start">
                      <QRCodeSVG value={address} size={168} />
                    </div>
                    <div className="space-y-2 min-w-0">
                      <p className="text-sm font-medium">
                        Your {chain.label} deposit address
                      </p>
                      <p className="break-all rounded bg-muted px-2 py-1 font-mono text-xs">
                        {address}
                      </p>
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => {
                          void navigator.clipboard.writeText(address);
                          toast({ title: "Address copied" });
                        }}
                      >
                        <Copy className="h-4 w-4 mr-2" /> Copy address
                      </Button>
                      <ul className="text-sm text-muted-foreground space-y-1">
                        <li>
                          Send only USDT on {chain.label} to this address.
                          Other tokens or networks will be lost.
                        </li>
                        <li>
                          Minimum deposit{" "}
                          {formatMicro(info.config.min_deposit_micro)} USDT ·
                          credited after {chain.required_confirmations}{" "}
                          confirmations.
                        </li>
                      </ul>
                    </div>
                  </div>
                )}
                <div className="flex gap-2 rounded-lg border border-border bg-muted/40 p-3 text-sm text-muted-foreground">
                  <TriangleAlert className="h-4 w-4 shrink-0 mt-0.5" />
                  <p>
                    USDT is issued by Tether (on BNB Smart Chain, by
                    Binance) — it is not a bank deposit and the issuer can
                    freeze tokens. Your BMaGlass balance is backed by USDT
                    held in platform wallets; withdrawals are queued and
                    approved before broadcast.
                  </p>
                </div>
              </TabsContent>

              <TabsContent value="withdraw" className="mt-4 space-y-4">
                {!info.config.withdrawals_enabled && (
                  <p className="text-sm text-muted-foreground">
                    Withdrawals are not enabled yet. They open once the
                    withdrawal pool is funded — your balance stays visible
                    and untouched until then.
                  </p>
                )}
                <div className="grid gap-3 sm:grid-cols-3">
                  <div>
                    <Label>Network</Label>
                    <Select value={wdChain} onValueChange={setWdChain}>
                      <SelectTrigger><SelectValue /></SelectTrigger>
                      <SelectContent>
                        {info.chains.map((c) => (
                          <SelectItem key={c.id} value={c.id}>{c.label}</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="sm:col-span-2">
                    <Label>Destination address</Label>
                    <Input
                      value={wdAddress}
                      onChange={(e) => setWdAddress(e.target.value)}
                      placeholder="Paste the receiving wallet address"
                    />
                  </div>
                  <div>
                    <Label>Amount (USDT)</Label>
                    <Input
                      value={wdAmount}
                      onChange={(e) => setWdAmount(e.target.value)}
                      inputMode="decimal"
                      placeholder={`Min ${formatMicro(info.config.min_withdraw_micro)}`}
                    />
                  </div>
                </div>
                {(() => {
                  const wdChainMeta = info.chains.find((c) => c.id === wdChain);
                  const warning = wdChainMeta
                    ? usdtDestinationWarning(wdChain, wdChainMeta.label, wdAddress)
                    : null;
                  return warning ? (
                    <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-sm">
                      {warning}
                    </div>
                  ) : (
                    <p className="text-sm text-muted-foreground">
                      Double-check the network: EVM networks (Ethereum,
                      Base, Polygon, Arbitrum, BNB Smart Chain) share the
                      same 0x address format, so an address alone cannot
                      tell us which one you meant. USDT sent on the wrong
                      network may be unrecoverable.
                    </p>
                  );
                })()}
                <p className="text-sm text-muted-foreground">
                  Identity verification is required. The amount is reserved
                  immediately and the withdrawal queues for approval; you
                  can cancel before approval for a full refund.
                </p>
                {safetyGate.stepUpNeeded && <StepUpCodeField gate={safetyGate} />}
                <Button
                  disabled={
                    busy !== null || !info.config.withdrawals_enabled ||
                    !wdAddress || !wdAmount
                  }
                  onClick={() =>
                    run("withdraw", async () => {
                      // Send-safety gate (migration 20261292).
                      const wdChainMeta = info.chains.find(
                        (c) => c.id === wdChain,
                      );
                      const warning = wdChainMeta
                        ? usdtDestinationWarning(
                            wdChain,
                            wdChainMeta.label,
                            wdAddress,
                          )
                        : null;
                      if (warning) throw new Error(warning);
                      const micro = usdtAmountToMicro(wdAmount.trim());
                      if (micro === null) {
                        throw new Error("Enter a valid USDT amount.");
                      }
                      if (
                        !(await safetyGate.pass(
                          usdtSafetyDestination(wdChain, wdAddress),
                          micro,
                          "usdt",
                        ))
                      ) {
                        return;
                      }
                      const result = await createUsdtWithdrawal({
                        chain: wdChain,
                        toAddress: wdAddress.trim(),
                        amount: wdAmount.trim(),
                      });
                      toast({
                        title: "Withdrawal queued",
                        description: result.message,
                      });
                      setWdAmount("");
                      await refresh();
                    })
                  }
                >
                  {busy === "withdraw" && (
                    <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                  )}
                  Queue withdrawal
                </Button>
                {withdrawals.length > 0 && (
                  <div className="space-y-2">
                    {withdrawals.map((w) => (
                      <div
                        key={w.id}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border p-3 text-sm"
                      >
                        <div className="min-w-0">
                          <p className="font-medium">
                            {formatMicro(w.amount_micro)} USDT · {w.chain}
                          </p>
                          <p className="break-all text-xs text-muted-foreground">
                            To {w.to_address}
                            {w.tx_hash && ` · tx ${w.tx_hash}`}
                          </p>
                        </div>
                        <div className="flex items-center gap-2">
                          <Badge variant="secondary">{statusLabel(w.status)}</Badge>
                          {(w.status === "queued" || w.status === "queued_pool") && (
                            <Button
                              variant="outline"
                              size="sm"
                              disabled={busy !== null}
                              onClick={() =>
                                run(`cancel-${w.id}`, async () => {
                                  await cancelUsdtWithdrawal(w.id);
                                  toast({ title: "Withdrawal cancelled and refunded" });
                                  await refresh();
                                })
                              }
                            >
                              Cancel
                            </Button>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </TabsContent>

              <TabsContent value="convert" className="mt-4 space-y-4">
                {!stableConvertEnabled && (
                  <p className="text-sm text-muted-foreground">
                    Convert opens once the USDT pool is funded, so every
                    conversion is backed by real balances — never a
                    simulated swap.
                  </p>
                )}
                <div className="grid gap-3 sm:grid-cols-4">
                  <div>
                    <Label>From</Label>
                    <Select
                      value={cvFrom}
                      onValueChange={(v) => { setCvFrom(v as CustodialAsset); setQuote(null); }}
                    >
                      <SelectTrigger><SelectValue /></SelectTrigger>
                      <SelectContent>
                        {ASSETS.map((a) => (
                          <SelectItem key={a} value={a}>{a}</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <div>
                    <Label>Amount</Label>
                    <Input
                      value={cvAmount}
                      onChange={(e) => { setCvAmount(e.target.value); setQuote(null); }}
                      inputMode="decimal"
                    />
                  </div>
                  <div>
                    <Label>To</Label>
                    <Select
                      value={cvTo}
                      onValueChange={(v) => { setCvTo(v as CustodialAsset); setQuote(null); }}
                    >
                      <SelectTrigger><SelectValue /></SelectTrigger>
                      <SelectContent>
                        {ASSETS.filter((a) => a !== cvFrom).map((a) => (
                          <SelectItem key={a} value={a}>{a}</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="flex items-end">
                    <Button
                      variant="outline"
                      disabled={busy !== null || !cvAmount || !stableConvertEnabled}
                      onClick={() =>
                        run("quote", async () => {
                          const result = await quoteStableConvert({
                            from: cvFrom, to: cvTo, amount: cvAmount.trim(),
                          });
                          setQuote(result.quote);
                        })
                      }
                    >
                      <ArrowLeftRight className="h-4 w-4 mr-2" /> Get live quote
                    </Button>
                  </div>
                </div>
                {quote && (
                  <div className="rounded-lg bg-muted/50 p-4 space-y-1 text-sm">
                    <p className="font-semibold">
                      {formatMinor(quote.from_minor, ASSET_META[quote.from_asset].decimals)} {quote.from_asset} → {formatMinor(quote.net_to_minor, ASSET_META[quote.to_asset].decimals)} {quote.to_asset}
                    </p>
                    <p className="text-muted-foreground">
                      Rate 1 {quote.from_asset} = {Number(quote.rate).toLocaleString(undefined, { maximumFractionDigits: 8 })}{" "}
                      {quote.to_asset} · as of{" "}
                      {new Date(quote.rate_as_of).toLocaleTimeString()}
                      {` · fee ${formatMinor(quote.fee_to_minor, ASSET_META[quote.to_asset].decimals)} ${quote.to_asset} (${(quote.fee_bps / 100).toFixed(2)}%) · expires ${new Date(quote.expires_at).toLocaleTimeString()}`}
                    </p>
                    <Button
                      className="mt-2"
                      disabled={busy !== null}
                      onClick={() =>
                        run("convert", async () => {
                          await executeStableConvert(quote.id);
                          toast({ title: "Conversion complete" });
                          setQuote(null);
                          setCvAmount("");
                          await refresh();
                        })
                      }
                    >
                      {busy === "convert" && (
                        <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                      )}
                      Convert now
                    </Button>
                  </div>
                )}
              </TabsContent>

              <TabsContent value="activity" className="mt-4 space-y-2">
                {deposits.length === 0 && withdrawals.length === 0 && (
                  <p className="text-sm text-muted-foreground">
                    No USDT deposits or withdrawals yet.
                  </p>
                )}
                {deposits.map((d) => (
                  <div
                    key={d.id}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border p-3 text-sm"
                  >
                    <div className="min-w-0">
                      <p className="font-medium">
                        Deposit {formatMicro(d.amount_micro)} USDT · {d.chain}
                      </p>
                      <p className="break-all text-xs text-muted-foreground">
                        {d.tx_hash} · {d.confirmations}/{d.required_confirmations} confirmations
                      </p>
                    </div>
                    <Badge variant="secondary">{statusLabel(d.status)}</Badge>
                  </div>
                ))}
              </TabsContent>
            </Tabs>
          </>
        )}
      </CardContent>
    </Card>
  );
}
