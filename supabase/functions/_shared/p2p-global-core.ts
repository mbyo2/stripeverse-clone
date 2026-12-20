// p2p-global-core: pure spec + reference engine for the global P2P
// backend (migration 20261310). No imports, no Deno globals — the
// formulas and state machines here mirror the SQL exactly so they are
// unit-testable, and the registry mirror pins the honest defaults:
// only Zambia rails enabled; every global rail disabled until a
// super_admin enables it after legal/ops sign-off. No fake liquidity:
// ads exist only when a real user posts one backed by real balance.

export type P2pAsset = "BTC" | "USDT" | "USDC";
export const ASSET_DECIMALS: Record<P2pAsset, number> = {
  BTC: 8,
  USDT: 6,
  USDC: 6,
};

export interface RailSpec {
  code: string;
  country: string;
  currency: string;
  kind: string;
  enabled: boolean;
  reversible: boolean;
  chargebackHoldHours: number;
}

/** Mirror of the migration seed. Zambia = live today; rest = data. */
export const RAIL_REGISTRY: RailSpec[] = [
  { code: "zm_mtn_momo", country: "ZM", currency: "ZMW", kind: "mobile_money", enabled: true, reversible: false, chargebackHoldHours: 24 },
  { code: "zm_airtel_money", country: "ZM", currency: "ZMW", kind: "mobile_money", enabled: true, reversible: false, chargebackHoldHours: 24 },
  { code: "zm_zamtel_money", country: "ZM", currency: "ZMW", kind: "mobile_money", enabled: true, reversible: false, chargebackHoldHours: 24 },
  { code: "zm_bank_transfer", country: "ZM", currency: "ZMW", kind: "bank", enabled: true, reversible: false, chargebackHoldHours: 24 },
  { code: "ke_mpesa", country: "KE", currency: "KES", kind: "mobile_money", enabled: false, reversible: false, chargebackHoldHours: 24 },
  { code: "ng_bank_transfer", country: "NG", currency: "NGN", kind: "instant_bank", enabled: false, reversible: false, chargebackHoldHours: 24 },
  { code: "za_eft", country: "ZA", currency: "ZAR", kind: "bank", enabled: false, reversible: false, chargebackHoldHours: 24 },
  { code: "gh_momo", country: "GH", currency: "GHS", kind: "mobile_money", enabled: false, reversible: false, chargebackHoldHours: 24 },
  { code: "eu_sepa", country: "DE", currency: "EUR", kind: "bank", enabled: false, reversible: false, chargebackHoldHours: 72 },
  { code: "eu_sepa_instant", country: "FR", currency: "EUR", kind: "instant_bank", enabled: false, reversible: false, chargebackHoldHours: 72 },
  { code: "gb_faster_payments", country: "GB", currency: "GBP", kind: "instant_bank", enabled: false, reversible: false, chargebackHoldHours: 72 },
  { code: "us_ach", country: "US", currency: "USD", kind: "bank", enabled: false, reversible: true, chargebackHoldHours: 720 },
  { code: "us_wire", country: "US", currency: "USD", kind: "bank", enabled: false, reversible: false, chargebackHoldHours: 72 },
  { code: "intl_paypal", country: "US", currency: "USD", kind: "wallet", enabled: false, reversible: true, chargebackHoldHours: 720 },
  { code: "intl_wise", country: "GB", currency: "GBP", kind: "wallet", enabled: false, reversible: true, chargebackHoldHours: 336 },
  { code: "intl_revolut", country: "GB", currency: "GBP", kind: "wallet", enabled: false, reversible: true, chargebackHoldHours: 336 },
  { code: "ae_bank_transfer", country: "AE", currency: "AED", kind: "bank", enabled: false, reversible: false, chargebackHoldHours: 72 },
  { code: "in_upi", country: "IN", currency: "INR", kind: "instant_bank", enabled: false, reversible: false, chargebackHoldHours: 24 },
  { code: "br_pix", country: "BR", currency: "BRL", kind: "instant_bank", enabled: false, reversible: false, chargebackHoldHours: 24 },
  { code: "mx_spei", country: "MX", currency: "MXN", kind: "instant_bank", enabled: false, reversible: false, chargebackHoldHours: 24 },
  { code: "tr_bank_transfer", country: "TR", currency: "TRY", kind: "instant_bank", enabled: false, reversible: false, chargebackHoldHours: 24 },
  { code: "eg_wallet", country: "EG", currency: "EGP", kind: "mobile_money", enabled: false, reversible: false, chargebackHoldHours: 24 },
];

export const railByCode = (code: string): RailSpec | undefined =>
  RAIL_REGISTRY.find((r) => r.code === code);

/** Default fee: existing live truth 0.5% = 50 bps (fee schedule). */
export const DEFAULT_FEE_BPS = 50;

export function feeMinor(amountMinor: bigint, feeBps: number): bigint {
  if (amountMinor <= 0n || feeBps < 0 || feeBps > 500) {
    throw new Error("invalid fee inputs");
  }
  return (amountMinor * BigInt(feeBps)) / 10000n; // floor, as SQL
}

/** Fixed price, or floating = index * (1 + margin/100). */
export function adPrice(
  priceType: "fixed" | "floating" | "margin",
  fixedPrice: number | null,
  marginPercent: number | null,
  indexPrice: number | null,
): number {
  if (priceType === "fixed") {
    if (!fixedPrice || fixedPrice <= 0) throw new Error("price_unavailable");
    return fixedPrice;
  }
  if (!indexPrice || indexPrice <= 0) throw new Error("price_unavailable");
  if (marginPercent === null || marginPercent < -50 || marginPercent > 50) {
    throw new Error("invalid margin");
  }
  return indexPrice * (1 + marginPercent / 100);
}

