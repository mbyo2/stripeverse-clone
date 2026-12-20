import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  adPrice,
  canTransition,
  completionBps,
  cryptoFromFiat,
  EscrowEngine,
  feeMinor,
  fiatFromCrypto,
  RAIL_REGISTRY,
  velocityRefusal,
} from "../../supabase/functions/_shared/p2p-global-core";
import { buildRpcArgs, P2P_ACTIONS } from "../../supabase/functions/_shared/p2p-request";

const migration = readFileSync(
  new URL(
    "../../supabase/migrations/20261310_p2p_global_backend.sql",
    import.meta.url,
  ),
  "utf8",
);

describe("registry honesty", () => {
  it("only Zambia rails are enabled; every global rail ships disabled", () => {
    const enabled = RAIL_REGISTRY.filter((r) => r.enabled);
    expect(enabled.map((r) => r.code).sort()).toEqual([
      "zm_airtel_money",
      "zm_bank_transfer",
      "zm_mtn_momo",
      "zm_zamtel_money",
    ]);
    for (const code of ["eu_sepa", "gb_faster_payments", "intl_paypal", "ke_mpesa"]) {
      expect(RAIL_REGISTRY.find((r) => r.code === code)?.enabled).toBe(false);
    }
  });
  it("reversible rails carry a chargeback hold window", () => {
    for (const r of RAIL_REGISTRY.filter((x) => x.reversible)) {
      expect(r.chargebackHoldHours).toBeGreaterThanOrEqual(336);
    }
  });
  it("migration seeds no ads, orders, ratings or liquidity", () => {
    // The only ads/orders/ratings inserts are inside user-called RPCs
    // (one each); there is no seed VALUES block creating liquidity.
    expect(migration.match(/INSERT INTO public\.p2p_ads\b/gi)).toHaveLength(1);
    expect(migration.match(/INSERT INTO public\.p2p_orders\b/gi)).toHaveLength(1);
    expect(migration).not.toMatch(/INSERT INTO public\.p2p_wallets/i);
    expect(migration).not.toMatch(/seed(ed)? (ads|liquidity|orders)/i);
  });
  it("migration grants are scoped and RPCs are service-role only", () => {
    expect(migration).not.toMatch(/GRANT[^;]*TO public/i);
    expect(migration).toContain("REVOKE ALL ON FUNCTION %s FROM anon");
    expect(migration).toContain("GRANT EXECUTE ON FUNCTION %s TO service_role");
    expect(migration).toContain("ENABLE ROW LEVEL SECURITY");
  });
});

describe("pricing and fees", () => {
  it("fixed and floating prices", () => {
    expect(adPrice("fixed", 1_500_000, null, null)).toBe(1_500_000);
    expect(adPrice("floating", null, 2, 100)).toBeCloseTo(102);
    expect(adPrice("floating", null, -1.5, 100)).toBeCloseTo(98.5);
    expect(() => adPrice("floating", null, 2, null)).toThrow();
    expect(() => adPrice("floating", null, 99, 100)).toThrow();
  });
  it("fiat/crypto conversion floors crypto, rounds fiat", () => {
    expect(cryptoFromFiat(1500, 1_500_000, "BTC")).toBe(100_000n);
    expect(cryptoFromFiat(100, 25, "USDT")).toBe(4_000_000n);
    expect(fiatFromCrypto(100_000n, 1_500_000, "BTC")).toBe(1500);
  });
  it("fee is 50bps floor by default and bounded", () => {
    expect(feeMinor(100_000n, 50)).toBe(500n);
    expect(feeMinor(199n, 50)).toBe(0n);
    expect(() => feeMinor(100n, 501)).toThrow();
  });
  it("completion is null until a terminal order", () => {
    expect(completionBps(0, 0, 0)).toBeNull();
    expect(completionBps(9, 1, 0)).toBe(9000);
  });
});

