// UsdtPoolPanel: admin monitoring + super-admin money release for
// the custodial USDT pool, embedded in AdminTreasury. Shows per-chain
// observed pool vs user liabilities, the withdrawal queue, xpub
// configuration state, and the enablement toggles. Signing never
// happens here — "Mark broadcast" records the tx hash after the CEO
// hot-wallet signer has sent the transaction.

import React, { useCallback, useEffect, useState } from "react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { useToast } from "@/hooks/use-toast";
import { Globe, Loader2 } from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import { formatMicro } from "@/lib/usdtCustodial";

interface PoolRow {
  chain: string;
  family: string;
  hot_wallet_address: string | null;
  cold_wallet_address: string | null;
  observed_balance_micro: number;
  hot_balance_micro: number | null;
  unswept_balance_micro: number | null;
  cold_balance_micro: number | null;
  gas_balance_native: number | null;
  gas_observed_at: string | null;
  gas_status?: string;
  observed_at: string | null;
  withdraw_fee_micro: number;
  available_micro: number;
  queued_count: number;
  queued_micro: number;
}

interface Overview {
  config: {
    deposits_enabled: boolean;
    withdrawals_enabled: boolean;
    convert_enabled: boolean;
    min_deposit_micro: number;
    min_withdraw_micro: number;
    convert_spread_bps: number;
    daily_withdraw_limit_micro?: number;
    daily_withdraw_count_limit?: number;
  };
  pools: PoolRow[];
  total_liabilities_micro: number;
  total_reserved_micro: number;
  total_pool_micro: number;
  account_count: number;
  configured: { evm_xpub: boolean; tron_xpub: boolean };
  proof_of_reserves?: {
    coverageBps: number | null;
    shortfallMicro: number;
    complete: boolean;
    hotMicro: number | null;
    unsweptMicro: number | null;
    coldMicro: number | null;
    hotShareBps: number | null;
    staleChains: string[];
  };
}

const fmtMicroOrUnknown = (v: number | null | undefined) =>
  v == null ? "not observed" : `${formatMicro(v)} USDT`;
const fmtBps = (v: number | null | undefined) =>
  v == null ? "unknown" : `${(v / 100).toFixed(2)}%`;

interface QueueRow {
  id: string;
  user_id: string;
  chain: string;
  to_address: string;
  amount_micro: number;
  fee_micro: number;
  status: string;
  pool_covered: boolean;
  tx_hash: string | null;
  created_at: string;
}

async function invokeAdmin<T>(body: Record<string, unknown>): Promise<T> {
  const { data, error } = await supabase.functions.invoke("usdt-admin", { body });
  if (error) {
    const context = (error as { context?: Response }).context;
    if (context) {
      try {
        const parsed = await context.clone().json();
        if (parsed?.error) throw new Error(parsed.error);
      } catch (e) {
        if (e instanceof Error && e.message) throw e;
      }
    }
    throw new Error(error.message || "USDT admin request failed.");
  }
  if (data?.error) throw new Error(data.error);
  return data as T;
}

