// Pins for the checkout-clarity presentation (CEO order 2026-10-26
// 15:05 CAT): "Make sure that the checkout widget you make it clear
// that it's only bitcoin available for now. And make it both lightning
// and bitcoin so as some who love lightning won't feel left out."
//
// AMENDED 2026-10-30 (CEO directive: unfinished features stop being
// shown to regular users at all): layer 3 changed — card / mobile
// money / bank no longer render as disabled "Not available yet"
// tiles; they are not listed. The Bitcoin-only notice (layer 1)
// still sets the expectation in words. Layers 1, 2, 4 and 5 are
// unchanged from the 2026-10-26 contract.
//
// AMENDED 2026-11-11 (CEO order: fully implement the mobile-money
// rail): mobile money IS now a connected rail — but the 2026-10-30
// rule still governs its presentation: the tile renders ONLY when
// the seller has connected their own mobile money account (the
// checkout describe call reports it), never as an unconditional or
// unavailable method. Card and bank remain unconnected and unlisted,
// and the Bitcoin-only notice now shows only when mobile money is
// not connected for the seller either.
//
// The defect this prevents: card / mobile money / bank are NOT
// connected rails (no direct mobile-money connection yet, no PayPal Payouts yet) but
// the pay page presented them as ordinary selectable methods whose
// only truth arrived AFTER clicking Pay, as the server's
// not_configured failure — "available until it fails". A guest's
// default selection was literally "Card".
//
// Layers pinned here (source pins, the house style for this page —
// see paymentLinkFeeBreakdown.test.ts):
//  1. The Bitcoin-only notice renders at the payment-method step.
//  2. Bitcoin AND Lightning are first-class method-level tiles, and
//     the Lightning tile drives the attempt component's rail.
//  3. Card / bank are not offered at all, and mobile money only
//     when the seller connected it — no method tile is declared
//     unavailable; the old "availability is confirmed when you
//     click Pay" copy stays gone; the Pay button exists only for
//     the wallet flow, so no fiat tile can ever be submitted.
//  4. The Lightning invoice is visible copyable TEXT (mirroring the
//     on-chain address), not only a QR + copy button — desktop
//     Lightning users paste invoices.
//  5. The fee-bearer render contract survives the restructure:
//     buyer-pays breakdown lines + seller-pays classic view intact.

import { describe, it, expect } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (rel: string) => fs.readFileSync(path.resolve(here, rel), "utf8");

const pageSource = read("../../src/pages/PublicCheckout.tsx");
const btcComponentSource = read("../../src/components/payments/BitcoinLinkPayment.tsx");

describe("PublicCheckout — Bitcoin-only notice (source pin)", () => {
  it("states plainly that the checkout takes Bitcoin only, for now", () => {
    expect(pageSource).toContain("For now, this checkout takes Bitcoin only");
    expect(pageSource).toContain("pay on-chain or with Lightning");
    expect(pageSource).toContain("Card and mobile money are coming later.");
  });

  it("the notice sits at the payment-method step, for guests", () => {
    const labelIdx = pageSource.indexOf("<Label>Payment Method</Label>");
    const noticeIdx = pageSource.indexOf("For now, this checkout takes Bitcoin only");
    const gridIdx = pageSource.indexOf("methods.map");
    expect(labelIdx).toBeGreaterThan(-1);
    expect(noticeIdx).toBeGreaterThan(labelIdx);
    expect(gridIdx).toBeGreaterThan(noticeIdx);
  });

  it("a guest defaults to Bitcoin when the platform can receive it — never to Card", () => {
    expect(pageSource).toContain("if (bitcoinAvailable && !payerId) setBitcoinSelected(true);");
  });
});

describe("PublicCheckout — Bitcoin and Lightning as first-class method tiles", () => {
  it("both rails are method-level tiles when Bitcoin is available", () => {
    expect(pageSource).toContain("id: 'bitcoin' as const, icon: Bitcoin, label: 'Bitcoin', available: true");
    expect(pageSource).toContain("id: 'lightning' as const, icon: Zap, label: 'Lightning', available: true");
  });

  it("each tile selects its rail and the page passes the rail into the attempt flow", () => {
    expect(pageSource).toContain("setBitcoinRail('onchain');");
    expect(pageSource).toContain("setBitcoinRail('lightning');");
    expect(pageSource).toContain("initialRail={bitcoinRail}");
  });

  it("the signed-in BMaGlass Wallet tile stays a live method", () => {
    expect(pageSource).toContain("id: 'wallet' as const, icon: Wallet, label: 'BMaGlass Wallet', available: true");
  });
});