describe("escrow attack proofs (reference engine = SQL semantics)", () => {
  it("lock debits available only; release pays net + fee; totals conserved", () => {
    const e = new EscrowEngine();
    e.fund("seller", 1_000_000n);
    e.lock("o1", "seller", "buyer", 100_000n);
    expect(e.balanceOf("seller")).toBe(1_000_000n);
    expect(e.availableOf("seller")).toBe(900_000n);
    const fee = e.release("o1", "operator");
    expect(fee).toBe(500n);
    expect(e.balanceOf("buyer")).toBe(99_500n);
    expect(e.balanceOf("operator")).toBe(500n);
    expect(e.balanceOf("seller")).toBe(900_000n);
    expect(e.totalBalances()).toBe(1_000_000n);
  });
  it("double-settle and refund-after-release throw", () => {
    const e = new EscrowEngine();
    e.fund("s", 10_000n);
    e.lock("o", "s", "b", 10_000n);
    e.release("o", "op");
    expect(() => e.release("o", "op")).toThrow("hold_settled");
    expect(() => e.refund("o")).toThrow("hold_settled");
  });
  it("partial releases never exceed the lock", () => {
    const e = new EscrowEngine();
    e.fund("s", 100_000n);
    e.lock("o", "s", "b", 100_000n);
    e.release("o", "op", 40_000n);
    expect(e.remaining("o")).toBe(60_000n);
    expect(() => e.release("o", "op", 60_001n)).toThrow();
    e.release("o", "op", 60_000n);
    expect(e.remaining("o")).toBe(0n);
    expect(e.totalBalances()).toBe(100_000n);
  });
  it("refund restores available; over-lock and self-trade throw", () => {
    const e = new EscrowEngine();
    e.fund("s", 5_000n);
    expect(() => e.lock("x", "s", "s", 1n)).toThrow("self_trade");
    expect(() => e.lock("x", "s", "b", 5_001n)).toThrow("insufficient_balance");
    e.lock("o", "s", "b", 5_000n);
    e.refund("o");
    expect(e.availableOf("s")).toBe(5_000n);
    expect(e.balanceOf("s")).toBe(5_000n);
  });
  it("operator who is a party earns no fee", () => {
    const e = new EscrowEngine();
    e.fund("s", 10_000n);
    e.lock("o", "s", "b", 10_000n);
    expect(e.release("o", "s")).toBe(0n);
    expect(e.balanceOf("b")).toBe(10_000n);
  });
});

describe("velocity and state machine", () => {
  it("caps refuse in order", () => {
    const base = { openOrders: 0, ordersToday: 0, ordersLastHour: 0, samePairToday: 0 };
    expect(velocityRefusal(base)).toBeNull();
    expect(velocityRefusal({ ...base, openOrders: 5 })).toBe("too_many_open_orders");
    expect(velocityRefusal({ ...base, ordersLastHour: 10 })).toBe("hourly_velocity_cap_reached");
    expect(velocityRefusal({ ...base, samePairToday: 5 })).toBe("velocity_cap");
  });
  it("terminal states are final; paid cannot cancel", () => {
    expect(canTransition("escrow_locked", "paid_marked")).toBe(true);
    expect(canTransition("paid_marked", "cancelled_unpaid")).toBe(false);
    expect(canTransition("completed", "refunded")).toBe(false);
    expect(canTransition("partially_released", "completed")).toBe(true);
  });
});

describe("edge action table", () => {
  it("global actions exist, entry-gated where they open exposure", () => {
    for (const a of [
      "global_create_ad", "global_create_order", "global_mark_paid",
      "global_release", "global_cancel", "global_rate_order",
      "global_open_appeal", "global_decide_appeal", "global_set_registry",
    ]) {
      expect(P2P_ACTIONS[a]?.kind).toBe("rpc");
    }
    const create = P2P_ACTIONS["global_create_order"];
    expect(create.kind === "rpc" && create.entry).toBe(true);
    const release = P2P_ACTIONS["global_release"];
    expect(release.kind === "rpc" && !release.entry).toBe(true);
  });
  it("body cannot smuggle actor or index price", () => {
    const built = buildRpcArgs("global_create_order", {
      ad_id: "11111111-1111-4111-8111-111111111111",
      payment_method_id: "22222222-2222-4222-8222-222222222222",
      rail_code: "zm_mtn_momo",
      fiat_amount: 500,
      index_price: 1,
      p_taker_id: "33333333-3333-4333-8333-333333333333",
      idempotency_key: "test-key-123",
    });
    expect(built.ok).toBe(true);
    if (built.ok) {
      expect(built.value.args).not.toHaveProperty("p_taker_id");
      expect(built.value.args).not.toHaveProperty("p_index_price");
    }
  });
});
