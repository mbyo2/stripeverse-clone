// stablecoin-ledger-core: pure specification + reference engine for
// stream B (ledger / convert / P2P escrow / POS+payment-link intents /
// proof-of-reserves) across BTC, USDT, USDC, USD and ZMW.
//
// DOCTRINE — no fake liquidity, ever:
//   * Convert INTO USDT/USDC creates a custodial liability (+ a fee
//     claim). It is refused unless FRESH observed pool backing covers
//     existing claims + the gross amount. Stale or missing observation
//     = refusal, not a guess.
//   * Convert INTO BTC/USD/ZMW is paid out of real platform inventory
//     (btc_treasury float / float_accounts). Insufficient or
//     unconfigured float = honest refusal. (The legacy
//     usdt_execute_convert credited fiat wallets with NO float gate;
//     this core is the fix specification — see migration 20261295.)
//   * Every movement is a double-entry journal PER ASSET whose lines
//     sum to zero. Cross-asset value transfer is two balanced
//     journals (from-asset, to-asset) linked by one conversion id;
//     journals never net different assets against each other.
//   * Quotes are persisted, expire, and carry fee % (bps) explicitly:
//     net = floor(gross * (10000 - feeBps) / 10000), fee = gross - net.
//     Execution re-checks expiry and slippage against the live rate.
//   * Idempotency keys are fingerprinted: a replay with the same
//     parameters returns the original result; a replay with different
//     parameters is a conflict, never a silent second execution.
//   * Custodial stablecoin features ship DISABLED. Nothing here
//     enables them; enablement needs XPUBs + funded pools/float
//     (stream A / CEO step). This module holds no keys or secrets.
//
// The SQL migration 20261295 is the production writer and mirrors
// these formulas and state machines; StableLedgerEngine below is the
// executable specification the vitest suite proves (including
// concurrency, double-spend and replay behaviour). The engine
// serialises money mutations through one mutex — the SQL equivalent
// is the stable_config row lock taken first in every money RPC.

export type LedgerAsset = "BTC" | "USDT" | "USDC" | "USD" | "ZMW";
export const LEDGER_ASSETS: LedgerAsset[] = ["BTC", "USDT", "USDC", "USD", "ZMW"];
export const ASSET_DECIMALS: Record<LedgerAsset, number> = {
  BTC: 8, // sats
  USDT: 6, // micro
  USDC: 6, // micro
  USD: 2, // cents
  ZMW: 2, // ngwee
};
export const isStableAsset = (a: LedgerAsset) => a === "USDT" || a === "USDC";

/** USD value of one MAJOR unit of each asset. All must be live/finite. */
export interface AssetRates {
  BTC: number;
  USDT: number;
  USDC: number;
  USD: number; // 1
  ZMW: number; // 1 / usdZmw
}

export class LedgerRefusal extends Error {
  constructor(public code: string, message: string) {
    super(message);
    this.name = "LedgerRefusal";
  }
}
const refuse = (code: string, message: string): never => {
  throw new LedgerRefusal(code, message);
};

function assertRates(rates: AssetRates): void {
  for (const a of LEDGER_ASSETS) {
    const v = rates[a];
    if (!Number.isFinite(v) || v <= 0) {
      refuse("rate_unavailable", `Live ${a} rate unavailable; refusing to guess.`);
    }
  }
}
function assertFeeBps(feeBps: number): void {
  if (!Number.isInteger(feeBps) || feeBps < 0 || feeBps >= 10_000) {
    refuse("invalid_fee", "Fee must be an integer bps in [0, 10000).");
  }
}

