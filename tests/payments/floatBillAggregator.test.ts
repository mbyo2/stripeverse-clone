import { describe, expect, it } from "vitest";
import {
  FLOAT_RAILS as SERVER_RAILS,
  floatGate,
  formatFloatMinor as serverFormat,
  parseFloatAmount as serverParse,
} from "../../supabase/functions/_shared/float-core";
import {
  FLOAT_RAILS as CLIENT_RAILS,
  formatFloatMinor as clientFormat,
  parseFloatAmount as clientParse,
} from "../../src/utils/float";
import {
  BillAggregatorNotConfigured,
  billAggregatorGate,
  billProviderFloatRail,
  createUnconfiguredProvider,
  mapLencoProduct,
} from "../../supabase/functions/_shared/bill-aggregator";

describe("float gate (honesty)", () => {
  it("unconfigured rail is unavailable even with a balance figure", () => {
    expect(floatGate({ configured: false, balanceMinor: 1000, lowThresholdMinor: 0 }, 1).state)
      .toBe("not_configured");
  });
  it("zero float is unavailable — no fake float", () => {
    expect(floatGate({ configured: true, balanceMinor: 0, lowThresholdMinor: 0 }, 0).state)
      .toBe("not_configured");
  });
  it("insufficient float refuses; sufficient passes with low flag", () => {
    expect(floatGate({ configured: true, balanceMinor: 500, lowThresholdMinor: 0 }, 501).state)
      .toBe("insufficient");
    expect(floatGate({ configured: true, balanceMinor: 500, lowThresholdMinor: 500 }, 500))
      .toEqual({ state: "ok", low: true });
    expect(floatGate({ configured: true, balanceMinor: 500, lowThresholdMinor: 100 }, 1))
      .toEqual({ state: "ok", low: false });
  });
});

describe("float rails mirror (server/client)", () => {
  it("same rails, same minor units", () => {
    expect(CLIENT_RAILS).toEqual(SERVER_RAILS);
    expect(SERVER_RAILS.map((r) => r.rail)).toEqual([
      "lenco_zmw", "btc_sats", "usdt_tron", "usdt_ethereum", "usdt_base",
      "usdt_polygon", "usdt_arbitrum", "usdt_bsc", "bill_aggregator_zmw", "paypal_usd",
    ]);
  });
  it("parse/format agree and handle minor units", () => {
    for (const [raw, rail, minor] of [
      ["1,500.50", "lenco_zmw", 150050],
      ["-20", "paypal_usd", -2000],
      ["100000", "btc_sats", 100000],
      ["12.5", "usdt_tron", 12_500_000],
    ] as const) {
      expect(serverParse(raw, rail)).toBe(minor);
      expect(clientParse(raw, rail)).toBe(minor);
    }
    expect(serverParse("0", "lenco_zmw")).toBeNull();
    expect(serverParse("abc", "lenco_zmw")).toBeNull();
    expect(serverFormat(150050, "lenco_zmw")).toBe(clientFormat(150050, "lenco_zmw"));
    expect(serverFormat(100000, "btc_sats")).toBe("100,000 sats");
  });
});

describe("bill-aggregator gate (honesty)", () => {
  const base = {
    credentialsConfigured: true,
    enabledFlag: true,
    floatConfigured: true,
    floatBalanceMinor: 10000,
  };
  it("no credentials -> not_configured for every action", () => {
    for (const action of ["catalogue", "verify-customer", "pay", "status", "refund"] as const) {
      expect(billAggregatorGate({ ...base, credentialsConfigured: false, action }).state)
        .toBe("not_configured");
    }
  });
  it("pay/refund need flag AND funded float", () => {
    expect(billAggregatorGate({ ...base, enabledFlag: false, action: "pay" }).state)
      .toBe("not_enabled");
    expect(billAggregatorGate({ ...base, floatBalanceMinor: 0, action: "pay" }).state)
      .toBe("float_unavailable");
    expect(billAggregatorGate({ ...base, floatConfigured: false, action: "refund" }).state)
      .toBe("float_unavailable");
    expect(billAggregatorGate({ ...base, action: "pay" }).state).toBe("ready");
  });
  it("read-only probe needs credentials only", () => {
    expect(billAggregatorGate({
      credentialsConfigured: true, enabledFlag: false,
      floatConfigured: false, floatBalanceMinor: 0, action: "catalogue",
    }).state).toBe("ready");
  });
  it("provider float rails", () => {
    expect(billProviderFloatRail("lenco")).toBe("lenco_zmw");
    expect(billProviderFloatRail("kazang")).toBe("bill_aggregator_zmw");
  });
});

describe("unconfigured aggregator stub refuses honestly", () => {
  it("every method throws not_configured, never fake success", async () => {
    const p = createUnconfiguredProvider("aggregator");
    await expect(p.catalogue()).rejects.toBeInstanceOf(BillAggregatorNotConfigured);
    await expect(p.verifyCustomer("x", "12345")).rejects.toBeInstanceOf(BillAggregatorNotConfigured);
    await expect(p.pay({ productId: "x", customerId: "12345", amountMinor: 100, reference: "r" }))
      .rejects.toBeInstanceOf(BillAggregatorNotConfigured);
    await expect(p.status("r")).rejects.toBeInstanceOf(BillAggregatorNotConfigured);
    await expect(p.refund("r")).rejects.toBeInstanceOf(BillAggregatorNotConfigured);
  });
});

describe("Lenco product mapping", () => {
  it("normalises amount rules to minor units", () => {
    const p = mapLencoProduct({
      id: "prod-1", category: "electricity", vendor: "ZESCO",
      customerIdLabel: "Meter number",
      amount: { type: "range", minimum: "10", maximum: "5000" },
      commissionPercentage: 1.5,
    });
    expect(p).toMatchObject({
      productId: "prod-1", provider: "lenco", category: "electricity",
      amountType: "range", minAmountMinor: 1000, maxAmountMinor: 500000,
      commissionPercentage: 1.5,
    });
  });
});
