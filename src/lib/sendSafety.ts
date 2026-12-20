import { supabase } from "@/integrations/supabase/client";

/**
 * Send-safety client (benchmark hardening, 2026-12-03).
 *
 * Mirrors the server rules in migrations 20261260 + 20261292 so the
 * UI can give instant, honest feedback — but the server is always
 * the authority: authorize_send re-checks everything, and BEFORE
 * INSERT triggers on every money-out table (btc_withdrawals,
 * lightning_payments, usdt_withdrawals, paypal_withdrawals,
 * bank_withdrawals) refuse a gated withdrawal even if this client
 * code is bypassed.
 *
 * Amounts are in the rail's native unit: sats (btc/lightning/lnurl),
 * micro-USDT (usdt), cents (paypal), ngwee (bank). Destinations:
 * address (btc/usdt), 'ln:<payment_hash>' (lightning), the Lightning
 * address/LNURL input (lnurl), recipient email (paypal),
 * 'bank:<bank_account_id>' (bank).
 */

export type SendRail = "btc" | "lightning" | "lnurl" | "usdt" | "paypal" | "bank";

export interface SendSafetyStatus {
  allowlist_enabled: boolean;
  address_status: "not_required" | "ok" | "not_listed" | "cooling_off";
  active_from: string | null;
  totp_enrolled: boolean;
  threshold_sats: number;
  step_up_required: boolean;
}

export interface AuthorizeSendResult {
  ok: boolean;
  code?: string;
  message?: string;
  step_up_verified?: boolean;
  active_from?: string;
}

export interface BackingSnapshot {
  treasury_float_sats: number;
  total_user_btc_sats: number;
  custodial_wallets: number;
  coverage_percent: number | null;
  as_of: string;
}

/** Pure: is an allowlist entry still inside its cooling-off window? */
export function addressMaturity(
  activeFromIso: string,
  nowMs: number,
): { state: "active" | "cooling"; hoursLeft: number } {
  const unlockMs = new Date(activeFromIso).getTime();
  if (!Number.isFinite(unlockMs) || unlockMs <= nowMs) {
    return { state: "active", hoursLeft: 0 };
  }
  return {
    state: "cooling",
    hoursLeft: Math.ceil((unlockMs - nowMs) / 3_600_000),
  };
}

/** Pure: anti-phishing code rules (mirror of the server check). */
export function validateAntiPhishingCode(code: string): string | null {
  const v = code.trim();
  if (v.length === 0) return null; // clearing the code is allowed
  if (v.length < 4 || v.length > 20) {
    return "Use 4–20 characters.";
  }
  if (!/^[A-Za-z0-9 _-]+$/.test(v)) {
    return "Letters, numbers, spaces, dashes and underscores only.";
  }
  return null;
}

/** Pure: does this send need a step-up, per a status snapshot? */
export function stepUpApplies(status: SendSafetyStatus, amountSats: number): boolean {
  return (
    status.totp_enrolled &&
    Number.isFinite(amountSats) &&
    amountSats >= status.threshold_sats
  );
}

/**
 * Pure: the honest one-line backing label for the transparency page.
 * Never inflates: a float below liabilities is stated as such.
 */
export function coverageLabel(s: BackingSnapshot): string {
  if (s.total_user_btc_sats <= 0) {
    return "There are currently no user Bitcoin balances to back.";
  }
  if (s.coverage_percent === null) {
    return "Coverage cannot be calculated yet.";
  }
  if (s.coverage_percent >= 100) {
    return "The treasury float currently covers all user Bitcoin balances.";
  }
  return "The treasury float does not yet cover all user Bitcoin balances — withdrawals settle only while backing covers them, and the platform is still in its pre-launch funding stage.";
}

export async function fetchSendSafetyStatus(
  destination: string,
  amountSats: number,
  rail: SendRail = "btc",
): Promise<SendSafetyStatus | null> {
  const { data, error } = await (supabase as any).rpc("get_send_safety_status", {
    p_destination: destination,
    p_amount_sats: amountSats,
    p_rail: rail,
  });
  if (error) return null;
  return data as SendSafetyStatus;
}

export async function authorizeSend(
  destination: string,
  amountSats: number,
  totpCode?: string | null,
  rail: SendRail = "btc",
): Promise<AuthorizeSendResult> {
  const { data, error } = await (supabase as any).rpc("authorize_send", {
    p_destination: destination,
    p_amount_sats: amountSats,
    p_totp_code: totpCode ?? null,
    p_rail: rail,
  });
  if (error) {
    return {
      ok: false,
      code: "AUTHORIZE_FAILED",
      message: "We couldn't run the safety check for this withdrawal. Please try again.",
    };
  }
  return data as AuthorizeSendResult;
}

export async function fetchBackingSnapshot(): Promise<BackingSnapshot | null> {
  const { data, error } = await (supabase as any).rpc("platform_backing_snapshot");
  if (error) return null;
  return data as BackingSnapshot;
}

/**
 * Pure: exact decimal-string → minor-unit conversion for the gate.
 * The amount authorized here must equal the amount the server
 * trigger sees (micro-USDT / cents / ngwee), so this is string
 * math, never parseFloat. Returns null on anything unparseable or
 * with more fractional digits than the unit allows.
 */
export function decimalToMinorUnits(amount: string, decimals: number): number | null {
  const v = amount.trim();
  const m = v.match(/^(\d+)(?:\.(\d+))?$/);
  if (!m) return null;
  const frac = m[2] ?? "";
  if (frac.length > decimals) return null;
  const minor = Number(m[1]) * 10 ** decimals + Number(frac.padEnd(decimals, "0") || "0");
  return Number.isSafeInteger(minor) && minor > 0 ? minor : null;
}

/** Pure: USDT amount string → micro-USDT (6 dp), or null. */
export function usdtAmountToMicro(amount: string): number | null {
  return decimalToMinorUnits(amount, 6);
}

/** Pure: fiat amount string → cents/ngwee (2 dp), or null. */
export function fiatAmountToCents(amount: string): number | null {
  return decimalToMinorUnits(amount, 2);
}