/** Gross minor units of `to` for `fromMinor` of `from`, before fee. Floored. */
export function grossConvertMinor(
  from: LedgerAsset,
  to: LedgerAsset,
  fromMinor: bigint,
  rates: AssetRates,
): { grossMinor: bigint; rate: number } {
  assertRates(rates);
  if (fromMinor <= 0n) refuse("invalid_amount", "Amount must be greater than zero.");
  // rate = major-to per major-from. Scale to 1e12 for exact BigInt math
  // (same scaling as usdt-core convertMinor; SQL mirrors with numeric).
  const rate = rates[from] / rates[to];
  const scaled = BigInt(Math.round(rate * 1e12));
  if (scaled <= 0n) refuse("rate_unavailable", "Rate too small to quote; refusing.");
  const grossMinor =
    (fromMinor * scaled * 10n ** BigInt(ASSET_DECIMALS[to])) /
    (10n ** BigInt(ASSET_DECIMALS[from]) * 1_000_000_000_000n);
  return { grossMinor, rate };
}

/** Split gross into net + fee at feeBps. net floored, fee = remainder. */
export function applyFeeBps(
  grossMinor: bigint,
  feeBps: number,
): { netMinor: bigint; feeMinor: bigint } {
  assertFeeBps(feeBps);
  const netMinor = (grossMinor * BigInt(10_000 - feeBps)) / 10_000n;
  return { netMinor, feeMinor: grossMinor - netMinor };
}

export interface ConvertQuote {
  id: string;
  userId: string;
  fromAsset: LedgerAsset;
  toAsset: LedgerAsset;
  fromMinor: bigint;
  grossToMinor: bigint;
  feeToMinor: bigint;
  netToMinor: bigint;
  /** major-to per major-from, before fee */
  rate: number;
  feeBps: number;
  maxSlippageBps: number;
  rateSource: string;
  createdAtMs: number;
  expiresAtMs: number;
  status: "quoted" | "consumed" | "expired";
}

export function makeQuote(input: {
  id: string;
  userId: string;
  fromAsset: LedgerAsset;
  toAsset: LedgerAsset;
  fromMinor: bigint;
  rates: AssetRates;
  feeBps: number;
  maxSlippageBps: number;
  rateSource: string;
  nowMs: number;
  ttlSeconds: number;
}): ConvertQuote {
  if (input.fromAsset === input.toAsset) {
    refuse("same_asset", "Choose two different assets.");
  }
  if (!Number.isInteger(input.ttlSeconds) || input.ttlSeconds <= 0 || input.ttlSeconds > 3600) {
    refuse("invalid_ttl", "Quote TTL must be 1..3600 seconds.");
  }
  if (!Number.isInteger(input.maxSlippageBps) || input.maxSlippageBps < 0 || input.maxSlippageBps > 5000) {
    refuse("invalid_slippage", "Max slippage must be 0..5000 bps.");
  }
  const { grossMinor, rate } = grossConvertMinor(
    input.fromAsset, input.toAsset, input.fromMinor, input.rates,
  );
  const { netMinor, feeMinor } = applyFeeBps(grossMinor, input.feeBps);
  if (netMinor <= 0n) {
    refuse("amount_too_small", "Amount is too small to convert at the live rate after fees.");
  }
  return {
    id: input.id,
    userId: input.userId,
    fromAsset: input.fromAsset,
    toAsset: input.toAsset,
    fromMinor: input.fromMinor,
    grossToMinor: grossMinor,
    feeToMinor: feeMinor,
    netToMinor: netMinor,
    rate,
    feeBps: input.feeBps,
    maxSlippageBps: input.maxSlippageBps,
    rateSource: input.rateSource,
    createdAtMs: input.nowMs,
    expiresAtMs: input.nowMs + input.ttlSeconds * 1000,
    status: "quoted",
  };
}

/** Slippage of currentRate vs quoted rate, in bps (absolute). */
export function slippageBps(quotedRate: number, currentRate: number): number {
  if (!(quotedRate > 0) || !(currentRate > 0)) return Number.POSITIVE_INFINITY;
  return Math.round((Math.abs(currentRate - quotedRate) / quotedRate) * 10_000);
}

// ---------------------------------------------------------------------------
// Double-entry journals (per asset, lines sum to zero)
// ---------------------------------------------------------------------------

export type AccountKind =
  | "user_available"
  | "user_reserved"
  | "escrow"
  | "platform_pool"
  | "platform_revenue";

