// stablecoin-api: pure contract logic for the developer-API
// stablecoin surface (stream F, 2026-12-20) and the admin
// proof-of-reserves / hot-cold / gas dashboard data.
//
// Custodial USDT today is the only stablecoin balance (usdt-core.ts);
// USDC is NOT offered and nothing here pretends otherwise. Every
// money path stays behind the existing usdt_config flags + xpub
// configuration: this module only decides how that gated state is
// reported, never enables anything. Dependency-free so vitest runs
// the exact code the edge functions run.

export const STABLECOIN_SCOPES = [
  "stablecoins:read",
  "stablecoins:deposit",
  "stablecoins:convert",
  "stablecoins:withdraw",
] as const;

/** Money-moving stablecoin scopes: issuable only as a deliberate,
 *  warned choice — never in the default key set (same rule as
 *  transfers:write). A withdraw-scope key still cannot move funds
 *  on-chain: it queues a withdrawal for admin approval + CEO
 *  hot-wallet signing, exactly like the app. */
export const STABLECOIN_MONEY_SCOPES = [
  "stablecoins:convert",
  "stablecoins:withdraw",
] as const;

export const STABLECOIN_EVENTS = [
  "stablecoin.deposit.credited",
  "stablecoin.withdrawal.queued",
  "stablecoin.withdrawal.confirmed",
  "stablecoin.withdrawal.failed",
  "stablecoin.convert.completed",
] as const;

export interface StablecoinGateFacts {
  depositsEnabled: boolean;
  withdrawalsEnabled: boolean;
  convertEnabled: boolean;
  evmConfigured: boolean;
  tronConfigured: boolean;
}

export type StablecoinGateState =
  | "enabled"
  | "not_enabled"
  | "not_configured"
  | "sandbox_simulated";

export interface StablecoinGate {
  state: StablecoinGateState;
  /** Machine-readable reason; null when enabled. */
  reasonCode: string | null;
  message: string;
}

/** Truthful per-operation gate. Sandbox never touches the real pool:
 *  reads answer simulated-empty, money moves refuse. Production
 *  answers not_configured (no xpub — no address exists) before
 *  not_enabled (configured but flag off), so a developer can tell
 *  "never set up" from "set up, not open yet". */
export function stablecoinGate(
  operation: "deposit" | "withdraw" | "convert",
  environment: "sandbox" | "production",
  facts: StablecoinGateFacts,
): StablecoinGate {
  if (environment === "sandbox") {
    return {
      state: "sandbox_simulated",
      reasonCode: "sandbox_simulation_only",
      message:
        "Sandbox keys never touch the real stablecoin pool. Sandbox stablecoin reads are simulated-empty; use a production key for real deposits, withdrawals and converts.",
    };
  }
  if (operation === "deposit" && !(facts.evmConfigured && facts.tronConfigured)) {
    return {
      state: "not_configured",
      reasonCode: "stablecoins_not_configured",
      message:
        "Stablecoin deposits are not configured yet. No deposit address has been generated — do not send USDT.",
    };
  }
  const enabled = operation === "deposit"
    ? facts.depositsEnabled
    : operation === "withdraw"
    ? facts.withdrawalsEnabled
    : facts.convertEnabled;
  if (!enabled) {
    return {
      state: "not_enabled",
      reasonCode: `stablecoin_${operation}_not_enabled`,
      message: operation === "deposit"
        ? "Stablecoin deposits are not open yet. No deposit address is shown until deposits are enabled — do not send USDT yet."
        : operation === "withdraw"
        ? "Stablecoin withdrawals are not enabled yet. Your balance is safe and visible; withdrawals open once the pool is funded."
        : "Stablecoin convert is not enabled yet. It opens once the USDT pool is funded so every conversion is backed.",
    };
  }
  return { state: "enabled", reasonCode: null, message: "Enabled." };
}

/** Connector-config feature state for stablecoins as a whole. */
export function stablecoinsFeature(
  environment: "sandbox" | "production",
  facts: StablecoinGateFacts | null,
): { status: "enabled" | "disabled"; reason_code: string | null } {
  if (environment === "sandbox") {
    return { status: "disabled", reason_code: "sandbox_simulation_only" };
  }
  if (!facts || !(facts.evmConfigured && facts.tronConfigured)) {
    return { status: "disabled", reason_code: "stablecoins_not_configured" };
  }
  if (!facts.depositsEnabled && !facts.withdrawalsEnabled && !facts.convertEnabled) {
    return { status: "disabled", reason_code: "stablecoins_not_enabled" };
  }
  return { status: "enabled", reason_code: null };
}

