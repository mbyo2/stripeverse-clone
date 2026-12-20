// Stream B: atomic double-entry ledger / convert / P2P escrow /
// POS+link intents / PoR — executable specification tests.
// Includes concurrency (pool race, double-spend), replay and
// idempotency-conflict proofs against the reference engine whose
// formulas/state machines migration 20261295 mirrors in SQL.

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import {
  applyFeeBps,
  assertJournalBalanced,
  grossConvertMinor,
  LedgerRefusal,
  makeQuote,
  proofOfReserves,
  slippageBps,
  StableLedgerEngine,
  type AssetRates,
} from "../../supabase/functions/_shared/stablecoin-ledger-core";

const RATES: AssetRates = {
  BTC: 100_000, // $100k
  USDT: 1,
  USDC: 1,
  USD: 1,
  ZMW: 1 / 25, // USD/ZMW 25
};
const NOW = 1_800_000_000_000;

function engine(over: Partial<ConstructorParameters<typeof StableLedgerEngine>[0]> = {}) {
  return new StableLedgerEngine({
    convertEnabled: true,
    p2pStableEnabled: true,
    posStableEnabled: true,
    maxObservationAgeMs: 15 * 60_000,
    ...over,
  });
}
function fundUsdtPool(e: StableLedgerEngine, micro: bigint, atMs = NOW) {
  e.setObservation({
    asset: "USDT", chain: "tron", observedMinor: micro,
    observedAtMs: atMs, source: "test", configured: true,
  });
}
function fundUsdcPool(e: StableLedgerEngine, micro: bigint, atMs = NOW) {
  e.setObservation({
    asset: "USDC", chain: "base", observedMinor: micro,
    observedAtMs: atMs, source: "test", configured: true,
  });
}
const code = (p: Promise<unknown>) =>
  p.then(() => "ok", (err) => (err as LedgerRefusal).code ?? String(err));

describe("quote math: fees %, expiry fields, slippage", () => {
  it("BTC -> USDT gross/net/fee exact", () => {
    // 100_000 sats = 0.001 BTC = $100 = 100 USDT gross; 1.5% fee.
    const q = makeQuote({
      id: "q1", userId: "u1", fromAsset: "BTC", toAsset: "USDT",
      fromMinor: 100_000n, rates: RATES, feeBps: 150, maxSlippageBps: 200,
      rateSource: "test", nowMs: NOW, ttlSeconds: 60,
    });
    expect(q.grossToMinor).toBe(100_000_000n);
    expect(q.netToMinor).toBe(98_500_000n);
    expect(q.feeToMinor).toBe(1_500_000n);
    expect(q.expiresAtMs - q.createdAtMs).toBe(60_000);
  });
  it("ZMW -> USDC and USD -> ZMW", () => {
    expect(grossConvertMinor("ZMW", "USDC", 250_000n, RATES).grossMinor)
      .toBe(100_000_000n); // K2,500 = $100
    expect(grossConvertMinor("USD", "ZMW", 10_000n, RATES).grossMinor)
      .toBe(250_000n); // $100 = K2,500
  });
  it("fee split floors net, fee is remainder, zero fee is exact", () => {
    expect(applyFeeBps(101n, 150)).toEqual({ netMinor: 99n, feeMinor: 2n });
    expect(applyFeeBps(101n, 0)).toEqual({ netMinor: 101n, feeMinor: 0n });
    expect(() => applyFeeBps(101n, 10_000)).toThrowError(LedgerRefusal);
  });
  it("slippage bps", () => {
    expect(slippageBps(100, 102)).toBe(200);
    expect(slippageBps(100, 100)).toBe(0);
  });
  it("refuses same asset, dust, bad rates", () => {
    const base = {
      id: "q", userId: "u", fromMinor: 100n, rates: RATES, feeBps: 0,
      maxSlippageBps: 100, rateSource: "t", nowMs: NOW, ttlSeconds: 60,
    };
    expect(() => makeQuote({ ...base, fromAsset: "USDT", toAsset: "USDT" }))
      .toThrowError(/different assets/);
    expect(() => makeQuote({ ...base, fromAsset: "ZMW", toAsset: "BTC", fromMinor: 1n }))
      .toThrowError(LedgerRefusal);
    expect(() => grossConvertMinor("BTC", "USD", 1n, { ...RATES, BTC: 0 }))
      .toThrowError(/refusing to guess/);
  });
});