export interface JournalLine {
  asset: LedgerAsset;
  account: AccountKind;
  userId: string | null;
  amountMinor: bigint; // signed; <> 0
}
export interface Journal {
  id: string;
  entryType: string;
  referenceId: string;
  idempotencyKey: string;
  lines: JournalLine[];
}

export function assertJournalBalanced(j: Journal): void {
  if (j.lines.length < 2) refuse("unbalanced_journal", "Journal needs at least two lines.");
  const perAsset = new Map<LedgerAsset, bigint>();
  for (const l of j.lines) {
    if (l.amountMinor === 0n) refuse("unbalanced_journal", "Journal line amount is zero.");
    if ((l.account === "user_available" || l.account === "user_reserved") !== (l.userId !== null)) {
      refuse("unbalanced_journal", "User lines need a userId; platform lines must not carry one.");
    }
    perAsset.set(l.asset, (perAsset.get(l.asset) ?? 0n) + l.amountMinor);
  }
  for (const [asset, sum] of perAsset) {
    if (sum !== 0n) refuse("unbalanced_journal", `Journal does not balance for ${asset} (sum ${sum}).`);
  }
  // One asset per journal: cross-asset trades post two journals.
  if (perAsset.size !== 1) refuse("unbalanced_journal", "Journal mixes assets; post one journal per asset.");
}

// ---------------------------------------------------------------------------
// Proof of reserves (aggregate transparency data model)
// ---------------------------------------------------------------------------

export interface PoolObservation {
  asset: LedgerAsset;
  chain: string; // 'tron' | 'ethereum' | ... | 'float' | 'treasury'
  observedMinor: bigint;
  observedAtMs: number | null;
  source: string;
  configured: boolean;
}
export interface PorAssetRow {
  asset: LedgerAsset;
  liabilitiesMinor: bigint; // user available + reserved (+ revenue claims for stables)
  observedMinor: bigint;
  headroomMinor: bigint; // observed - liabilities (may be negative: shown, never hidden)
  coverageBps: number | null; // null when no liabilities
  stale: boolean;
  configured: boolean;
  status: "ok" | "shortfall" | "stale" | "unconfigured";
}

export function proofOfReserves(input: {
  liabilities: Partial<Record<LedgerAsset, bigint>>;
  observations: PoolObservation[];
  nowMs: number;
  maxObservationAgeMs: number;
}): PorAssetRow[] {
  return LEDGER_ASSETS.map((asset) => {
    const obs = input.observations.filter((o) => o.asset === asset);
    const configured = obs.length > 0 && obs.every((o) => o.configured);
    const observedMinor = obs.reduce((s, o) => s + o.observedMinor, 0n);
    const liabilitiesMinor = input.liabilities[asset] ?? 0n;
    const stale = obs.length === 0 ||
      obs.some((o) => o.observedAtMs === null ||
        input.nowMs - o.observedAtMs > input.maxObservationAgeMs);
    const headroomMinor = observedMinor - liabilitiesMinor;
    const coverageBps = liabilitiesMinor === 0n
      ? null
      : Number((observedMinor * 10_000n) / liabilitiesMinor);
    const status: PorAssetRow["status"] = !configured
      ? "unconfigured"
      : headroomMinor < 0n
      ? "shortfall"
      : stale
      ? "stale"
      : "ok";
    return {
      asset, liabilitiesMinor, observedMinor, headroomMinor,
      coverageBps, stale, configured, status,
    };
  });
}

// ---------------------------------------------------------------------------
// Reference engine (executable specification; SQL mirrors it)
// ---------------------------------------------------------------------------

export interface EngineConfig {
  convertEnabled: boolean;
  p2pStableEnabled: boolean;
  posStableEnabled: boolean;
  maxObservationAgeMs: number;
}

interface EscrowHold {
  id: string;
  sellerId: string;
  buyerId: string;
  asset: LedgerAsset; // USDT | USDC
  amountMinor: bigint;
  feeBps: number;
  status: "locked" | "released" | "refunded";
  expiresAtMs: number;
  idempotencyKey: string;
}
interface PaymentIntent {
  id: string;
  merchantId: string;
  purpose: "pos" | "payment_link";
  priceAsset: LedgerAsset;
  priceMinor: bigint;
  payAsset: LedgerAsset; // USDT | USDC
  grossPayMinor: bigint;
  feeMinor: bigint;
  feePayer: "buyer" | "seller";
  buyerTotalMinor: bigint;
  merchantReceivesMinor: bigint;
  rate: number;
  status: "created" | "paid" | "expired" | "cancelled";
  expiresAtMs: number;
  payerId: string | null;
}