// ── Admin proof-of-reserves / hot-cold / gas ────────────────────────
// All inputs are OBSERVED values (watcher/admin); null means "not
// observed", which must render as unknown — never as zero.

export interface PoolObservation {
  chain: string;
  observedMicro: number | null;
  hotMicro: number | null;
  unsweptMicro: number | null;
  coldMicro: number | null;
  coldAddress: string | null;
  hotAddress: string | null;
  observedAt: string | null;
  /** Native-token (gas) balance of the hot wallet, major units. */
  gasNative: number | null;
  gasObservedAt: string | null;
}

export interface ProofOfReserves {
  liabilitiesMicro: number;
  reservedMicro: number;
  /** Sum of observed pool balances; null when any chain that has
   *  ever been observed is missing a current observation is NOT
   *  modelled — callers pass only real rows, and `complete` says
   *  whether every pool row carries an observation. */
  observedPoolMicro: number;
  complete: boolean;
  /** observed / liabilities in bps; null when liabilities are 0
   *  (coverage is undefined, not infinite) or data incomplete. */
  coverageBps: number | null;
  shortfallMicro: number;
  hotMicro: number | null;
  unsweptMicro: number | null;
  coldMicro: number | null;
  /** Share of observed pool sitting in hot wallets, bps. */
  hotShareBps: number | null;
  staleChains: string[];
}

const sumOrNull = (values: Array<number | null>): number | null =>
  values.some((v) => v === null)
    ? null
    : values.reduce((a: number, b) => a + (b as number), 0);

export function proofOfReserves(input: {
  pools: PoolObservation[];
  liabilitiesMicro: number;
  reservedMicro: number;
  nowMs: number;
  /** Observation older than this is stale (watcher runs ~5 min). */
  staleAfterMs?: number;
}): ProofOfReserves {
  const staleAfter = input.staleAfterMs ?? 30 * 60 * 1000;
  const observed = input.pools.map((p) => p.observedMicro);
  const complete = input.pools.length > 0 && observed.every((v) => v !== null);
  const observedPoolMicro = observed.reduce(
    (a: number, b) => a + (b ?? 0),
    0,
  );
  const hotMicro = sumOrNull(input.pools.map((p) => p.hotMicro));
  const staleChains = input.pools
    .filter((p) => {
      if (!p.observedAt) return true;
      const t = Date.parse(p.observedAt);
      return !Number.isFinite(t) || input.nowMs - t > staleAfter;
    })
    .map((p) => p.chain);
  return {
    liabilitiesMicro: input.liabilitiesMicro,
    reservedMicro: input.reservedMicro,
    observedPoolMicro,
    complete,
    coverageBps: complete && input.liabilitiesMicro > 0
      ? Math.floor((observedPoolMicro * 10_000) / input.liabilitiesMicro)
      : null,
    shortfallMicro: Math.max(0, input.liabilitiesMicro - observedPoolMicro),
    hotMicro,
    unsweptMicro: sumOrNull(input.pools.map((p) => p.unsweptMicro)),
    coldMicro: sumOrNull(input.pools.map((p) => p.coldMicro)),
    hotShareBps: hotMicro !== null && observedPoolMicro > 0
      ? Math.floor((hotMicro * 10_000) / observedPoolMicro)
      : null,
    staleChains,
  };
}

/** Gas readiness per chain. Thresholds are deliberately coarse
 *  operational floors (a handful of ERC-20 transfers); the exact
 *  native balance is always reported alongside so an admin never
 *  has to trust the label alone. Unknown stays unknown. */
export const GAS_FLOOR_NATIVE: Record<string, number> = {
  ethereum: 0.01,
  base: 0.002,
  polygon: 1,
  arbitrum: 0.002,
  bsc: 0.01,
  tron: 100, // TRX; TRC-20 transfers burn energy/TRX
};

export function gasStatus(
  chain: string,
  gasNative: number | null,
  hasHotWallet: boolean,
): "no_hot_wallet" | "unknown" | "empty" | "low" | "ok" {
  if (!hasHotWallet) return "no_hot_wallet";
  if (gasNative === null || !Number.isFinite(gasNative)) return "unknown";
  if (gasNative <= 0) return "empty";
  const floor = GAS_FLOOR_NATIVE[chain];
  if (floor !== undefined && gasNative < floor) return "low";
  return "ok";
}