describe("PublicCheckout — unconnected fiat methods are not offered at all", () => {
  it("card and bank have no tiles; mobile money renders ONLY behind the seller-connected flag", () => {
    expect(pageSource).not.toContain("id: 'card' as const");
    expect(pageSource).not.toContain("id: 'bank' as const");
    // The mobile-money tile exists solely inside the conditional
    // spread driven by the describe response — an unconnected
    // seller's checkout never lists it (2026-10-30 rule, applied to
    // the now-connected rail per the 2026-11-11 amendment above).
    expect(pageSource).toContain("...(mobileMoneyAvailable ? [{ id: 'mobile_money' as const");
    expect(pageSource).toContain("setMobileMoneyAvailable(described.mobile_money_available === true)");
    // The Bitcoin-only notice must not claim exclusivity when the
    // seller takes mobile money — or when stablecoin is advertised.
    expect(pageSource).toContain("{!payerId && !mobileMoneyAvailable && !stablecoinCapability && (");
    // Stablecoin tile exists ONLY behind the server-advertised
    // capability (Stream E): no capability, no tile, ever.
    expect(pageSource).toContain("...(stablecoinCapability ? [{ id: 'stablecoin' as const");
    expect(pageSource).toContain("parseStablecoinCapability(described.stablecoin)");
  });

  it("no method is declared unavailable and no 'Not available yet' tile renders", () => {
    expect(pageSource).not.toContain("available: false");
    expect(pageSource).not.toContain(">Not available yet</span>");
  });

  it("the 'available until it fails' explainer copy is gone", () => {
    expect(pageSource).not.toContain("Availability is confirmed when you click Pay");
    expect(pageSource).not.toContain("Pay by debit or credit card.");
    expect(pageSource).not.toContain("Pay by mobile money.");
    expect(pageSource).not.toContain("Pay by bank transfer.");
  });

  it("the fiat Pay button renders only for the wallet flow", () => {
    // The guard also excludes the mobile-money selection: the wallet
    // Pay button can never submit a mobile-money payment (the momo
    // panel runs its own create/status flow).
    expect(pageSource).toContain("{!bitcoinSelected && !momoSelected && !stableSelected && paymentMethod === 'wallet' && (");
    expect(pageSource).toContain("Pay ${linkData?.currency} ${payTotal.toFixed(2)}");
  });
});

describe("BitcoinLinkPayment — rail follows the method-level choice", () => {
  it("accepts an initialRail prop and drives the tabs from it", () => {
    expect(btcComponentSource).toContain("initialRail?: 'onchain' | 'lightning';");
    expect(btcComponentSource).toContain("if (initialRail) setRail(initialRail);");
    expect(btcComponentSource).toContain("value={rail}");
    expect(btcComponentSource).toContain("onValueChange={(v) => setRail(v as 'onchain' | 'lightning')}");
    expect(btcComponentSource).not.toContain('defaultValue="onchain"');
  });
});

describe("BitcoinLinkPayment — the Lightning invoice is visible, copyable text", () => {
  it("renders the invoice in a read-only field, mirroring the address treatment", () => {
    expect(btcComponentSource).toContain('id="link-btc-invoice"');
    expect(btcComponentSource).toContain("value={attempt.lightning_invoice}");
    expect(btcComponentSource).toContain('aria-label="Copy Lightning invoice"');
  });

  it("the on-chain address keeps its visible copyable field", () => {
    expect(btcComponentSource).toContain('id="link-btc-address"');
    expect(btcComponentSource).toContain("value={attempt.onchain_address}");
    expect(btcComponentSource).toContain('aria-label="Copy Bitcoin address"');
  });

  it("open-in-wallet survives for Lightning", () => {
    expect(btcComponentSource).toContain("`lightning:${attempt.lightning_invoice}`");
    expect(btcComponentSource).toContain("Open in Lightning wallet");
  });
});

describe("PublicCheckout — fee-bearer render contract survives the restructure", () => {
  it("buyer-pays breakdown still renders through the pinned helper", () => {
    expect(pageSource).toContain("feeBreakdownForLink(linkData, priceAmount)");
    expect(pageSource).toContain(">Price</span>");
    expect(pageSource).toContain(">Platform fee</span>");
    expect(pageSource).toContain(">Total to pay</span>");
  });

  it("seller-pays classic single-total view is still the fallback", () => {
    expect(pageSource).toContain(">Amount Due</p>");
  });
});