export function cryptoFromFiat(
  fiat: number,
  price: number,
  asset: P2pAsset,
): bigint {
  if (fiat <= 0 || price <= 0) throw new Error("invalid amount");
  return BigInt(
    Math.floor((fiat / price) * 10 ** ASSET_DECIMALS[asset]),
  );
}

export function fiatFromCrypto(
  cryptoMinor: bigint,
  price: number,
  asset: P2pAsset,
): number {
  if (cryptoMinor <= 0n || price <= 0) throw new Error("invalid amount");
  const raw =
    (Number(cryptoMinor) / 10 ** ASSET_DECIMALS[asset]) * price;
  return Math.round(raw * 100) / 100;
}

/** Completion bps; null until a terminal order (never fake 0/100). */
export function completionBps(
  completed: number,
  cancelled: number,
  expired: number,
): number | null {
  const total = completed + cancelled + expired;
  if (total === 0) return null;
  return Math.round((10000 * completed) / total);
}

export type OrderStatus =
  | "escrow_locked"
  | "paid_marked"
  | "partially_released"
  | "disputed"
  | "completed"
  | "refunded"
  | "cancelled_unpaid"
  | "expired_unpaid";

const TRANSITIONS: Record<OrderStatus, OrderStatus[]> = {
  escrow_locked: ["paid_marked", "cancelled_unpaid", "expired_unpaid", "disputed"],
  paid_marked: ["partially_released", "completed", "disputed"],
  partially_released: ["partially_released", "completed", "disputed"],
  disputed: ["completed", "refunded"],
  completed: [],
  refunded: [],
  cancelled_unpaid: [],
  expired_unpaid: [],
};

export const canTransition = (from: OrderStatus, to: OrderStatus): boolean =>
  TRANSITIONS[from].includes(to);

export interface VelocityUsage {
  openOrders: number;
  ordersToday: number;
  ordersLastHour: number;
  samePairToday: number;
}
export interface VelocityCaps {
  maxOpenOrders: number;
  maxOrdersPerDay: number;
  maxOrdersPerHour: number;
  maxSamePairPerDay: number;
}
export const DEFAULT_CAPS: VelocityCaps = {
  maxOpenOrders: 5,
  maxOrdersPerDay: 20,
  maxOrdersPerHour: 10,
  maxSamePairPerDay: 5,
};

export function velocityRefusal(
  u: VelocityUsage,
  caps: VelocityCaps = DEFAULT_CAPS,
): string | null {
  if (u.openOrders >= caps.maxOpenOrders) return "too_many_open_orders";
  if (u.ordersToday >= caps.maxOrdersPerDay) return "daily_order_cap_reached";
  if (u.ordersLastHour >= caps.maxOrdersPerHour) {
    return "hourly_velocity_cap_reached";
  }
  if (u.samePairToday >= caps.maxSamePairPerDay) return "velocity_cap";
  return null;
}

/**
 * Reference escrow engine mirroring the SQL money path, used by the
 * attack proofs: lock debits available only; release debits seller
 * balance, credits buyer net + operator fee; refund restores
 * available; partial releases sum to at most the locked amount;
 * double-settle always throws.
 */
export class EscrowEngine {
  balances = new Map<string, bigint>();
  available = new Map<string, bigint>();
  private holds = new Map<
    string,
    { seller: string; buyer: string; remaining: bigint; feeBps: number; settled: boolean }
  >();

  fund(user: string, amount: bigint) {
    this.balances.set(user, (this.balances.get(user) ?? 0n) + amount);
    this.available.set(user, (this.available.get(user) ?? 0n) + amount);
  }
  balanceOf(u: string) {
    return this.balances.get(u) ?? 0n;
  }
  availableOf(u: string) {
    return this.available.get(u) ?? 0n;
  }

  lock(orderId: string, seller: string, buyer: string, amount: bigint, feeBps = DEFAULT_FEE_BPS) {
    if (seller === buyer) throw new Error("self_trade");
    if (amount <= 0n) throw new Error("invalid_amount");
    if (this.holds.has(orderId)) throw new Error("hold_exists");
    if (this.availableOf(seller) < amount) {
      throw new Error("insufficient_balance");
    }
    this.available.set(seller, this.availableOf(seller) - amount);
    this.holds.set(orderId, { seller, buyer, remaining: amount, feeBps, settled: false });
  }

  release(orderId: string, operator: string, partial?: bigint): bigint {
    const h = this.holds.get(orderId);
    if (!h || h.settled) throw new Error("hold_settled");
    const amount = partial ?? h.remaining;
    if (amount <= 0n || amount > h.remaining) {
      throw new Error("invalid_amount");
    }
    let fee = feeMinor(amount, h.feeBps);
    if (!operator || operator === h.seller || operator === h.buyer) fee = 0n;
    const net = amount - fee;
    this.balances.set(h.seller, this.balanceOf(h.seller) - amount);
    this.fund(h.buyer, net);
    if (fee > 0n) this.fund(operator, fee);
    h.remaining -= amount;
    if (h.remaining === 0n) h.settled = true;
    return fee;
  }

  refund(orderId: string) {
    const h = this.holds.get(orderId);
    if (!h || h.settled) throw new Error("hold_settled");
    this.available.set(h.seller, this.availableOf(h.seller) + h.remaining);
    h.remaining = 0n;
    h.settled = true;
  }

  remaining(orderId: string): bigint {
    return this.holds.get(orderId)?.remaining ?? 0n;
  }

  /** Sum of balances must equal total funded minus nothing: fees and
   *  nets stay inside the system; locked escrow is seller balance. */
  totalBalances(): bigint {
    let t = 0n;
    for (const v of this.balances.values()) t += v;
    return t;
  }
}