const key = (userId: string, asset: LedgerAsset) => `${userId}:${asset}`;

export class StableLedgerEngine {
  readonly journals: Journal[] = [];
  private available = new Map<string, bigint>();
  private reserved = new Map<string, bigint>();
  private revenue = new Map<LedgerAsset, bigint>();
  /** Real platform inventory for BTC/USD/ZMW payouts. */
  private inventory = new Map<LedgerAsset, bigint>();
  private observations: PoolObservation[] = [];
  private quotes = new Map<string, ConvertQuote>();
  private escrows = new Map<string, EscrowHold>();
  private intents = new Map<string, PaymentIntent>();
  private idempotent = new Map<string, { fingerprint: string; result: unknown }>();
  private seq = 0;
  private tail: Promise<unknown> = Promise.resolve();

  constructor(private config: EngineConfig) {}

  /** Serialise every money mutation (SQL: stable_config row lock). */
  private run<T>(fn: () => T): Promise<T> {
    const p = this.tail.then(fn, fn);
    this.tail = p.catch(() => undefined);
    return p;
  }
  private nextId(prefix: string) {
    return `${prefix}_${++this.seq}`;
  }

  // -- test/setup surface (mirrors admin pool observation + seeding) --
  setObservation(o: PoolObservation) {
    this.observations = this.observations.filter(
      (x) => !(x.asset === o.asset && x.chain === o.chain),
    );
    this.observations.push(o);
  }
  setInventory(asset: LedgerAsset, minor: bigint) {
    this.inventory.set(asset, minor);
  }
  creditUser(userId: string, asset: LedgerAsset, minor: bigint) {
    // Deposit credit: only valid against observed backing for stables;
    // the caller (watcher) has already seen the on-chain transfer.
    this.available.set(key(userId, asset), this.balanceOf(userId, asset) + minor);
  }
  balanceOf(userId: string, asset: LedgerAsset): bigint {
    return this.available.get(key(userId, asset)) ?? 0n;
  }
  reservedOf(userId: string, asset: LedgerAsset): bigint {
    return this.reserved.get(key(userId, asset)) ?? 0n;
  }
  revenueOf(asset: LedgerAsset): bigint {
    return this.revenue.get(asset) ?? 0n;
  }
  inventoryOf(asset: LedgerAsset): bigint {
    return this.inventory.get(asset) ?? 0n;
  }
  liabilitiesOf(asset: LedgerAsset): bigint {
    let sum = this.revenueOf(asset);
    for (const [k, v] of this.available) if (k.endsWith(`:${asset}`)) sum += v;
    for (const [k, v] of this.reserved) if (k.endsWith(`:${asset}`)) sum += v;
    return sum;
  }

  private post(j: Journal) {
    assertJournalBalanced(j);
    this.journals.push(j);
  }
  private replay<T>(idemKey: string, fingerprint: string): T | null {
    const hit = this.idempotent.get(idemKey);
    if (!hit) return null;
    if (hit.fingerprint !== fingerprint) {
      refuse("idempotency_conflict", "Idempotency key was already used with different parameters.");
    }
    return hit.result as T;
  }
  private remember(idemKey: string, fingerprint: string, result: unknown) {
    this.idempotent.set(idemKey, { fingerprint, result });
  }

  /** Fresh observed backing for a stable asset, or refuse. */
  private stableHeadroom(asset: LedgerAsset, nowMs: number): bigint {
    const obs = this.observations.filter((o) => o.asset === asset);
    if (obs.length === 0 || obs.some((o) => !o.configured)) {
      refuse("pool_not_configured", `${asset} pool is not configured yet; convert is unavailable.`);
    }
    if (obs.some((o) => o.observedAtMs === null ||
      nowMs - o.observedAtMs > this.config.maxObservationAgeMs)) {
      refuse("pool_observation_stale", `${asset} pool balance observation is stale; refusing until it is refreshed.`);
    }
    const observed = obs.reduce((s, o) => s + o.observedMinor, 0n);
    return observed - this.liabilitiesOf(asset);
  }

