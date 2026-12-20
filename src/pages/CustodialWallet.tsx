// CustodialWallet: Binance-like custodial account — BTC / USDT /
// USDC / USD / ZMW in one place. Overview, asset detail, deposit
// (network selector; address/QR ONLY when configured+enabled),
// withdraw (allowlist, fee shown pre-confirm, TOTP step-up,
// velocity), convert (persisted quote -> execute via
// stablecoin-convert), history with filters, aggregate PoR.
//
// Send and Receive are always visible (CEO rule) — gating changes
// what the panels say, never whether the buttons exist. Dark is
// the app default; layout fits 360-430px phones, widens on tablet.
// No fake balances, prices, addresses or claims: gated states say
// so, unknown values say "unavailable"/"not observed".

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router";
import { QRCodeSVG } from "qrcode.react";
import Header from "@/components/Header";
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
  ArrowDownLeft, ArrowLeftRight, ArrowUpRight, Copy, Globe, Loader2,
  MapPin, RefreshCw, ShieldCheck, TriangleAlert,
} from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/contexts/AuthContext";
import { useBitcoinWallet } from "@/hooks/useBitcoinWallet";
import {
  cancelUsdtWithdrawal, checkUsdtDeposits, createUsdtWithdrawal,
  fetchUsdtDepositInfo, formatMicro, listUsdtDeposits, listUsdtWithdrawals,
  type UsdtDepositInfo, type UsdtDepositRow, type UsdtWithdrawal,
} from "@/lib/usdtCustodial";
import {
  ASSET_META, ASSET_ORDER, depositGate, executeStableConvert,
  fetchLatestPor, fetchStableConfig, fetchUsdcAccount, fetchUsdtLimits,
  fetchWithdrawFees, filterHistory, formatMinor, listConvertHistory,
  quoteStableConvert, velocityUsed, withdrawSummary,
  type ConvertHistoryRow, type CustodialAsset, type HistoryEntry,
  type HistoryKind, type PorSnapshot, type StableConfig, type StableQuote,
  type UsdcAccount, type UsdtLimits,
} from "@/lib/custodialWallet";
import {
  StepUpCodeField, useSendSafetyGate,
} from "@/components/security/SendSafetyGate";
import { WithdrawalAllowlistCard } from "@/components/security/WithdrawalAllowlistCard";
import {
  usdtAmountToMicro, usdtDestinationWarning, usdtSafetyDestination,
} from "@/lib/sendSafety";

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
    reorged: "Reorganised — not credited",
  })[status] ?? status;

interface FiatBalances { USD: number | null; ZMW: number | null }