describe("convert: honest liquidity gates", () => {
  it("disabled by default refuses", async () => {
    const e = engine({ convertEnabled: false });
    await expect(code(e.createQuote({
      userId: "u1", fromAsset: "USD", toAsset: "USDT", fromMinor: 100n,
      rates: RATES, feeBps: 0, maxSlippageBps: 100, rateSource: "t",
      nowMs: NOW, ttlSeconds: 60,
    }))).resolves.toBe("not_enabled");
  });

  it("into USDT refused with no pool, stale pool, and short pool; succeeds when backed", async () => {
    const e = engine();
    e.creditUser("u1", "USD", 20_000n); // $200
    const mk = () => e.createQuote({
      userId: "u1", fromAsset: "USD", toAsset: "USDT", fromMinor: 10_000n,
      rates: RATES, feeBps: 100, maxSlippageBps: 200, rateSource: "t",
      nowMs: NOW, ttlSeconds: 60,
    });
    // No observation at all.
    let q = await mk();
    await expect(code(e.executeConvert({
      userId: "u1", quoteId: q.id, idempotencyKey: "k-nopool-1",
      currentRates: RATES, nowMs: NOW,
    }))).resolves.toBe("pool_not_configured");
    // Stale observation.
    fundUsdtPool(e, 1_000_000_000n, NOW - 16 * 60_000);
    q = await mk();
    await expect(code(e.executeConvert({
      userId: "u1", quoteId: q.id, idempotencyKey: "k-stale-1",
      currentRates: RATES, nowMs: NOW,
    }))).resolves.toBe("pool_observation_stale");
    // Fresh but short: gross is 100 USDT, pool holds 50.
    fundUsdtPool(e, 50_000_000n);
    q = await mk();
    await expect(code(e.executeConvert({
      userId: "u1", quoteId: q.id, idempotencyKey: "k-short-1",
      currentRates: RATES, nowMs: NOW,
    }))).resolves.toBe("pool_insufficient");
    expect(e.balanceOf("u1", "USD")).toBe(20_000n); // nothing moved
    // Backed: succeeds, fee to revenue, journals balanced per asset.
    fundUsdtPool(e, 100_000_000n);
    q = await mk();
    const r = await e.executeConvert({
      userId: "u1", quoteId: q.id, idempotencyKey: "k-ok-0001",
      currentRates: RATES, nowMs: NOW,
    });
    expect(r.idempotentReplay).toBe(false);
    expect(e.balanceOf("u1", "USD")).toBe(10_000n);
    expect(e.balanceOf("u1", "USDT")).toBe(99_000_000n);
    expect(e.revenueOf("USDT")).toBe(1_000_000n);
    expect(e.inventoryOf("USD")).toBe(10_000n); // fiat leg credited float
    for (const j of e.journals) assertJournalBalanced(j);
    expect(e.journals).toHaveLength(2);
  });

  it("into fiat/BTC refused without float (legacy fake-liquidity hole)", async () => {
    const e = engine();
    fundUsdtPool(e, 500_000_000n);
    e.creditUser("u1", "USDT", 100_000_000n);
    const q = await e.createQuote({
      userId: "u1", fromAsset: "USDT", toAsset: "ZMW",
      fromMinor: 100_000_000n, rates: RATES, feeBps: 0,
      maxSlippageBps: 200, rateSource: "t", nowMs: NOW, ttlSeconds: 60,
    });
    await expect(code(e.executeConvert({
      userId: "u1", quoteId: q.id, idempotencyKey: "k-fiat-01",
      currentRates: RATES, nowMs: NOW,
    }))).resolves.toBe("float_insufficient");
    e.setInventory("ZMW", 250_000n);
    const r = await e.executeConvert({
      userId: "u1", quoteId: q.id, idempotencyKey: "k-fiat-02",
      currentRates: RATES, nowMs: NOW,
    });
    expect(r.quote.netToMinor).toBe(250_000n);
    expect(e.balanceOf("u1", "ZMW")).toBe(250_000n);
    expect(e.inventoryOf("ZMW")).toBe(0n);
  });

  it("USDT <-> USDC both pool-gated", async () => {
    const e = engine();
    fundUsdtPool(e, 500_000_000n);
    e.creditUser("u1", "USDT", 50_000_000n);
    const q = await e.createQuote({
      userId: "u1", fromAsset: "USDT", toAsset: "USDC",
      fromMinor: 50_000_000n, rates: RATES, feeBps: 50,
      maxSlippageBps: 100, rateSource: "t", nowMs: NOW, ttlSeconds: 60,
    });
    await expect(code(e.executeConvert({
      userId: "u1", quoteId: q.id, idempotencyKey: "k-usdc-01",
      currentRates: RATES, nowMs: NOW,
    }))).resolves.toBe("pool_not_configured");
    fundUsdcPool(e, 50_000_000n);
    await e.executeConvert({
      userId: "u1", quoteId: q.id, idempotencyKey: "k-usdc-02",
      currentRates: RATES, nowMs: NOW,
    });
    expect(e.balanceOf("u1", "USDC")).toBe(49_750_000n);
  });

  it("expired quote and slippage beyond limit refuse; within limit executes at quoted rate", async () => {
    const e = engine();
    fundUsdtPool(e, 500_000_000n);
    e.creditUser("u1", "BTC", 100_000n);
    const q1 = await e.createQuote({
      userId: "u1", fromAsset: "BTC", toAsset: "USDT", fromMinor: 50_000n,
      rates: RATES, feeBps: 0, maxSlippageBps: 100, rateSource: "t",
      nowMs: NOW, ttlSeconds: 60,
    });
    await expect(code(e.executeConvert({
      userId: "u1", quoteId: q1.id, idempotencyKey: "k-exp-001",
      currentRates: RATES, nowMs: NOW + 61_000,
    }))).resolves.toBe("quote_expired");
    const q2 = await e.createQuote({
      userId: "u1", fromAsset: "BTC", toAsset: "USDT", fromMinor: 50_000n,
      rates: RATES, feeBps: 0, maxSlippageBps: 100, rateSource: "t",
      nowMs: NOW, ttlSeconds: 60,
    });
    await expect(code(e.executeConvert({
      userId: "u1", quoteId: q2.id, idempotencyKey: "k-slip-01",
      currentRates: { ...RATES, BTC: 103_000 }, nowMs: NOW,
    }))).resolves.toBe("slippage_exceeded");
    await e.executeConvert({
      userId: "u1", quoteId: q2.id, idempotencyKey: "k-slip-02",
      currentRates: { ...RATES, BTC: 100_500 }, nowMs: NOW,
    });
    expect(e.balanceOf("u1", "USDT")).toBe(50_000_000n); // quoted, not live
  });
});

