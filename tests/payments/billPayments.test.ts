import { describe, expect, it } from "vitest";
import {
  billPayGate,
  mapBillStatus,
  mapLencoBillsError,
  validateBillAmount,
  validateCustomerId,
} from "../../supabase/functions/_shared/bill-payments";

describe("bill-pay gate (honesty)", () => {
  it("refuses everything when no secret is configured", () => {
    expect(billPayGate({ secretConfigured: false, enabledFlag: true, action: "catalogue" }).state)
      .toBe("not_configured");
  });
  it("refuses pay until the enabled flag is set, even with a secret", () => {
    expect(billPayGate({ secretConfigured: true, enabledFlag: false, action: "pay" }).state)
      .toBe("not_enabled");
  });
  it("allows read-only catalogue with a secret (probe path)", () => {
    expect(billPayGate({ secretConfigured: true, enabledFlag: false, action: "catalogue" }).state)
      .toBe("ready");
  });
});

describe("Lenco bills error mapping", () => {
  it("maps errorCode 13 (permission denied, probed 2026-12-15) to not-enabled", () => {
    const mapped = mapLencoBillsError(403, {
      errorCode: "13",
      message: "The API key does not have permission to access bill payments",
    });
    expect(mapped.code).toBe("bill_payments_not_enabled");
    expect(mapped.httpStatus).toBe(503);
  });
  it("maps other failures to biller_unavailable, never success", () => {
    expect(mapLencoBillsError(500, null).code).toBe("biller_unavailable");
  });
});

describe("amount + customer validation", () => {
  it("fixed products ignore user amount and use the fixed price", () => {
    expect(validateBillAmount(999, { type: "fixed", fixed: "50", minimum: null, maximum: null }))
      .toEqual({ ok: true, amount: 50 });
  });
  it("range products enforce min/max", () => {
    const rule = { type: "range" as const, fixed: null, minimum: "5", maximum: "500" };
    expect(validateBillAmount(3, rule).ok).toBe(false);
    expect(validateBillAmount(100, rule)).toEqual({ ok: true, amount: 100 });
  });
  it("customer ids are conservative", () => {
    expect(validateCustomerId("0961 111 111")).toBe("0961111111");
    expect(validateCustomerId("'; DROP TABLE")).toBeNull();
    expect(validateCustomerId("ab")).toBeNull();
  });
});

describe("status mapping", () => {
  it("unknown provider status stays pending, never successful", () => {
    expect(mapBillStatus("whatever")).toBe("pending");
    expect(mapBillStatus("successful")).toBe("successful");
    expect(mapBillStatus("failed")).toBe("failed");
  });
});