export default function UsdtPoolPanel() {
  const { toast } = useToast();
  const [overview, setOverview] = useState<Overview | null>(null);
  const [queue, setQueue] = useState<QueueRow[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [txHashes, setTxHashes] = useState<Record<string, string>>({});
  const [hotWallets, setHotWallets] = useState<Record<string, string>>({});
  const [coldWallets, setColdWallets] = useState<Record<string, string>>({});
  const [feeInputs, setFeeInputs] = useState<Record<string, string>>({});
  const [stablePools, setStablePools] = useState<Array<Record<string, unknown>>>([]);
  const [porSnapshot, setPorSnapshot] = useState<{ captured_at: string; assets: unknown } | null>(null);

  const refresh = useCallback(async () => {
    try {
      const [nextOverview, nextQueue] = await Promise.all([
        invokeAdmin<Overview>({ action: "overview" }),
        invokeAdmin<{ withdrawals: QueueRow[] }>({ action: "queue" }),
      ]);
      setOverview(nextOverview);
      setQueue(nextQueue.withdrawals);
      const [{ data: pools }, { data: por }] = await Promise.all([
        supabase.from("stable_asset_pools" as never)
          .select("asset, chain, configured, observed_minor, observed_at, hot_wallet_address")
          .order("asset").order("chain"),
        supabase.from("stable_por_snapshots" as never)
          .select("captured_at, assets")
          .order("captured_at", { ascending: false }).limit(1).maybeSingle(),
      ]);
      setStablePools((pools ?? []) as Array<Record<string, unknown>>);
      setPorSnapshot((por ?? null) as { captured_at: string; assets: unknown } | null);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load USDT pool.");
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const run = async (key: string, fn: () => Promise<void>) => {
    setBusy(key);
    try {
      await fn();
      await refresh();
    } catch (e) {
      toast({
        title: "Action failed",
        description: e instanceof Error ? e.message : "Please try again.",
        variant: "destructive",
      });
    } finally {
      setBusy(null);
    }
  };

  const transition = (row: QueueRow, action: string) =>
    run(`${row.id}-${action}`, async () => {
      const result = await invokeAdmin<{ status: string; message?: string }>({
        action: "withdrawal",
        withdrawal_id: row.id,
        transition: action,
        tx_hash: txHashes[row.id] || undefined,
      });
      toast({
        title: `Withdrawal ${result.status}`,
        description: result.message,
      });
    });

  const toggle = (key: string, value: boolean) =>
    run(`config-${key}`, async () => {
      await invokeAdmin({ action: "update_config", patch: { [key]: value } });
      toast({ title: `${key} ${value ? "enabled" : "disabled"}` });
    });

  return (
    <section className="mb-10">
      <div className="flex flex-wrap items-center gap-2 mb-1">
        <h2 className="text-xl font-semibold">Custodial USDT pool</h2>
        <Badge variant="secondary">
          <Globe className="h-3 w-3 mr-1" /> Global
        </Badge>
      </div>
      <p className="text-sm text-muted-foreground mb-4">
        Dollar-balance backing: observed on-chain pool (hot + cold +
        unswept deposit addresses) against user liabilities, with
        hot-wallet gas readiness. Unobserved values say so — they are
        never shown as zero. Withdrawal approval and config changes
        are super-admin only.
      </p>
      {error && (
        <Card><CardContent className="py-6 text-sm text-muted-foreground">
          {error} (The panel activates once the USDT migration and
          functions are deployed.)
        </CardContent></Card>
      )}
      {!overview && !error && (
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" /> Loading USDT pool…
        </div>
      )}
      {overview && (
        <div className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            <Card>
              <CardHeader className="pb-2">
                <CardTitle className="text-sm font-medium">User liabilities</CardTitle>
              </CardHeader>
              <CardContent>
                <div className="text-[26px] font-semibold tabular-nums">
                  {formatMicro(overview.total_liabilities_micro)} USDT
                </div>
                <p className="text-xs text-muted-foreground mt-1">
                  {overview.account_count} accounts · reserved{" "}
                  {formatMicro(overview.total_reserved_micro)} USDT
                  {overview.config.daily_withdraw_limit_micro !== undefined &&
                    ` · velocity ${formatMicro(overview.config.daily_withdraw_limit_micro)} USDT / ${overview.config.daily_withdraw_count_limit ?? "—"} per user per 24h`}
                </p>
              </CardContent>
            </Card>
            <Card>
              <CardHeader className="pb-2">
                <CardTitle className="text-sm font-medium">Observed pool</CardTitle>
              </CardHeader>
              <CardContent>
                <div className="text-[26px] font-semibold tabular-nums">
                  {formatMicro(overview.total_pool_micro)} USDT
                </div>
                <p className="text-xs text-muted-foreground mt-1">
                  Proof of reserves: coverage{" "}
                  {fmtBps(overview.proof_of_reserves?.coverageBps)}
                  {overview.proof_of_reserves && !overview.proof_of_reserves.complete
                    ? " (incomplete — not every chain observed yet)"
                    : ""}
                  {overview.proof_of_reserves &&
                  overview.proof_of_reserves.shortfallMicro > 0
                    ? ` · shortfall ${formatMicro(overview.proof_of_reserves.shortfallMicro)} USDT — fund the hot wallets`
                    : ""}
                </p>
                <p className="text-xs text-muted-foreground mt-1">
                  Hot {fmtMicroOrUnknown(overview.proof_of_reserves?.hotMicro)} (
                  {fmtBps(overview.proof_of_reserves?.hotShareBps)} of pool) ·
                  cold {fmtMicroOrUnknown(overview.proof_of_reserves?.coldMicro)} ·
                  unswept {fmtMicroOrUnknown(overview.proof_of_reserves?.unsweptMicro)}
                  {overview.proof_of_reserves &&
                  overview.proof_of_reserves.staleChains.length > 0
                    ? ` · stale observations: ${overview.proof_of_reserves.staleChains.join(", ")}`
                    : ""}
                </p>
              </CardContent>
            </Card>
            <Card>
              <CardHeader className="pb-2">
                <CardTitle className="text-sm font-medium">Watch-only xpubs</CardTitle>
              </CardHeader>
              <CardContent className="text-sm space-y-1">
                <p>EVM: {overview.configured.evm_xpub ? "configured" : "NOT configured"}</p>
                <p>Tron: {overview.configured.tron_xpub ? "configured" : "NOT configured"}</p>
              </CardContent>
            </Card>
            <Card>
              <CardHeader className="pb-2">
                <CardTitle className="text-sm font-medium">Enablement (super-admin)</CardTitle>
              </CardHeader>
              <CardContent className="space-y-2 text-sm">
                {(
                  [
                    ["deposits_enabled", "Deposits"],
                    ["withdrawals_enabled", "Withdrawals"],
                    ["convert_enabled", "Convert"],
                  ] as const
                ).map(([key, label]) => (
                  <div key={key} className="flex items-center justify-between gap-2">
                    <span>{label}</span>
                    <Button
                      size="sm"
                      variant={overview.config[key] ? "default" : "outline"}
                      disabled={busy !== null}
                      onClick={() => toggle(key, !overview.config[key])}
                    >
                      {overview.config[key] ? "On" : "Off"}
                    </Button>
                  </div>
                ))}
              </CardContent>
            </Card>
          </div>

          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="text-sm font-medium">Pool by network</CardTitle>
            </CardHeader>
            <CardContent className="space-y-3">
              {overview.pools.map((pool) => (
                <div
                  key={pool.chain}
                  className="flex flex-col gap-2 rounded-lg border border-border p-3 text-sm"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-medium capitalize">{pool.chain}</span>
                    <span className="tabular-nums">
                      {formatMicro(pool.observed_balance_micro)} USDT observed ·{" "}
                      {formatMicro(pool.available_micro)} available ·{" "}
                      {pool.queued_count} queued (
                      {formatMicro(pool.queued_micro)} USDT)
                    </span>
                  </div>
                  <p className="text-xs text-muted-foreground break-all">
                    Hot wallet: {pool.hot_wallet_address ?? "not set"} (
                    {fmtMicroOrUnknown(pool.hot_balance_micro)}) · cold:{" "}
                    {pool.cold_wallet_address ?? "not set"} (
                    {fmtMicroOrUnknown(pool.cold_balance_micro)}) · unswept{" "}
                    {fmtMicroOrUnknown(pool.unswept_balance_micro)}
                  </p>
                  <p className="text-xs text-muted-foreground break-all">
                    Gas:{" "}
                    {pool.gas_balance_native == null
                      ? "not observed"
                      : `${pool.gas_balance_native} native`}{" "}
                    ({pool.gas_status ?? "unknown"})
                    {pool.gas_observed_at
                      ? ` · gas observed ${new Date(pool.gas_observed_at).toLocaleString()}`
                      : ""}{" "}
                    · withdraw fee {formatMicro(pool.withdraw_fee_micro)} USDT ·
                    observed{" "}
                    {pool.observed_at
                      ? new Date(pool.observed_at).toLocaleString()
                      : "never"}
                  </p>
                  <div className="flex gap-2">
                    <Input
                      placeholder={`Set ${pool.chain} hot wallet address`}
                      value={hotWallets[pool.chain] ?? ""}
                      onChange={(e) =>
                        setHotWallets((prev) => ({
                          ...prev,
                          [pool.chain]: e.target.value,
                        }))
                      }
                    />
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={busy !== null || !hotWallets[pool.chain]}
                      onClick={() =>
                        run(`hot-${pool.chain}`, async () => {
                          await invokeAdmin({
                            action: "set_hot_wallet",
                            chain: pool.chain,
                            address: hotWallets[pool.chain].trim(),
                          });
                          toast({ title: "Hot wallet set" });
                        })
                      }
                    >
                      Set
                    </Button>
                  </div>
                  <div className="flex gap-2">
                    <Input
                      placeholder={`Set ${pool.chain} cold wallet address`}
                      value={coldWallets[pool.chain] ?? ""}
                      onChange={(e) =>
                        setColdWallets((prev) => ({
                          ...prev,
                          [pool.chain]: e.target.value,
                        }))
                      }
                    />
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={busy !== null || !coldWallets[pool.chain]}
                      onClick={() =>
                        run(`cold-${pool.chain}`, async () => {
                          await invokeAdmin({
                            action: "set_cold_wallet",
                            chain: pool.chain,
                            address: coldWallets[pool.chain].trim(),
                          });
                          toast({ title: "Cold wallet set" });
                        })
                      }
                    >
                      Set cold
                    </Button>
                  </div>
                  <div className="flex gap-2">
                    <Input
                      placeholder={`Set ${pool.chain} withdraw fee (USDT, e.g. 2)`}
                      inputMode="decimal"
                      value={feeInputs[pool.chain] ?? ""}
                      onChange={(e) =>
                        setFeeInputs((prev) => ({ ...prev, [pool.chain]: e.target.value }))
                      }
                    />
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={busy !== null || !feeInputs[pool.chain]}
                      onClick={() =>
                        run(`fee-${pool.chain}`, async () => {
                          const fee = Number(feeInputs[pool.chain]);
                          if (!Number.isFinite(fee) || fee < 0) throw new Error("Enter a non-negative fee in USDT.");
                          await invokeAdmin({
                            action: "set_fee",
                            chain: pool.chain,
                            fee_micro: Math.round(fee * 1_000_000),
                          });
                          toast({ title: "Withdraw fee set" });
                        })
                      }
                    >
                      Set fee
                    </Button>
                  </div>
                </div>
              ))}
            </CardContent>
          </Card>

          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="text-sm font-medium">USDC pools &amp; published PoR</CardTitle>
            </CardHeader>
            <CardContent className="space-y-2 text-sm">
              {stablePools.length === 0 && (
                <p className="text-muted-foreground">No stable asset pools observed yet — USDC is unconfigured, not zero-backed.</p>
              )}
              {stablePools.map((pool) => (
                <p key={`${String(pool.asset)}-${String(pool.chain)}`} className="text-muted-foreground break-all">
                  {String(pool.asset)} · {String(pool.chain)} · {pool.configured ? "configured" : "not configured"}
                  {" "}· observed {pool.observed_at ? `${formatMicro(Number(pool.observed_minor))} at ${new Date(String(pool.observed_at)).toLocaleString()}` : "never (unknown, not zero)"}
                  {" "}· hot {pool.hot_wallet_address ? String(pool.hot_wallet_address) : "not set"}
                </p>
              ))}
              <p className="text-muted-foreground">
                {porSnapshot
                  ? `Latest published PoR snapshot: ${new Date(porSnapshot.captured_at).toLocaleString()}`
                  : "No PoR snapshot published yet — public surface reads unconfigured."}
              </p>
            </CardContent>
          </Card>

          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="text-sm font-medium">
                Withdrawal queue ({queue.length})
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-3">
              {queue.length === 0 && (
                <p className="text-sm text-muted-foreground">
                  No queued withdrawals.
                </p>
              )}
              {queue.map((row) => (
                <div
                  key={row.id}
                  className="rounded-lg border border-border p-3 text-sm space-y-2"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-medium">
                      {formatMicro(row.amount_micro)} USDT · {row.chain}
                      {row.fee_micro > 0 &&
                        ` · fee ${formatMicro(row.fee_micro)}`}
                    </span>
                    <Badge variant="secondary">{row.status}</Badge>
                  </div>
                  <p className="text-xs text-muted-foreground break-all">
                    User {row.user_id} · to {row.to_address} ·{" "}
                    {new Date(row.created_at).toLocaleString()}
                    {row.tx_hash && ` · tx ${row.tx_hash}`}
                  </p>
                  <div className="flex flex-wrap gap-2">
                    {(row.status === "queued" || row.status === "queued_pool") && (
                      <>
                        <Button size="sm" disabled={busy !== null}
                          onClick={() => transition(row, "approve")}>
                          Approve
                        </Button>
                        <Button size="sm" variant="outline" disabled={busy !== null}
                          onClick={() => transition(row, "reject")}>
                          Reject + refund
                        </Button>
                      </>
                    )}
                    {row.status === "approved" && (
                      <>
                        <Input
                          className="max-w-sm"
                          placeholder="Broadcast tx hash (after signing)"
                          value={txHashes[row.id] ?? ""}
                          onChange={(e) =>
                            setTxHashes((prev) => ({
                              ...prev,
                              [row.id]: e.target.value,
                            }))
                          }
                        />
                        <Button size="sm" disabled={busy !== null || !txHashes[row.id]}
                          onClick={() => transition(row, "broadcast")}>
                          Mark broadcast
                        </Button>
                        <Button size="sm" variant="outline" disabled={busy !== null}
                          onClick={() => transition(row, "fail")}>
                          Fail + refund
                        </Button>
                      </>
                    )}
                    {row.status === "broadcast" && (
                      <>
                        <Button size="sm" disabled={busy !== null}
                          onClick={() => transition(row, "confirm")}>
                          Confirm settled
                        </Button>
                        <Button size="sm" variant="outline" disabled={busy !== null}
                          onClick={() => transition(row, "fail")}>
                          Fail + refund
                        </Button>
                      </>
                    )}
                  </div>
                </div>
              ))}
            </CardContent>
          </Card>
        </div>
      )}
    </section>
  );
}