export default function CustodialWallet() {
  const { toast } = useToast();
  const { user } = useAuth();
  const { wallet: btcWallet, isLoading: btcLoading } = useBitcoinWallet();
  const [info, setInfo] = useState<UsdtDepositInfo | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [usdc, setUsdc] = useState<UsdcAccount | null>(null);
  const [fiat, setFiat] = useState<FiatBalances>({ USD: null, ZMW: null });
  const [stableCfg, setStableCfg] = useState<StableConfig | null>(null);
  const [limits, setLimits] = useState<UsdtLimits>({
    daily_withdraw_limit_micro: null, daily_withdraw_count_limit: null,
  });
  const [fees, setFees] = useState<Record<string, number>>({});
  const [por, setPor] = useState<PorSnapshot | null>(null);
  const [withdrawals, setWithdrawals] = useState<UsdtWithdrawal[]>([]);
  const [deposits, setDeposits] = useState<UsdtDepositRow[]>([]);
  const [converts, setConverts] = useState<ConvertHistoryRow[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [selected, setSelected] = useState<CustodialAsset>("USDT");
  const [tab, setTab] = useState("deposit");
  const actionsRef = useRef<HTMLDivElement>(null);

  const [chainId, setChainId] = useState("tron");
  const [wdChain, setWdChain] = useState("tron");
  const [wdAddress, setWdAddress] = useState("");
  const [wdAmount, setWdAmount] = useState("");
  const safetyGate = useSendSafetyGate();

  const [cvFrom, setCvFrom] = useState<CustodialAsset>("USDT");
  const [cvTo, setCvTo] = useState<CustodialAsset>("BTC");
  const [cvAmount, setCvAmount] = useState("");
  const [quote, setQuote] = useState<StableQuote | null>(null);
  const [quoteSecsLeft, setQuoteSecsLeft] = useState<number | null>(null);

  const [histKind, setHistKind] = useState<HistoryKind | "all">("all");
  const [histAsset, setHistAsset] = useState<CustodialAsset | "all">("all");
  const [histQuery, setHistQuery] = useState("");

  const refresh = useCallback(async () => {
    try {
      const [nextInfo, wd, dep, cv, cfg, lim, feeMap, usdcAcct, porSnap] =
        await Promise.all([
          fetchUsdtDepositInfo(),
          listUsdtWithdrawals().catch(() => ({ withdrawals: [] })),
          listUsdtDeposits().catch(() => []),
          listConvertHistory().catch(() => []),
          fetchStableConfig().catch(() => null),
          fetchUsdtLimits().catch(() => ({
            daily_withdraw_limit_micro: null, daily_withdraw_count_limit: null,
          })),
          fetchWithdrawFees().catch(() => ({})),
          fetchUsdcAccount().catch(() => null),
          fetchLatestPor().catch(() => null),
        ]);
      setInfo(nextInfo);
      setWithdrawals(wd.withdrawals);
      setDeposits(dep);
      setConverts(cv);
      setStableCfg(cfg);
      setLimits(lim);
      setFees(feeMap);
      setUsdc(usdcAcct);
      setPor(porSnap);
      setLoadError(null);
      if (user) {
        const { data } = await supabase
          .from("wallets")
          .select("currency, balance")
          .eq("user_id", user.id)
          .is("account_id", null)
          .in("currency", ["USD", "ZMW"]);
        const next: FiatBalances = { USD: null, ZMW: null };
        for (const row of data ?? []) {
          if (row.currency === "USD" || row.currency === "ZMW") {
            next[row.currency] = Math.round(Number(row.balance) * 100);
          }
        }
        setFiat(next);
      }
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : "Could not load your custodial wallet.");
    }
  }, [user]);

  useEffect(() => { void refresh(); }, [refresh]);

  useEffect(() => {
    if (!quote) { setQuoteSecsLeft(null); return; }
    const tick = () =>
      setQuoteSecsLeft(Math.max(0, Math.floor((new Date(quote.expires_at).getTime() - Date.now()) / 1000)));
    tick();
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  }, [quote]);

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

  const goTab = (next: string) => {
    setTab(next);
    actionsRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  // Balances in minor units; null = unavailable (never shown as 0).
  const balances: Record<CustodialAsset, { total: number | null; available: number | null; reserved: number | null }> = {
    BTC: {
      total: btcWallet ? btcWallet.balance_sats : btcLoading ? null : 0,
      available: btcWallet ? btcWallet.available_sats : btcLoading ? null : 0,
      reserved: btcWallet ? btcWallet.balance_sats - btcWallet.available_sats : null,
    },
    USDT: {
      total: info ? info.account.balance_micro : null,
      available: info ? info.account.available_micro : null,
      reserved: info ? info.account.reserved_micro : null,
    },
    USDC: {
      total: usdc ? usdc.balance_minor : 0,
      available: usdc ? usdc.balance_minor - usdc.reserved_minor : 0,
      reserved: usdc ? usdc.reserved_minor : 0,
    },
    USD: { total: fiat.USD, available: fiat.USD, reserved: null },
    ZMW: { total: fiat.ZMW, available: fiat.ZMW, reserved: null },
  };

  const gate = depositGate(info, chainId);
  const chain = info?.chains.find((c) => c.id === chainId);
  const wdFeeMicro = fees[wdChain];
  const wdMicro = wdAmount.trim() ? usdtAmountToMicro(wdAmount.trim()) : null;
  const wdSummary =
    wdMicro !== null && wdFeeMicro !== undefined
      ? withdrawSummary(BigInt(wdMicro), BigInt(Math.trunc(wdFeeMicro)))
      : null;
  const velocity = useMemo(() => velocityUsed(withdrawals, Date.now()), [withdrawals]);

  const history: HistoryEntry[] = useMemo(() => {
    const entries: HistoryEntry[] = [
      ...deposits.map((d) => ({
        id: `dep-${d.id}`, kind: "deposit" as const, asset: "USDT" as const,
        title: `Deposit ${formatMicro(d.amount_micro)} USDT · ${d.chain}`,
        detail: `${d.tx_hash} · ${d.confirmations}/${d.required_confirmations} confirmations`,
        status: statusLabel(d.status), createdAt: d.created_at,
      })),
      ...withdrawals.map((w) => ({
        id: `wd-${w.id}`, kind: "withdrawal" as const, asset: "USDT" as const,
        title: `Withdraw ${formatMicro(w.amount_micro)} USDT · ${w.chain}`,
        detail: `To ${w.to_address} · fee ${formatMicro(w.fee_micro)} USDT${w.tx_hash ? ` · tx ${w.tx_hash}` : ""}`,
        status: statusLabel(w.status), createdAt: w.created_at,
      })),
      ...converts.map((c) => ({
        id: `cv-${c.id}`, kind: "convert" as const, asset: c.from_asset,
        title: `Convert ${formatMinor(c.from_minor, ASSET_META[c.from_asset].decimals)} ${c.from_asset} → ${formatMinor(c.net_to_minor, ASSET_META[c.to_asset].decimals)} ${c.to_asset}`,
        detail: `Fee ${formatMinor(c.fee_to_minor, ASSET_META[c.to_asset].decimals)} ${c.to_asset} (${(c.fee_bps / 100).toFixed(2)}%) · rate ${c.rate}`,
        status: "Completed", createdAt: c.created_at,
      })),
    ];
    return filterHistory(entries, { kind: histKind, asset: histAsset, query: histQuery });
  }, [deposits, withdrawals, converts, histKind, histAsset, histQuery]);

  const convertEnabled = stableCfg?.convert_enabled === true;
  const meta = ASSET_META[selected];
  const sel = balances[selected];

  return (
    <div className="min-h-screen flex flex-col bg-background text-foreground">
      <Header />
      <main className="flex-1 w-full max-w-[1100px] mx-auto px-4 sm:px-6 pt-6 pb-28 sm:pb-16">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <h1 className="text-2xl font-semibold tracking-tight">Custodial Wallet</h1>
            <p className="text-sm text-muted-foreground max-w-[640px]">
              BTC, USDT, USDC, USD and ZMW in one BMaGlass account. Deposit,
              withdraw and convert — every fee shown before you confirm, and
              anything not yet open says so instead of simulating.
            </p>
          </div>
          <Button variant="outline" size="sm" disabled={busy !== null}
            onClick={() => run("check", async () => {
              await checkUsdtDeposits().catch(() => null);
              await refresh();
              toast({ title: "Balances refreshed" });
            })}>
            <RefreshCw className="h-4 w-4 mr-2" /> Refresh
          </Button>
        </div>

        {/* Send / Receive — always visible, never gated away. */}
        <div className="mt-5 grid grid-cols-3 gap-2 sm:max-w-[520px]">
          <Button className="h-11" onClick={() => goTab("withdraw")}>
            <ArrowUpRight className="h-4 w-4 mr-1.5" /> Send
          </Button>
          <Button className="h-11" variant="secondary" onClick={() => goTab("deposit")}>
            <ArrowDownLeft className="h-4 w-4 mr-1.5" /> Receive
          </Button>
          <Button className="h-11" variant="outline" onClick={() => goTab("convert")}>
            <ArrowLeftRight className="h-4 w-4 mr-1.5" /> Convert
          </Button>
        </div>

        {loadError && (
          <div className="mt-4 rounded-lg border border-amber-500/30 bg-amber-500/10 p-4 text-sm">
            {loadError}
          </div>
        )}
        {!info && !loadError && (
          <div className="mt-6 flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" /> Loading your wallet…
          </div>
        )}

        {/* ── Overview ─────────────────────────────────────────── */}
        <Card className="mt-6">
          <CardHeader className="pb-2">
            <CardTitle className="text-base">Assets</CardTitle>
            <CardDescription>
              Tap an asset for detail. Balances are your real custodial
              balances — no estimated or simulated amounts.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-1.5">
            {ASSET_ORDER.map((asset) => {
              const m = ASSET_META[asset];
              const b = balances[asset];
              const active = selected === asset;
              return (
                <button key={asset} type="button" onClick={() => setSelected(asset)}
                  aria-pressed={active}
                  className={`w-full flex items-center justify-between gap-3 rounded-lg border p-3 text-left transition-colors ${
                    active ? "border-primary/60 bg-primary/5" : "border-border hover:bg-muted/40"
                  }`}>
                  <span className="min-w-0">
                    <span className="flex flex-wrap items-center gap-2">
                      <span className="font-semibold">{asset}</span>
                      <span className="text-sm text-muted-foreground">{m.name}</span>
                      <Badge variant="secondary" className="text-[10px]">
                        {m.scope === "Global"
                          ? <><Globe className="h-3 w-3 mr-1" />Global</>
                          : <><MapPin className="h-3 w-3 mr-1" />Zambia</>}
                      </Badge>
                      {asset === "USDT" && info && !info.config.deposits_enabled && (
                        <Badge variant="outline" className="text-[10px]">Deposits opening soon</Badge>
                      )}
                      {asset === "USDC" && (
                        <Badge variant="outline" className="text-[10px]">Deposit/withdraw not open</Badge>
                      )}
                    </span>
                    <span className="block text-xs text-muted-foreground mt-0.5">
                      Available {formatMinor(b.available, m.decimals)} {asset}
                      {b.reserved !== null && b.reserved > 0 &&
                        ` · Reserved ${formatMinor(b.reserved, m.decimals)} ${asset}`}
                    </span>
                  </span>
                  <span className="text-right shrink-0">
                    <span className="block font-semibold tabular-nums break-all">
                      {formatMinor(b.total, m.decimals)}
                    </span>
                    <span className="block text-xs text-muted-foreground">{asset}</span>
                  </span>
                </button>
              );
            })}
          </CardContent>
        </Card>

        {/* ── Asset detail ─────────────────────────────────────── */}
        <Card className="mt-4">
          <CardHeader className="pb-2">
            <CardTitle className="text-base">
              {meta.asset} · {meta.name}
            </CardTitle>
            <CardDescription>{meta.issuerNote}</CardDescription>
          </CardHeader>
          <CardContent className="text-sm space-y-2">
            <div className="grid grid-cols-1 min-[420px]:grid-cols-3 gap-2">
              <div className="rounded-lg bg-muted/40 p-3">
                <p className="text-xs text-muted-foreground">Total</p>
                <p className="font-semibold tabular-nums break-all">
                  {formatMinor(sel.total, meta.decimals)} {meta.asset}
                </p>
              </div>
              <div className="rounded-lg bg-muted/40 p-3">
                <p className="text-xs text-muted-foreground">Available</p>
                <p className="font-semibold tabular-nums break-all">
                  {formatMinor(sel.available, meta.decimals)} {meta.asset}
                </p>
              </div>
              <div className="rounded-lg bg-muted/40 p-3">
                <p className="text-xs text-muted-foreground">Reserved</p>
                <p className="font-semibold tabular-nums break-all">
                  {sel.reserved === null ? "—" : `${formatMinor(sel.reserved, meta.decimals)} ${meta.asset}`}
                </p>
              </div>
            </div>
            {selected === "BTC" && (
              <p className="text-muted-foreground">
                Bitcoin send/receive (Lightning + on-chain) lives in your{" "}
                <Link className="underline" to="/bitcoin-wallet">Bitcoin wallet</Link> —
                the same custodial BTC balance shown here.
              </p>
            )}
            {selected === "USDC" && (
              <p className="text-muted-foreground">
                USDC deposits and withdrawals are not open yet — the watcher
                and withdrawal loop are still being built, so no deposit
                address exists. USDC can only arrive by convert once convert
                is enabled and the USDC pool is funded.
              </p>
            )}
            {(selected === "USD" || selected === "ZMW") && (
              <p className="text-muted-foreground">
                {sel.total === null
                  ? `No main ${selected} wallet yet — it is created when funds first arrive (for example by convert).`
                  : `Your main ${selected} wallet. Manage fiat wallets in `}
                {sel.total !== null && (
                  <Link className="underline" to="/multi-currency">Multi-currency</Link>
                )}
                {sel.total !== null && "."}
              </p>
            )}
            {selected === "USDT" && info && (
              <p className="text-muted-foreground">
                Networks: {info.chains.map((c) => c.label).join(", ")}. Minimum
                deposit {formatMicro(info.config.min_deposit_micro)} USDT ·
                minimum withdrawal {formatMicro(info.config.min_withdraw_micro)} USDT
                {info.config.max_withdraw_micro !== null &&
                  ` · maximum ${formatMicro(info.config.max_withdraw_micro)} USDT`}.
              </p>
            )}
          </CardContent>
        </Card>

        {/* ── Actions ──────────────────────────────────────────── */}
        <div ref={actionsRef} className="scroll-mt-20">
          <Card className="mt-4">
            <CardContent className="pt-4">
              <Tabs value={tab} onValueChange={setTab}>
                <TabsList className="grid w-full grid-cols-4">
                  <TabsTrigger value="deposit">Receive</TabsTrigger>
                  <TabsTrigger value="withdraw">Send</TabsTrigger>
                  <TabsTrigger value="convert">Convert</TabsTrigger>
                  <TabsTrigger value="history">History</TabsTrigger>
                </TabsList>

                {/* Deposit */}
                <TabsContent value="deposit" className="mt-4 space-y-4">
                  <div>
                    <Label htmlFor="dep-network">Network (USDT)</Label>
                    <Select value={chainId} onValueChange={setChainId}>
                      <SelectTrigger id="dep-network"><SelectValue /></SelectTrigger>
                      <SelectContent>
                        {(info?.chains ?? []).map((c) => (
                          <SelectItem key={c.id} value={c.id}>
                            {c.label} — {c.deployment}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  {!gate.showAddress && (
                    <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-4 text-sm" role="status">
                      {gate.reason}
                    </div>
                  )}
                  {gate.showAddress && gate.address && chain && info && (
                    <div className="flex flex-col sm:flex-row gap-4">
                      <div className="rounded-lg bg-white p-3 self-start">
                        <QRCodeSVG value={gate.address} size={168} />
                      </div>
                      <div className="space-y-2 min-w-0">
                        <p className="text-sm font-medium">Your {chain.label} deposit address</p>
                        <p className="break-all rounded bg-muted px-2 py-1 font-mono text-xs">{gate.address}</p>
                        <Button variant="outline" size="sm" onClick={() => {
                          void navigator.clipboard.writeText(gate.address!);
                          toast({ title: "Address copied" });
                        }}>
                          <Copy className="h-4 w-4 mr-2" /> Copy address
                        </Button>
                        <ul className="text-sm text-muted-foreground space-y-1">
                          <li>Send only USDT on {chain.label} to this address. Other tokens or networks will be lost.</li>
                          <li>
                            Minimum deposit {formatMicro(info.config.min_deposit_micro)} USDT ·
                            credited after {chain.required_confirmations} confirmations
                            (larger deposits wait longer).
                          </li>
                        </ul>
                      </div>
                    </div>
                  )}
                  <div className="flex gap-2 rounded-lg border border-border bg-muted/40 p-3 text-sm text-muted-foreground">
                    <TriangleAlert className="h-4 w-4 shrink-0 mt-0.5" />
                    <p>
                      Custodial means BMaGlass holds the keys for this balance.
                      Private keys are never stored on the server — deposit
                      addresses are watch-only and withdrawals are approved
                      and signed offline. USDT is Tether's liability (BSC:
                      Binance-Peg), not a bank deposit; the issuer can freeze it.
                    </p>
                  </div>
                  <p className="text-sm text-muted-foreground">
                    Receiving Bitcoin? Use your{" "}
                    <Link className="underline" to="/bitcoin-wallet">Bitcoin wallet</Link>.
                    USDC deposits are not open yet — no address exists.
                  </p>
                </TabsContent>

                {/* Withdraw */}
                <TabsContent value="withdraw" className="mt-4 space-y-4">
                  {info && !info.config.withdrawals_enabled && (
                    <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-4 text-sm" role="status">
                      USDT withdrawals are not enabled yet. They open once the
                      withdrawal pool is funded — your balance stays visible
                      and untouched until then. The form below shows the real
                      fees and limits that will apply.
                    </div>
                  )}
                  <div className="grid gap-3 sm:grid-cols-3">
                    <div>
                      <Label htmlFor="wd-network">Network</Label>
                      <Select value={wdChain} onValueChange={setWdChain}>
                        <SelectTrigger id="wd-network"><SelectValue /></SelectTrigger>
                        <SelectContent>
                          {(info?.chains ?? []).map((c) => (
                            <SelectItem key={c.id} value={c.id}>
                              {c.label}
                              {fees[c.id] !== undefined && ` · fee ${formatMicro(fees[c.id])} USDT`}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                    <div className="sm:col-span-2">
                      <Label htmlFor="wd-address">Destination address</Label>
                      <Input id="wd-address" value={wdAddress}
                        onChange={(e) => setWdAddress(e.target.value)}
                        placeholder="Paste the receiving wallet address"
                        autoComplete="off" />
                    </div>
                    <div>
                      <Label htmlFor="wd-amount">Amount (USDT)</Label>
                      <Input id="wd-amount" value={wdAmount}
                        onChange={(e) => setWdAmount(e.target.value)}
                        inputMode="decimal"
                        placeholder={info ? `Min ${formatMicro(info.config.min_withdraw_micro)}` : "0.00"} />
                    </div>
                    <div className="sm:col-span-2 flex items-end">
                      <p className="text-sm text-muted-foreground">
                        Available {formatMinor(balances.USDT.available, 6)} USDT
                        {wdFeeMicro !== undefined &&
                          <> · Network fee <span className="font-medium text-foreground">{formatMicro(wdFeeMicro)} USDT</span> (charged on top)</>}
                      </p>
                    </div>
                  </div>

                  {(() => {
                    const m = info?.chains.find((c) => c.id === wdChain);
                    const warning = m && wdAddress
                      ? usdtDestinationWarning(wdChain, m.label, wdAddress)
                      : null;
                    return warning ? (
                      <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-sm">{warning}</div>
                    ) : (
                      <p className="text-sm text-muted-foreground">
                        Double-check the network: EVM networks share the same
                        0x address format, so an address alone cannot tell us
                        which one you meant. USDT sent on the wrong network
                        may be unrecoverable.
                      </p>
                    );
                  })()}

                  {wdSummary && (
                    <div className="rounded-lg bg-muted/50 p-4 text-sm space-y-1" aria-label="Withdrawal summary">
                      <div className="flex justify-between"><span className="text-muted-foreground">You send</span><span className="tabular-nums">{formatMinor(wdSummary.amountMicro, 6)} USDT</span></div>
                      <div className="flex justify-between"><span className="text-muted-foreground">Network fee</span><span className="tabular-nums">{formatMinor(wdSummary.feeMicro, 6)} USDT</span></div>
                      <div className="flex justify-between font-semibold"><span>Total debited</span><span className="tabular-nums">{formatMinor(wdSummary.totalDebitMicro, 6)} USDT</span></div>
                      <div className="flex justify-between"><span className="text-muted-foreground">Destination receives</span><span className="tabular-nums">{formatMinor(wdSummary.receiveMicro, 6)} USDT</span></div>
                    </div>
                  )}

                  <div className="rounded-lg border border-border p-3 text-sm space-y-1">
                    <p className="font-medium flex items-center gap-2">
                      <ShieldCheck className="h-4 w-4" /> Safety checks before this can leave
                    </p>
                    <ul className="text-muted-foreground space-y-1 list-disc pl-5">
                      <li>Identity verification (KYC) and account-not-frozen are rechecked when you queue and again at approval.</li>
                      <li>If your withdrawal allowlist is on, the destination must be listed for this exact network (24-hour cooling-off for new entries) — manage it below.</li>
                      <li>Large withdrawals need your authenticator (TOTP) code as a step-up.</li>
                      <li>
                        Rolling 24-hour velocity: used {formatMinor(velocity.usedMicro, 6)} USDT
                        {limits.daily_withdraw_limit_micro !== null &&
                          <> of {formatMicro(limits.daily_withdraw_limit_micro)} USDT</>}
                        {" "}· {velocity.count} withdrawal{velocity.count === 1 ? "" : "s"}
                        {limits.daily_withdraw_count_limit !== null &&
                          <> of {limits.daily_withdraw_count_limit}</>} in the last 24 hours.
                      </li>
                      <li>The amount + fee is reserved immediately; the withdrawal queues for approval and offline signing. You can cancel before approval for a full refund.</li>
                    </ul>
                  </div>

                  {safetyGate.stepUpNeeded && <StepUpCodeField gate={safetyGate} />}

                  <Button className="w-full sm:w-auto h-11"
                    disabled={busy !== null || !info?.config.withdrawals_enabled || !wdAddress || !wdAmount}
                    onClick={() => run("withdraw", async () => {
                      const m = info?.chains.find((c) => c.id === wdChain);
                      const warning = m ? usdtDestinationWarning(wdChain, m.label, wdAddress) : null;
                      if (warning) throw new Error(warning);
                      const micro = usdtAmountToMicro(wdAmount.trim());
                      if (micro === null) throw new Error("Enter a valid USDT amount.");
                      if (!(await safetyGate.pass(usdtSafetyDestination(wdChain, wdAddress), micro, "usdt"))) return;
                      const result = await createUsdtWithdrawal({
                        chain: wdChain, toAddress: wdAddress.trim(), amount: wdAmount.trim(),
                      });
                      toast({ title: "Withdrawal queued", description: result.message });
                      setWdAmount("");
                      await refresh();
                    })}>
                    {busy === "withdraw" && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}
                    Queue withdrawal
                  </Button>

                  <WithdrawalAllowlistCard />

                  {withdrawals.length > 0 && (
                    <div className="space-y-2">
                      <p className="text-sm font-medium">Your USDT withdrawals</p>
                      {withdrawals.map((w) => (
                        <div key={w.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border p-3 text-sm">
                          <div className="min-w-0">
                            <p className="font-medium">
                              {formatMicro(w.amount_micro)} USDT · {w.chain} · fee {formatMicro(w.fee_micro)}
                            </p>
                            <p className="break-all text-xs text-muted-foreground">
                              To {w.to_address}{w.tx_hash && ` · tx ${w.tx_hash}`}
                            </p>
                          </div>
                          <div className="flex items-center gap-2">
                            <Badge variant="secondary">{statusLabel(w.status)}</Badge>
                            {(w.status === "queued" || w.status === "queued_pool") && (
                              <Button variant="outline" size="sm" disabled={busy !== null}
                                onClick={() => run(`cancel-${w.id}`, async () => {
                                  await cancelUsdtWithdrawal(w.id);
                                  toast({ title: "Withdrawal cancelled and refunded" });
                                  await refresh();
                                })}>
                                Cancel
                              </Button>
                            )}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </TabsContent>

                {/* Convert */}
                <TabsContent value="convert" className="mt-4 space-y-4">
                  {!convertEnabled && (
                    <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-4 text-sm" role="status">
                      Convert is not enabled yet. It opens once the stablecoin
                      pools and fiat/BTC float are funded, so every conversion
                      is backed by real balances — never a simulated swap.
                      {stableCfg &&
                        <> Current convert fee setting: {(stableCfg.convert_fee_bps / 100).toFixed(2)}%.</>}
                    </div>
                  )}
                  <div className="grid gap-3 sm:grid-cols-4">
                    <div>
                      <Label htmlFor="cv-from">From</Label>
                      <Select value={cvFrom} onValueChange={(v) => { setCvFrom(v as CustodialAsset); setQuote(null); }}>
                        <SelectTrigger id="cv-from"><SelectValue /></SelectTrigger>
                        <SelectContent>
                          {ASSET_ORDER.map((a) => <SelectItem key={a} value={a}>{a}</SelectItem>)}
                        </SelectContent>
                      </Select>
                      <p className="text-xs text-muted-foreground mt-1">
                        Available {formatMinor(balances[cvFrom].available, ASSET_META[cvFrom].decimals)} {cvFrom}
                      </p>
                    </div>
                    <div>
                      <Label htmlFor="cv-amount">Amount</Label>
                      <Input id="cv-amount" value={cvAmount}
                        onChange={(e) => { setCvAmount(e.target.value); setQuote(null); }}
                        inputMode="decimal" placeholder="0.00" />
                    </div>
                    <div>
                      <Label htmlFor="cv-to">To</Label>
                      <Select value={cvTo} onValueChange={(v) => { setCvTo(v as CustodialAsset); setQuote(null); }}>
                        <SelectTrigger id="cv-to"><SelectValue /></SelectTrigger>
                        <SelectContent>
                          {ASSET_ORDER.filter((a) => a !== cvFrom).map((a) => (
                            <SelectItem key={a} value={a}>{a}</SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                    <div className="flex items-end">
                      <Button variant="outline" className="w-full sm:w-auto"
                        disabled={busy !== null || !cvAmount || !convertEnabled}
                        onClick={() => run("quote", async () => {
                          const result = await quoteStableConvert({
                            from: cvFrom, to: cvTo, amount: cvAmount.trim(),
                          });
                          setQuote(result.quote);
                        })}>
                        <ArrowLeftRight className="h-4 w-4 mr-2" /> Get live quote
                      </Button>
                    </div>
                  </div>
                  {quote && (
                    <div className="rounded-lg bg-muted/50 p-4 space-y-1.5 text-sm" aria-label="Convert quote">
                      <p className="font-semibold">
                        {formatMinor(quote.from_minor, ASSET_META[quote.from_asset].decimals)} {quote.from_asset}
                        {" → "}
                        {formatMinor(quote.net_to_minor, ASSET_META[quote.to_asset].decimals)} {quote.to_asset}
                      </p>
                      <div className="flex justify-between"><span className="text-muted-foreground">Gross</span><span className="tabular-nums">{formatMinor(quote.gross_to_minor, ASSET_META[quote.to_asset].decimals)} {quote.to_asset}</span></div>
                      <div className="flex justify-between"><span className="text-muted-foreground">Convert fee ({(quote.fee_bps / 100).toFixed(2)}%)</span><span className="tabular-nums">{formatMinor(quote.fee_to_minor, ASSET_META[quote.to_asset].decimals)} {quote.to_asset}</span></div>
                      <div className="flex justify-between font-semibold"><span>You receive</span><span className="tabular-nums">{formatMinor(quote.net_to_minor, ASSET_META[quote.to_asset].decimals)} {quote.to_asset}</span></div>
                      <p className="text-muted-foreground">
                        Rate 1 {quote.from_asset} = {Number(quote.rate).toLocaleString(undefined, { maximumFractionDigits: 8 })} {quote.to_asset}
                        {" "}· source {quote.rate_source} · as of {new Date(quote.rate_as_of).toLocaleTimeString()}
                        {" "}· slippage limit {(quote.max_slippage_bps / 100).toFixed(2)}%
                        {quoteSecsLeft !== null && <> · expires in {quoteSecsLeft}s</>}
                      </p>
                      <Button className="mt-2 w-full sm:w-auto"
                        disabled={busy !== null || (quoteSecsLeft !== null && quoteSecsLeft <= 0)}
                        onClick={() => run("convert", async () => {
                          await executeStableConvert(quote.id);
                          toast({ title: "Conversion complete" });
                          setQuote(null);
                          setCvAmount("");
                          await refresh();
                        })}>
                        {busy === "convert" && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}
                        {quoteSecsLeft !== null && quoteSecsLeft <= 0 ? "Quote expired — get a fresh quote" : "Convert now"}
                      </Button>
                    </div>
                  )}
                  <p className="text-sm text-muted-foreground">
                    Quotes are persisted with an expiry and slippage limit;
                    execution re-checks the live rate, your balance and real
                    pool/float backing atomically. Insufficient backing is an
                    honest refusal, never a fake balance.
                  </p>
                </TabsContent>

                {/* History */}
                <TabsContent value="history" className="mt-4 space-y-3">
                  <div className="grid gap-2 min-[420px]:grid-cols-3">
                    <div>
                      <Label htmlFor="hist-kind">Type</Label>
                      <Select value={histKind} onValueChange={(v) => setHistKind(v as HistoryKind | "all")}>
                        <SelectTrigger id="hist-kind"><SelectValue /></SelectTrigger>
                        <SelectContent>
                          <SelectItem value="all">All types</SelectItem>
                          <SelectItem value="deposit">Deposits</SelectItem>
                          <SelectItem value="withdrawal">Withdrawals</SelectItem>
                          <SelectItem value="convert">Converts</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                    <div>
                      <Label htmlFor="hist-asset">Asset</Label>
                      <Select value={histAsset} onValueChange={(v) => setHistAsset(v as CustodialAsset | "all")}>
                        <SelectTrigger id="hist-asset"><SelectValue /></SelectTrigger>
                        <SelectContent>
                          <SelectItem value="all">All assets</SelectItem>
                          {ASSET_ORDER.map((a) => <SelectItem key={a} value={a}>{a}</SelectItem>)}
                        </SelectContent>
                      </Select>
                    </div>
                    <div>
                      <Label htmlFor="hist-query">Search</Label>
                      <Input id="hist-query" value={histQuery}
                        onChange={(e) => setHistQuery(e.target.value)}
                        placeholder="Address, tx, status…" />
                    </div>
                  </div>
                  {history.length === 0 && (
                    <p className="text-sm text-muted-foreground">
                      No custodial deposits, withdrawals or converts match.
                    </p>
                  )}
                  {history.map((e) => (
                    <div key={e.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border p-3 text-sm">
                      <div className="min-w-0">
                        <p className="font-medium break-words">{e.title}</p>
                        <p className="break-all text-xs text-muted-foreground">{e.detail}</p>
                        <p className="text-xs text-muted-foreground">
                          {new Date(e.createdAt).toLocaleString()}
                        </p>
                      </div>
                      <Badge variant="secondary">{e.status}</Badge>
                    </div>
                  ))}
                </TabsContent>
              </Tabs>
            </CardContent>
          </Card>
        </div>

        {/* ── Proof of reserves (aggregate, honest) ────────────── */}
        <Card className="mt-4">
          <CardHeader className="pb-2">
            <CardTitle className="text-base">Proof of reserves</CardTitle>
            <CardDescription>
              Aggregate observed backing against total user liabilities.
              Unknown or stale values are shown as such — never as zero,
              and never as coverage that has not been observed.
            </CardDescription>
          </CardHeader>
          <CardContent className="text-sm space-y-2">
            {!por && (
              <p className="text-muted-foreground">
                Unconfigured: no proof-of-reserves snapshot has been
                published yet, because the custodial pools are not funded.
                We do not claim reserves we cannot show.
              </p>
            )}
            {por && (
              <>
                <p className="text-xs text-muted-foreground">
                  Snapshot {new Date(por.captured_at).toLocaleString()}
                </p>
                {(por.assets ?? []).map((a) => (
                  <div key={a.asset} className="flex flex-wrap justify-between gap-2 rounded-lg border border-border p-3">
                    <span className="font-medium">{a.asset}</span>
                    <span className="text-muted-foreground">
                      {a.configured === false || a.status === "unconfigured"
                        ? "unconfigured — not observed"
                        : <>
                            coverage {a.coverage_bps == null ? "unknown" : `${(a.coverage_bps / 100).toFixed(2)}%`}
                            {a.stale ? " · stale observation" : ""}
                          </>}
                    </span>
                  </div>
                ))}
              </>
            )}
          </CardContent>
        </Card>

        {/* ── Trust / licence truth ────────────────────────────── */}
        <Card className="mt-4">
          <CardHeader className="pb-2">
            <CardTitle className="text-base">What this wallet is — and is not</CardTitle>
          </CardHeader>
          <CardContent className="text-sm text-muted-foreground space-y-2">
            <p>
              BMaGlass Pay holds no Bank of Zambia licence or other
              financial-services licence today, and we do not claim
              otherwise. Balances here are not bank deposits and are not
              insured. Custodial features stay honestly disabled until
              custody setup, funded pools/float and the required approvals
              are real. See{" "}
              <Link className="underline" to="/compliance">Compliance</Link> and{" "}
              <Link className="underline" to="/transparency">Transparency</Link>.
            </p>
            <p>
              Security leadership: the founder holds a provisional pass in
              the (ISC)² Certified in Cybersecurity (CC) examination
              (November 2026) — a provisional exam result, not a completed
              certification and not a financial licence. It does not make
              balances insured or guaranteed.
            </p>
            <p>
              Prefer holding your own keys? The{" "}
              <Link className="underline" to="/wallet/crypto">external crypto wallet</Link>{" "}
              and{" "}
              <Link className="underline" to="/bitcoin-wallet/self-custody">self-custody Bitcoin wallet</Link>{" "}
              are non-custodial: BMaGlass never holds those funds or keys.
            </p>
          </CardContent>
        </Card>
      </main>

      {/* Mobile Send/Receive bar — always visible at phone widths. */}
      <div className="sm:hidden fixed bottom-0 inset-x-0 z-40 border-t border-border bg-background/95 backdrop-blur px-4 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
        <div className="grid grid-cols-2 gap-2">
          <Button className="h-11" onClick={() => goTab("withdraw")}>
            <ArrowUpRight className="h-4 w-4 mr-1.5" /> Send
          </Button>
          <Button className="h-11" variant="secondary" onClick={() => goTab("deposit")}>
            <ArrowDownLeft className="h-4 w-4 mr-1.5" /> Receive
          </Button>
        </div>
      </div>
    </div>
  );
}