  // -- Convert --------------------------------------------------------
  async createQuote(input: Omit<Parameters<typeof makeQuote>[0], "id">): Promise<ConvertQuote> {
    return this.run(() => {
      if (!this.config.convertEnabled) {
        refuse("not_enabled", "Convert is not enabled yet. It opens once pools/float are funded so every conversion is backed.");
      }
      const q = makeQuote({ ...input, id: this.nextId("quote") });
      this.quotes.set(q.id, q);
      return q;
    });
  }

  async executeConvert(input: {
    userId: string;
    quoteId: string;
    idempotencyKey: string;
    currentRates: AssetRates;
    nowMs: number;
  }): Promise<{ conversionId: string; quote: ConvertQuote; idempotentReplay: boolean }> {
    return this.run(() => {
      const fingerprint = `convert:${input.userId}:${input.quoteId}`;
      const hit = this.replay<{ conversionId: string; quote: ConvertQuote }>(
        input.idempotencyKey, fingerprint,
      );
      if (hit) return { ...hit, idempotentReplay: true };
      if (!this.config.convertEnabled) {
        refuse("not_enabled", "Convert is not enabled yet.");
      }
      const q = this.quotes.get(input.quoteId);
      if (!q || q.userId !== input.userId) refuse("quote_not_found", "Quote not found.");
      if (q!.status === "consumed") refuse("quote_consumed", "This quote was already executed.");
      if (input.nowMs > q!.expiresAtMs) {
        q!.status = "expired";
        refuse("quote_expired", "This quote has expired. Please get a fresh quote.");
      }
      const currentRate = grossConvertMinor(
        q!.fromAsset, q!.toAsset, q!.fromMinor, input.currentRates,
      ).rate;
      if (slippageBps(q!.rate, currentRate) > q!.maxSlippageBps) {
        refuse("slippage_exceeded", "The rate moved beyond your slippage limit. Please review a fresh quote.");
      }
      // Source balance (available only; reserved/escrow never spendable).
      if (this.balanceOf(input.userId, q!.fromAsset) < q!.fromMinor) {
        refuse("insufficient_balance", `Insufficient ${q!.fromAsset} balance.`);
      }
      // Destination backing — the honest-liquidity gate.
      if (isStableAsset(q!.toAsset)) {
        if (this.stableHeadroom(q!.toAsset, input.nowMs) < q!.grossToMinor) {
          refuse("pool_insufficient", `${q!.toAsset} pool backing is insufficient for this convert.`);
        }
      } else if (this.inventoryOf(q!.toAsset) < q!.netToMinor) {
        refuse("float_insufficient", `${q!.toAsset} float is insufficient for this convert.`);
      }
      // Apply.
      const conversionId = this.nextId("conv");
      this.available.set(key(input.userId, q!.fromAsset),
        this.balanceOf(input.userId, q!.fromAsset) - q!.fromMinor);
      if (!isStableAsset(q!.fromAsset)) {
        this.inventory.set(q!.fromAsset, this.inventoryOf(q!.fromAsset) + q!.fromMinor);
      }
      this.available.set(key(input.userId, q!.toAsset),
        this.balanceOf(input.userId, q!.toAsset) + q!.netToMinor);
      if (!isStableAsset(q!.toAsset)) {
        this.inventory.set(q!.toAsset, this.inventoryOf(q!.toAsset) - q!.netToMinor);
      }
      if (q!.feeToMinor > 0n) {
        this.revenue.set(q!.toAsset, this.revenueOf(q!.toAsset) + q!.feeToMinor);
      }
      this.post({
        id: this.nextId("journal"), entryType: "convert_out",
        referenceId: conversionId, idempotencyKey: `${input.idempotencyKey}:out`,
        lines: [
          { asset: q!.fromAsset, account: "user_available", userId: input.userId, amountMinor: -q!.fromMinor },
          { asset: q!.fromAsset, account: "platform_pool", userId: null, amountMinor: q!.fromMinor },
        ],
      });
      this.post({
        id: this.nextId("journal"), entryType: "convert_in",
        referenceId: conversionId, idempotencyKey: `${input.idempotencyKey}:in`,
        lines: [
          { asset: q!.toAsset, account: "platform_pool", userId: null, amountMinor: -q!.grossToMinor },
          { asset: q!.toAsset, account: "user_available", userId: input.userId, amountMinor: q!.netToMinor },
          ...(q!.feeToMinor > 0n
            ? [{ asset: q!.toAsset, account: "platform_revenue" as const, userId: null, amountMinor: q!.feeToMinor }]
            : []),
        ],
      });
      q!.status = "consumed";
      const result = { conversionId, quote: q! };
      this.remember(input.idempotencyKey, fingerprint, result);
      return { ...result, idempotentReplay: false };
    });
  }

