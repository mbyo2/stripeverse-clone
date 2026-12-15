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

// --- Swarm C: Flutterwave / Sampay / Cellulant plug-in readiness ---
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  BILL_PROVIDER_REGISTRY,
  buildBillReference,
  isKnownBillProvider,
  mapAggregatorStatus,
  normaliseBillCategory,
  normaliseBillProduct,
  resolveBillProvider,
  validateBillPayRequest,
} from "../../supabase/functions/_shared/bill-aggregator";

describe("bill provider registry (plug-in slots, no fake enable)", () => {
  it("names lenco + flutterwave + sampay + cellulant + generic", () => {
    expect(BILL_PROVIDER_REGISTRY.map((p) => p.id)).toEqual([
      "lenco", "flutterwave", "sampay", "cellulant", "aggregator",
    ]);
  });
  it("only lenco has a client; aggregators are stub slots", () => {
    for (const p of BILL_PROVIDER_REGISTRY) {
      expect(p.clientImplemented).toBe(p.id === "lenco");
      expect(p.floatRail).toBe(p.id === "lenco" ? "lenco_zmw" : "bill_aggregator_zmw");
    }
  });
  it("secret/flag slots are unique env names, never values", () => {
    const names = BILL_PROVIDER_REGISTRY.flatMap((p) => [p.secretName, p.enableFlagName]);
    expect(new Set(names).size).toBe(names.length);
    for (const n of names) expect(n).toMatch(/^[A-Z][A-Z0-9_]+$/);
    expect(resolveBillProvider("flutterwave")?.secretName).toBe("FLUTTERWAVE_BILL_SECRET_KEY");
    expect(resolveBillProvider(" Sampay ")?.enableFlagName).toBe("SAMPAY_BILL_ENABLED");
    expect(resolveBillProvider("cellulant")?.secretName).toBe("CELLULANT_BILL_API_KEY");
  });
  it("unknown providers resolve to null and must refuse", () => {
    expect(resolveBillProvider("kazang")).toBeNull();
    expect(resolveBillProvider("")).toBeNull();
    expect(resolveBillProvider(null)).toBeNull();
    expect(isKnownBillProvider("flutterwave")).toBe(true);
    expect(isKnownBillProvider("ontech")).toBe(false);
  });
  it("every named aggregator stub refuses every method", async () => {
    for (const id of ["flutterwave", "sampay", "cellulant", "aggregator"]) {
      const p = createUnconfiguredProvider(id);
      await expect(p.catalogue()).rejects.toBeInstanceOf(BillAggregatorNotConfigured);
      await expect(p.pay({ productId: "x", customerId: "12345", amountMinor: 100, reference: "bill-x-12345678" }))
        .rejects.toBeInstanceOf(BillAggregatorNotConfigured);
      await expect(p.refund("r")).rejects.toBeInstanceOf(BillAggregatorNotConfigured);
    }
  });
  it("edge fn wires the registry and invents no aggregator endpoints", () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const src = fs.readFileSync(
      path.resolve(here, "../../supabase/functions/bill-aggregator/index.ts"), "utf8");
    expect(src).toContain("resolveBillProvider");
    expect(src).toContain("bill_payments_not_configured");
    // No invented provider hosts: real base URLs land with a contract.
    for (const host of ["flutterwave.com", "samafricaonline.com", "cellulant.io", "tingg"]) {
      expect(src.toLowerCase()).not.toContain(host);
    }
    // Pay still refuses even after the gate: flags alone take no money.
    expect(src).toContain("Bill payments are not live yet. No money will be taken.");
  });
});

describe("bill gate float coverage", () => {
  const base = {
    credentialsConfigured: true, enabledFlag: true,
    floatConfigured: true, floatBalanceMinor: 5000,
  };
  it("pay amount above float refuses float_unavailable", () => {
    expect(billAggregatorGate({ ...base, action: "pay", amountMinor: 5001 }).state)
      .toBe("float_unavailable");
    expect(billAggregatorGate({ ...base, action: "pay", amountMinor: 5000 }).state)
      .toBe("ready");
  });
});

describe("aggregator normalisation (contract fixtures)", () => {
  it("categories alias honestly, unknown is other", () => {
    expect(normaliseBillCategory("Power")).toBe("electricity");
    expect(normaliseBillCategory("cable_tv")).toBe("cable-tv");
    expect(normaliseBillCategory("tuition")).toBe("school-fees");
    expect(normaliseBillCategory("lottery")).toBe("other");
    expect(normaliseBillCategory(null)).toBe("other");
  });
  it("product aliases map; absent commission/amounts stay null", () => {
    const p = normaliseBillProduct("sampay", {
      product_id: "zesco-1", type: "power", biller: "ZESCO",
      min_amount: "10", max_amount: 5000,
    });
    expect(p).toMatchObject({
      productId: "zesco-1", provider: "sampay", category: "electricity",
      vendor: "ZESCO", amountType: "range",
      minAmountMinor: 1000, maxAmountMinor: 500000,
      fixedAmountMinor: null, commissionPercentage: null,
    });
    const f = normaliseBillProduct("flutterwave", {
      code: "dstv-1", category: "cable", name: "DStv", fixed_amount: "250.50",
      commission_percentage: 2,
    });
    expect(f).toMatchObject({
      productId: "dstv-1", category: "cable-tv", amountType: "fixed",
      fixedAmountMinor: 25050, commissionPercentage: 2,
    });
  });
  it("status: unknown is pending, never successful", () => {
    expect(mapAggregatorStatus("SUCCESS")).toBe("successful");
    expect(mapAggregatorStatus("reversed")).toBe("failed");
    expect(mapAggregatorStatus("processing")).toBe("pending");
    expect(mapAggregatorStatus(undefined)).toBe("pending");
    expect(mapAggregatorStatus("")).toBe("pending");
  });
  it("pay request validation + reference shape", () => {
    const good = {
      productId: "zesco-1", customerId: "12345678901",
      amountMinor: 10000, reference: buildBillReference("cellulant", "abc12345"),
    };
    expect(good.reference).toBe("bill-cellulant-abc12345");
    expect(validateBillPayRequest(good).ok).toBe(true);
    expect(validateBillPayRequest({ ...good, amountMinor: 0 }).ok).toBe(false);
    expect(validateBillPayRequest({ ...good, amountMinor: 10.5 }).ok).toBe(false);
    expect(validateBillPayRequest({ ...good, reference: "x" }).ok).toBe(false);
    expect(validateBillPayRequest({ ...good, customerId: "" }).ok).toBe(false);
  });
});
