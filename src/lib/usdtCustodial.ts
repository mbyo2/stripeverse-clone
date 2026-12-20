// Client helpers for the custodial USDT/USD balance (workstream K).
// All money movement goes through edge functions -> service-role RPCs;
// the client only reads its own rows (RLS) and invokes functions.
// Amounts are micro-USDT integers; formatting never uses floats for
// the stored value.

import { supabase } from "@/integrations/supabase/client";

export interface UsdtChainMeta {
  id: string;
  label: string;
  family: "evm" | "tron";
  contract: string;
  decimals: number;
  deployment: string;
  required_confirmations: number;
  explorer_tx_base: string;
}

export interface UsdtConfig {
  deposits_enabled: boolean;
  withdrawals_enabled: boolean;
  convert_enabled: boolean;
  min_deposit_micro: number;
  min_withdraw_micro: number;
  max_withdraw_micro: number | null;
  convert_spread_bps: number;
}

export interface UsdtFamilyState {
  status: "ready" | "not_configured" | "not_enabled";
  message?: string;
  addresses: Array<{
    chain: string;
    address: string;
    derivation_index: number;
  }>;
}

export interface UsdtDepositInfo {
  config: UsdtConfig;
  chains: UsdtChainMeta[];
  configured: { evm: boolean; tron: boolean };
  account: {
    balance_micro: number;
    reserved_micro: number;
    available_micro: number;
  };
  families: { evm: UsdtFamilyState; tron: UsdtFamilyState };
}

export function formatMicro(micro: number | bigint): string {
  const value = BigInt(Math.trunc(Number(micro)));
  const negative = value < 0n;
  const abs = negative ? -value : value;
  const whole = (abs / 1_000_000n)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const fraction = (abs % 1_000_000n)
    .toString()
    .padStart(6, "0")
    .replace(/0+$/, "");
  return `${negative ? "-" : ""}${whole}${fraction ? `.${fraction}` : ""}`;
}

async function invoke<T>(
  fn: string,
  body: Record<string, unknown>,
): Promise<T> {
  const { data, error } = await supabase.functions.invoke(fn, { body });
  if (error) {
    // Edge functions return crafted { error } bodies; surface them.
    const context = (error as { context?: Response }).context;
    if (context) {
      try {
        const parsed = await context.clone().json();
        if (parsed?.error) throw new Error(parsed.error);
      } catch (e) {
        if (e instanceof Error && e.message) throw e;
      }
    }
    throw new Error(error.message || "Request failed. Please try again.");
  }
  if (data?.error) throw new Error(data.error);
  return data as T;
}

export const fetchUsdtDepositInfo = () =>
  invoke<UsdtDepositInfo>("usdt-deposit-address", {});

export const checkUsdtDeposits = () =>
  invoke<{ ok: boolean }>("usdt-watcher", { action: "scan" });

export interface UsdtWithdrawal {
  id: string;
  chain: string;
  to_address: string;
  amount_micro: number;
  fee_micro: number;
  status: string;
  pool_covered: boolean;
  tx_hash: string | null;
  created_at: string;
}

export const listUsdtWithdrawals = () =>
  invoke<{ withdrawals: UsdtWithdrawal[] }>("usdt-withdraw", {
    action: "list",
  });

export const createUsdtWithdrawal = (input: {
  chain: string;
  toAddress: string;
  amount: string;
}) =>
  invoke<{ id: string; status: string; message?: string }>("usdt-withdraw", {
    action: "create",
    chain: input.chain,
    to_address: input.toAddress,
    amount: input.amount,
    idempotency_key: `wd-${crypto.randomUUID()}`,
  });

export const cancelUsdtWithdrawal = (withdrawalId: string) =>
  invoke<{ id: string; status: string }>("usdt-withdraw", {
    action: "cancel",
    withdrawal_id: withdrawalId,
  });

export type ConvertAsset = "BTC" | "USDT" | "USD" | "ZMW";

export interface ConvertQuote {
  from_asset: ConvertAsset;
  to_asset: ConvertAsset;
  from_display: string;
  to_display: string;
  rate: number;
  rate_as_of: string;
  spread_bps: number;
}

export const quoteUsdtConvert = (input: {
  from: ConvertAsset;
  to: ConvertAsset;
  amount: string;
}) =>
  invoke<{ quote: ConvertQuote }>("usdt-convert", {
    action: "quote",
    from_asset: input.from,
    to_asset: input.to,
    amount: input.amount,
  });

export const executeUsdtConvert = (input: {
  from: ConvertAsset;
  to: ConvertAsset;
  amount: string;
  expectedRate: number;
}) =>
  invoke<{ id: string; status: string; quote: ConvertQuote }>(
    "usdt-convert",
    {
      action: "execute",
      from_asset: input.from,
      to_asset: input.to,
      amount: input.amount,
      expected_rate: input.expectedRate,
      idempotency_key: `cv-${crypto.randomUUID()}`,
    },
  );

export interface UsdtDepositRow {
  id: string;
  chain: string;
  tx_hash: string;
  amount_micro: number;
  confirmations: number;
  required_confirmations: number;
  status: string;
  created_at: string;
}

export async function listUsdtDeposits(): Promise<UsdtDepositRow[]> {
  const { data } = await supabase
    .from("usdt_deposits" as never)
    .select(
      "id, chain, tx_hash, amount_micro, confirmations, required_confirmations, status, created_at",
    )
    .order("created_at", { ascending: false })
    .limit(20);
  return (data ?? []) as unknown as UsdtDepositRow[];
}