  // -- P2P stablecoin escrow ------------------------------------------
  async p2pLock(input: {
    sellerId: string; buyerId: string; asset: LedgerAsset;
    amountMinor: bigint; feeBps: number; expiresAtMs: number;
    idempotencyKey: string;
  }): Promise<{ holdId: string; idempotentReplay: boolean }> {
    return this.run(() => {
      const fingerprint = `p2p_lock:${input.sellerId}:${input.buyerId}:${input.asset}:${input.amountMinor}`;
      const hit = this.replay<{ holdId: string }>(input.idempotencyKey, fingerprint);
      if (hit) return { ...hit, idempotentReplay: true };
      if (!this.config.p2pStableEnabled) {
        refuse("not_enabled", "Stablecoin P2P is not enabled yet.");
      }
      if (!isStableAsset(input.asset)) refuse("unsupported_asset", "P2P escrow here is USDT/USDC only.");
      assertFeeBps(input.feeBps);
      if (input.amountMinor <= 0n) refuse("invalid_amount", "Amount must be greater than zero.");
      if (this.balanceOf(input.sellerId, input.asset) < input.amountMinor) {
        refuse("insufficient_balance", `Insufficient ${input.asset} balance to lock escrow.`);
      }
      const holdId = this.nextId("escrow");
      this.available.set(key(input.sellerId, input.asset),
        this.balanceOf(input.sellerId, input.asset) - input.amountMinor);
      this.reserved.set(key(input.sellerId, input.asset),
        this.reservedOf(input.sellerId, input.asset) + input.amountMinor);
      this.escrows.set(holdId, {
        id: holdId, sellerId: input.sellerId, buyerId: input.buyerId,
        asset: input.asset, amountMinor: input.amountMinor,
        feeBps: input.feeBps, status: "locked",
        expiresAtMs: input.expiresAtMs, idempotencyKey: input.idempotencyKey,
      });
      this.post({
        id: this.nextId("journal"), entryType: "p2p_escrow_lock",
        referenceId: holdId, idempotencyKey: `${input.idempotencyKey}:lock`,
        lines: [
          { asset: input.asset, account: "user_available", userId: input.sellerId, amountMinor: -input.amountMinor },
          { asset: input.asset, account: "escrow", userId: null, amountMinor: input.amountMinor },
        ],
      });
      const result = { holdId };
      this.remember(input.idempotencyKey, fingerprint, result);
      return { ...result, idempotentReplay: false };
    });
  }

