// Bank of Zambia proposal page pins (CEO directive 2027-01-02).
//
// The /bank-of-zambia page proposes Bitcoin infrastructure, regulated
// routes for Zambia to access/hold Bitcoin assets, and a ZMW digital
// coin issued/backed under Bank of Zambia authority. Truth guardrails
// pinned here: proposal only — no partnership/endorsement/licence
// claim, the coin does not exist and is not legal tender, pre-revenue
// with users testing, stablecoin flags off, and no pricing talk.

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { PUBLIC_PAGE_META, SITEMAP_PATHS } from "../../src/lib/pageMeta";

const read = (p: string) => readFileSync(resolve(process.cwd(), p), "utf8");
const page = read("src/pages/BankOfZambia.tsx");

describe("BoZ proposal page guardrails", () => {
  it("is framed as a proposal, never a partnership or endorsement", () => {
    expect(page).toContain("A proposal — not a partnership");
    expect(page).toContain("Nothing here is agreed, endorsed or licensed");
    expect(page).toContain("subject to the Bank");
    expect(page).not.toMatch(/in partnership with the Bank/i);
    expect(page).not.toMatch(/endorsed by the Bank/i);
    expect(page).not.toMatch(/approved by the Bank of Zambia/i);
  });

  it("states no licence, pre-revenue, users testing, flags off", () => {
    expect(page).toContain("holds no Bank of Zambia licence");
    expect(page).toContain("not in an authorisation approval process");
    expect(page).toContain("pre-revenue");
    expect(page).toContain("Real users are testing");
    expect(page).toContain("flags stay off");
  });

  it("the proposed coin does not exist and is not legal tender", () => {
    expect(page).toContain("does not exist");
    expect(page).toContain("not legal tender");
    expect(page).toContain("nothing to");
    expect(page).toContain("issued and backed under Bank of Zambia authority");
    expect(page).not.toMatch(/now available|buy the coin|invest in the coin/i);
  });

  it("covers regulated Bitcoin routes and the gated roadmap", () => {
    expect(page).toContain("regulated routes");
    expect(page).toContain("multi-signature");
    expect(page).toContain("volatility");
    expect(page).toContain("Phase 0 — Guidance");
    expect(page).toContain("not financial advice");
  });

  it("states the US Strategic Bitcoin Reserve model accurately", () => {
    expect(page).toContain("Strategic Bitcoin Reserve");
    expect(page).toContain("Executive Order 14233");
    expect(page).toContain("6 March 2025");
    expect(page).toContain("finally forfeited");
    expect(page).toContain("shall not be sold");
    expect(page).toContain("budget-neutral");
    // The Reserve is Treasury-held; the Fed is not the buyer.
    expect(page).toContain("Secretary of the Treasury");
    expect(page).toContain(
      "The Federal Reserve does not buy or hold Bitcoin",
    );
    expect(page).toContain("not allowed to own Bitcoin");
    expect(page).not.toMatch(/Federal Reserve (buys|holds|purchased)/i);
    expect(page).not.toMatch(/Fed (buys|holds|is buying) Bitcoin/i);
    expect(page).not.toMatch(/US central bank (buys|holds)/i);
    expect(page).not.toMatch(/America'?s central bank bought/i);
  });

  it("adapts the model for Zambia with mandate, custody and risk limits", () => {
    expect(page).toContain("Legal mandate first");
    expect(page).toContain("Bank of Zambia Act, 2022");
    expect(page).toContain("surplus or stranded energy");
    expect(page).toContain("phased and capped");
    expect(page).toContain("AML/KYC");
    expect(page).toContain("Multi-signature cold custody");
    expect(page).toContain("attestation");
    expect(page).toContain("not propose to custody Zambia");
    expect(page).toContain("technology, education");
  });

  it("carries no pricing talk and no safer-than comparison", () => {
    expect(page).not.toMatch(/\bfee/i);
    expect(page).not.toMatch(/safer than/i);
    expect(page).not.toMatch(/Binance/i);
  });

  it("uses the navy/gold shell", () => {
    expect(page).toContain("#003087");
    expect(page).toContain("#FFC439");
  });
});

describe("BoZ proposal wiring", () => {
  it("route, meta, sitemap and footer all carry the page", () => {
    expect(read("src/components/AnimatedRoutes.tsx")).toContain(
      'path="/bank-of-zambia"',
    );
    expect(PUBLIC_PAGE_META["/bank-of-zambia"]).toBeDefined();
    expect(SITEMAP_PATHS).toContain("/bank-of-zambia");
    expect(read("public/sitemap.xml")).toContain(
      "https://bmaglasspay.online/bank-of-zambia",
    );
    expect(read("src/components/Footer.tsx")).toContain("/bank-of-zambia");
    expect(read("src/pages/About.tsx")).toContain("/bank-of-zambia");
  });

  it("metadata keeps the guardrails too", () => {
    const meta = PUBLIC_PAGE_META["/bank-of-zambia"];
    expect(meta.description).toContain("proposal only");
    expect(meta.description).toContain("does not exist");
    expect(meta.title + meta.description).not.toMatch(/\bfee/i);
  });
});