describe("concurrency, double-spend, replay", () => {
  it("two concurrent converts racing one pool: exactly one wins", async () => {
    const e = engine();
    fundUsdtPool(e, 100_000_000n); // backs exactly one $100 convert
    e.creditUser("u1", "USD", 10_000n);
    e.creditUser("u2", "USD", 10_000n);
    const mk = (u: string) => e.createQuote({
      userId: u, fromAsset: "USD", toAsset: "USDT", fromMinor: 10_000n,
      rates: RATES, feeBps: 0, maxSlippageBps: 100, rateSource: "t",
      nowMs: NOW, ttlSeconds: 60,
    });
    const [q1, q2] = [await mk("u1"), await mk("u2")];
    const results = await Promise.allSettled([
      e.executeConvert({ userId: "u1", quoteId: q1.id, idempotencyKey: "race-0001", currentRates: RATES, nowMs: NOW }),
      e.executeConvert({ userId: "u2", quoteId: q2.id, idempotencyKey: "race-0002", currentRates: RATES, nowMs: NOW }),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const loser = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect((loser.reason as LedgerRefusal).code).toBe("pool_insufficient");
    expect(e.liabilitiesOf("USDT")).toBe(100_000_000n); // never over-issued
  });

  it("double-spend: two concurrent executes against one balance", async () => {
    const e = engine();
    fundUsdtPool(e, 500_000_000n);
    e.creditUser("u1", "USD", 10_000n);
    const mk = () => e.createQuote({
      userId: "u1", fromAsset: "USD", toAsset: "USDT", fromMinor: 10_000n,
      rates: RATES, feeBps: 0, maxSlippageBps: 100, rateSource: "t",
      nowMs: NOW, ttlSeconds: 60,
    });
    const [q1, q2] = [await mk(), await mk()];
    const results = await Promise.allSettled([
      e.executeConvert({ userId: "u1", quoteId: q1.id, idempotencyKey: "ds-000001", currentRates: RATES, nowMs: NOW }),
      e.executeConvert({ userId: "u1", quoteId: q2.id, idempotencyKey: "ds-000002", currentRates: RATES, nowMs: NOW }),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(e.balanceOf("u1", "USD")).toBe(0n);
    expect(e.balanceOf("u1", "USDT")).toBe(100_000_000n);
  });

  it("concurrent replay of same key+params executes once; different params conflict", async () => {
    const e = engine();
    fundUsdtPool(e, 500_000_000n);
    e.creditUser("u1", "USD", 20_000n);
    const q = await e.createQuote({
      userId: "u1", fromAsset: "USD", toAsset: "USDT", fromMinor: 10_000n,
      rates: RATES, feeBps: 0, maxSlippageBps: 100, rateSource: "t",
      nowMs: NOW, ttlSeconds: 60,
    });
    const args = {
      userId: "u1", quoteId: q.id, idempotencyKey: "replay-001",
      currentRates: RATES, nowMs: NOW,
    };
    const [a, b] = await Promise.all([
      e.executeConvert(args), e.executeConvert(args),
    ]);
    expect(a.conversionId).toBe(b.conversionId);
    expect([a.idempotentReplay, b.idempotentReplay].sort()).toEqual([false, true]);
    expect(e.balanceOf("u1", "USDT")).toBe(100_000_000n);
    // Same key, different quote = conflict, no movement.
    const q2 = await e.createQuote({
      userId: "u1", fromAsset: "USD", toAsset: "USDT", fromMinor: 10_000n,
      rates: RATES, feeBps: 0, maxSlippageBps: 100, rateSource: "t",
      nowMs: NOW, ttlSeconds: 60,
    });
    await expect(code(e.executeConvert({
      ...args, quoteId: q2.id,
    }))).resolves.toBe("idempotency_conflict");
    // Consumed quote under a fresh key refuses.
    await expect(code(e.executeConvert({
      ...args, idempotencyKey: "replay-002",
    }))).resolves.toBe("quote_consumed");
    expect(e.balanceOf("u1", "USD")).toBe(10_000n);
  });
});

describe("P2P stablecoin escrow", () => {
  it("lock reserves, release pays buyer net of fee %, exactly once", async () => {
    const e = engine();
    fundUsdcPool(e, 500_000_000n);
    e.creditUser("seller", "USDC", 100_000_000n);
    const { holdId } = await e.p2pLock({
      sellerId: "seller", buyerId: "buyer", asset: "USDC",
      amountMinor: 100_000_000n, feeBps: 50, // p2p_fee_percent 0.5
      expiresAtMs: NOW + 3600_000, idempotencyKey: "p2p-lock-1",
    });
    expect(e.balanceOf("seller", "USDC")).toBe(0n);
    expect(e.reservedOf("seller", "USDC")).toBe(100_000_000n);
    const r = await e.p2pSettle({ holdId, outcome: "release", idempotencyKey: "p2p-rel-01" });
    expect(r.feeMinor).toBe(500_000n);
    expect(e.balanceOf("buyer", "USDC")).toBe(99_500_000n);
    expect(e.revenueOf("USDC")).toBe(500_000n);
    // Replay same key returns original; fresh key refuses double-settle.
    const replay = await e.p2pSettle({ holdId, outcome: "release", idempotencyKey: "p2p-rel-01" });
    expect(replay.idempotentReplay).toBe(true);
    await expect(code(e.p2pSettle({
      holdId, outcome: "refund", idempotencyKey: "p2p-rel-02",
    }))).resolves.toBe("hold_settled");
    for (const j of e.journals) assertJournalBalanced(j);
  });

  it("refund returns full amount, no fee; lock beyond balance refuses; disabled refuses", async () => {
    const e = engine();
    e.creditUser("seller", "USDT", 10_000_000n);
    await expect(code(e.p2pLock({
      sellerId: "seller", buyerId: "buyer", asset: "USDT",
      amountMinor: 20_000_000n, feeBps: 50, expiresAtMs: NOW + 1000,
      idempotencyKey: "p2p-lock-2",
    }))).resolves.toBe("insufficient_balance");
    const { holdId } = await e.p2pLock({
      sellerId: "seller", buyerId: "buyer", asset: "USDT",
      amountMinor: 10_000_000n, feeBps: 50, expiresAtMs: NOW + 1000,
      idempotencyKey: "p2p-lock-3",
    });
    await e.p2pSettle({ holdId, outcome: "refund", idempotencyKey: "p2p-ref-01" });
    expect(e.balanceOf("seller", "USDT")).toBe(10_000_000n);
    expect(e.revenueOf("USDT")).toBe(0n);
    const off = engine({ p2pStableEnabled: false });
    off.creditUser("s", "USDT", 1_000_000n);
    await expect(code(off.p2pLock({
      sellerId: "s", buyerId: "b", asset: "USDT", amountMinor: 1_000_000n,
      feeBps: 50, expiresAtMs: NOW + 1000, idempotencyKey: "p2p-lock-4",
    }))).resolves.toBe("not_enabled");
  });
});

describe("POS / payment-link stablecoin intents", () => {
  it("seller-pays and buyer-pays fee pictures; settle exactly once; expiry refuses", async () => {
    const e = engine();
    e.creditUser("payer", "USDT", 300_000_000n);
    // K2,500 price = 100 USDT gross, 2.5% link fee.
    const sellerPays = await e.createPaymentIntent({
      merchantId: "shop", purpose: "pos", priceAsset: "ZMW",
      priceMinor: 250_000n, payAsset: "USDT", rates: RATES, feeBps: 250,
      feePayer: "seller", nowMs: NOW, ttlSeconds: 900,
      idempotencyKey: "intent-001",
    });
    expect(sellerPays.grossPayMinor).toBe(100_000_000n);
    expect(sellerPays.feeMinor).toBe(2_500_000n);
    expect(sellerPays.buyerTotalMinor).toBe(100_000_000n);
    expect(sellerPays.merchantReceivesMinor).toBe(97_500_000n);
    await e.settlePaymentIntent({
      intentId: sellerPays.id, payerId: "payer",
      idempotencyKey: "intent-pay-1", nowMs: NOW,
    });
    expect(e.balanceOf("shop", "USDT")).toBe(97_500_000n);
    expect(e.revenueOf("USDT")).toBe(2_500_000n);
    await expect(code(e.settlePaymentIntent({
      intentId: sellerPays.id, payerId: "payer",
      idempotencyKey: "intent-pay-2", nowMs: NOW,
    }))).resolves.toBe("intent_paid");

    const buyerPays = await e.createPaymentIntent({
      merchantId: "shop", purpose: "payment_link", priceAsset: "USD",
      priceMinor: 10_000n, payAsset: "USDT", rates: RATES, feeBps: 250,
      feePayer: "buyer", nowMs: NOW, ttlSeconds: 900,
      idempotencyKey: "intent-002",
    });
    expect(buyerPays.buyerTotalMinor).toBe(102_500_000n);
    expect(buyerPays.merchantReceivesMinor).toBe(100_000_000n);
    await expect(code(e.settlePaymentIntent({
      intentId: buyerPays.id, payerId: "payer",
      idempotencyKey: "intent-pay-3", nowMs: NOW + 901_000,
    }))).resolves.toBe("intent_expired");
    for (const j of e.journals) assertJournalBalanced(j);
  });
});

describe("proof of reserves", () => {
  it("coverage, shortfall, stale and unconfigured are shown honestly", () => {
    const rows = proofOfReserves({
      liabilities: { USDT: 100_000_000n, USDC: 100_000_000n },
      observations: [
        { asset: "USDT", chain: "tron", observedMinor: 150_000_000n, observedAtMs: NOW, source: "t", configured: true },
        { asset: "USDC", chain: "base", observedMinor: 80_000_000n, observedAtMs: NOW, source: "t", configured: true },
      ],
      nowMs: NOW, maxObservationAgeMs: 900_000,
    });
    const usdt = rows.find((r) => r.asset === "USDT")!;
    expect(usdt.coverageBps).toBe(15_000);
    expect(usdt.headroomMinor).toBe(50_000_000n);
    expect(usdt.status).toBe("ok");
    const usdc = rows.find((r) => r.asset === "USDC")!;
    expect(usdc.status).toBe("shortfall");
    expect(usdc.headroomMinor).toBe(-20_000_000n);
    expect(rows.find((r) => r.asset === "BTC")!.status).toBe("unconfigured");
    const stale = proofOfReserves({
      liabilities: { USDT: 1n },
      observations: [{ asset: "USDT", chain: "tron", observedMinor: 2n, observedAtMs: NOW - 901_000, source: "t", configured: true }],
      nowMs: NOW, maxObservationAgeMs: 900_000,
    });
    expect(stale.find((r) => r.asset === "USDT")!.status).toBe("stale");
  });
});

describe("migration 20261295 contract (static pins)", () => {
  const sql = readFileSync(
    new URL("../../supabase/migrations/20261295_stablecoin_ledger_convert.sql", import.meta.url),
    "utf8",
  );
  it("ships disabled, no seed liquidity, service-role money RPCs", () => {
    expect(sql).toMatch(/convert_enabled boolean NOT NULL DEFAULT false/);
    expect(sql).toMatch(/p2p_stable_enabled boolean NOT NULL DEFAULT false/);
    expect(sql).toMatch(/pos_stable_enabled boolean NOT NULL DEFAULT false/);
    expect(sql).not.toMatch(/convert_enabled[^;]*DEFAULT true/);
    expect(sql).toMatch(/REVOKE EXECUTE ON FUNCTION %s FROM anon, authenticated, PUBLIC/);
    expect(sql).toMatch(/GRANT EXECUTE ON FUNCTION %s TO service_role/);
  });
  it("locks config first (serialises pool gate), checks expiry/slippage/float", () => {
    expect(sql).toMatch(/FROM public\.stable_config c WHERE c\.id = 1 FOR UPDATE/);
    expect(sql).toMatch(/quote_expired|quote has expired/);
    expect(sql).toMatch(/slippage/);
    expect(sql).toMatch(/float_insufficient|float is insufficient/);
    expect(sql).toMatch(/pool_insufficient|pool backing is insufficient/);
    expect(sql).toMatch(/idempotency_conflict|already used with different/);
  });
  it("double-entry journal balance enforced in DB", () => {
    expect(sql).toMatch(/stable_ledger_entries/);
    expect(sql).toMatch(/DEFERRABLE INITIALLY DEFERRED/);
    expect(sql).toMatch(/journal does not balance/);
  });
  it("no secrets, no xprv, no enabling XPUB bypass", () => {
    expect(sql).not.toMatch(/xprv|private_key|seed_phrase/i);
  });
});