  async p2pSettle(input: {
    holdId: string; outcome: "release" | "refund"; idempotencyKey: string;
  }): Promise<{ holdId: string; feeMinor: bigint; idempotentReplay: boolean }> {
    return this.run(() => {
      const fingerprint = `p2p_settle:${input.holdId}:${input.outcome}`;
      const hit = this.replay<{ holdId: string; feeMinor: bigint }>(
        input.idempotencyKey, fingerprint,
      );
      if (hit) return { ...hit, idempotentReplay: true };
      const h = this.escrows.get(input.holdId);
      if (!h) refuse("hold_not_found", "Escrow hold not found.");
      if (h!.status !== "locked") {
        refuse("hold_settled", `Escrow hold is already ${h!.status}.`);
      }
      const { netMinor, feeMinor } = input.outcome === "release"
        ? applyFeeBps(h!.amountMinor, h!.feeBps)
        : { netMinor: h!.amountMinor, feeMinor: 0n };
      this.reserved.set(key(h!.sellerId, h!.asset),
        this.reservedOf(h!.sellerId, h!.asset) - h!.amountMinor);
      if (input.outcome === "release") {
        this.available.set(key(h!.buyerId, h!.asset),
          this.balanceOf(h!.buyerId, h!.asset) + netMinor);
        if (feeMinor > 0n) this.revenue.set(h!.asset, this.revenueOf(h!.asset) + feeMinor);
        h!.status = "released";
      } else {
        this.available.set(key(h!.sellerId, h!.asset),
          this.balanceOf(h!.sellerId, h!.asset) + h!.amountMinor);
        h!.status = "refunded";
      }
      this.post({
        id: this.nextId("journal"),
        entryType: input.outcome === "release" ? "p2p_escrow_release" : "p2p_escrow_refund",
        referenceId: h!.id, idempotencyKey: `${input.idempotencyKey}:settle`,
        lines: [
          { asset: h!.asset, account: "escrow", userId: null, amountMinor: -h!.amountMinor },
          ...(input.outcome === "release"
            ? [
              { asset: h!.asset, account: "user_available" as const, userId: h!.buyerId, amountMinor: netMinor },
              ...(feeMinor > 0n
                ? [{ asset: h!.asset, account: "platform_revenue" as const, userId: null, amountMinor: feeMinor }]
                : []),
            ]
            : [{ asset: h!.asset, account: "user_available" as const, userId: h!.sellerId, amountMinor: h!.amountMinor }]),
        ],
      });
      const result = { holdId: h!.id, feeMinor };
      this.remember(input.idempotencyKey, fingerprint, result);
      return { ...result, idempotentReplay: false };
    });
  }

  // -- POS / payment-link stablecoin intents ---------------------------
  async createPaymentIntent(input: {
    merchantId: string; purpose: "pos" | "payment_link";
    priceAsset: LedgerAsset; priceMinor: bigint;
    payAsset: LedgerAsset; rates: AssetRates; feeBps: number;
    feePayer: "buyer" | "seller"; nowMs: number; ttlSeconds: number;
    idempotencyKey: string;
  }): Promise<PaymentIntent & { idempotentReplay: boolean }> {
    return this.run(() => {
      const fingerprint = `intent:${input.merchantId}:${input.purpose}:${input.priceAsset}:${input.priceMinor}:${input.payAsset}:${input.feePayer}`;
      const hit = this.replay<PaymentIntent>(input.idempotencyKey, fingerprint);
      if (hit) return { ...hit, idempotentReplay: true };
      if (!this.config.posStableEnabled) {
        refuse("not_enabled", "Stablecoin POS/payment links are not enabled yet.");
      }
      if (!isStableAsset(input.payAsset)) {
        refuse("unsupported_asset", "POS/payment-link stablecoin intents are USDT/USDC only.");
      }
      const { grossMinor, rate } = grossConvertMinor(
        input.priceAsset, input.payAsset, input.priceMinor, input.rates,
      );
      const { feeMinor } = applyFeeBps(grossMinor, input.feeBps);
      if (grossMinor <= 0n) refuse("amount_too_small", "Amount is too small at the live rate.");
      const intent: PaymentIntent = {
        id: this.nextId("intent"),
        merchantId: input.merchantId, purpose: input.purpose,
        priceAsset: input.priceAsset, priceMinor: input.priceMinor,
        payAsset: input.payAsset, grossPayMinor: grossMinor, feeMinor,
        feePayer: input.feePayer,
        buyerTotalMinor: input.feePayer === "buyer" ? grossMinor + feeMinor : grossMinor,
        merchantReceivesMinor: input.feePayer === "buyer" ? grossMinor : grossMinor - feeMinor,
        rate, status: "created",
        expiresAtMs: input.nowMs + input.ttlSeconds * 1000, payerId: null,
      };
      this.intents.set(intent.id, intent);
      this.remember(input.idempotencyKey, fingerprint, intent);
      return { ...intent, idempotentReplay: false };
    });
  }

