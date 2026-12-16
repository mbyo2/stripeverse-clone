import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const about = readFileSync(join(process.cwd(), "src/pages/About.tsx"), "utf8");

describe("BoZ readiness + founder credibility (2026-12-16)", () => {
  it("states the verified Breez Time2Build 2025 win with source", () => {
    expect(about).toContain("Breez Time2Build Challenge 2025 winner");
    expect(about).toContain("OBS Studio plugin");
    expect(about).toContain("bitcoinnews.africa/from-lightning-bootcamp-graduate");
    expect(about).not.toContain("Time2Build Challenge 2015");
  });

  it("states economics-first teaching at Bitcoin Zambia", () => {
    expect(about).toContain("teaches economics and Bitcoin at Bitcoin Zambia");
    expect(about).toContain("cannot be understood without basic economics");
  });

  it("makes no Bank of Zambia licence claim", () => {
    expect(about).toContain("holds no Bank of Zambia licence or authorisation today");
    expect(about).toContain("regulatory sandbox");
    expect(about).toContain("virtual-asset service provider");
    expect(about).not.toMatch(/licensed by the Bank of Zambia/i);
    expect(about).not.toMatch(/authorised by the Bank of Zambia/i);
  });

  it("keeps custodial USDT and bill pay honestly gated", () => {
    expect(about).toContain("Custodial USD/USDT balances are built but disabled");
    expect(about).toContain("bill payments stay gated off");
    expect(about).toContain("refuses honestly instead of debiting");
    expect(about).toContain("Zambia only or Global");
  });
});