  /** Settle from the payer's internal custodial stable balance. External
   *  on-chain payment to an intent is a watcher credit (stream A) and
   *  must never be marked paid from a client assertion. */
  async settlePaymentIntent(input: {
    intentId: string; payerId: string; idempotencyKey: string; nowMs: number;
  }): Promise<{ intentId: string; idempotentReplay: boolean }> {
    return this.run(() => {
      const fingerprint = `intent_settle:${input.intentId}:${input.payerId}`;
      const hit = this.replay<{ intentId: string }>(input.idempotencyKey, fingerprint);
      if (hit) return { ...hit, idempotentReplay: true };
      const it = this.intents.get(input.intentId);
      if (!it) refuse("intent_not_found", "Payment intent not found.");
      if (it!.status === "paid") refuse("intent_paid", "This payment was already settled.");
      if (it!.status !== "created") refuse("intent_closed", `Payment intent is ${it!.status}.`);
      if (input.nowMs > it!.expiresAtMs) {
        it!.status = "expired";
        refuse("intent_expired", "This payment request has expired. Ask the merchant for a fresh one.");
      }
      if (this.balanceOf(input.payerId, it!.payAsset) < it!.buyerTotalMinor) {
        refuse("insufficient_balance", `Insufficient ${it!.payAsset} balance.`);
      }
      this.available.set(key(input.payerId, it!.payAsset),
        this.balanceOf(input.payerId, it!.payAsset) - it!.buyerTotalMinor);
      this.available.set(key(it!.merchantId, it!.payAsset),
        this.balanceOf(it!.merchantId, it!.payAsset) + it!.merchantReceivesMinor);
      if (it!.feeMinor > 0n) {
        this.revenue.set(it!.payAsset, this.revenueOf(it!.payAsset) + it!.feeMinor);
      }
      it!.status = "paid";
      it!.payerId = input.payerId;
      this.post({
        id: this.nextId("journal"), entryType: "stable_payment_intent_settle",
        referenceId: it!.id, idempotencyKey: `${input.idempotencyKey}:settle`,
        lines: [
          { asset: it!.payAsset, account: "user_available", userId: input.payerId, amountMinor: -it!.buyerTotalMinor },
          { asset: it!.payAsset, account: "user_available", userId: it!.merchantId, amountMinor: it!.merchantReceivesMinor },
          ...(it!.feeMinor > 0n
            ? [{ asset: it!.payAsset, account: "platform_revenue" as const, userId: null, amountMinor: it!.feeMinor }]
            : []),
        ],
      });
      const result = { intentId: it!.id };
      this.remember(input.idempotencyKey, fingerprint, result);
      return { ...result, idempotentReplay: false };
    });
  }

  proofOfReserves(nowMs: number): PorAssetRow[] {
    const liabilities: Partial<Record<LedgerAsset, bigint>> = {};
    for (const a of LEDGER_ASSETS) {
      // Stable liabilities are claims on the pool; BTC/fiat user
      // balances are claims on inventory/rails, reported the same way.
      liabilities[a] = isStableAsset(a)
        ? this.liabilitiesOf(a)
        : this.liabilitiesOf(a) - this.revenueOf(a);
    }
    const observations = [...this.observations];
    for (const a of ["BTC", "USD", "ZMW"] as LedgerAsset[]) {
      observations.push({
        asset: a, chain: a === "BTC" ? "treasury" : "float",
        observedMinor: this.inventoryOf(a) + liabilities[a]!,
        observedAtMs: nowMs, source: "inventory+liabilities",
        configured: true,
      });
    }
    return proofOfReserves({
      liabilities, observations, nowMs,
      maxObservationAgeMs: this.config.maxObservationAgeMs,
    });
  }
}
