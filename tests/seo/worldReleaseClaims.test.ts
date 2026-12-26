// World-release claims pins (2026-12-20, Fix Wave C). The frontend
// claims audit found public surfaces contradicting the platform's
// own honesty layer (Terms/Transparency/scope registry). These pins
// keep the corrected claims corrected:
//   1. /compliance is public for guests (no login wall on the BoZ
//      disclosure); the admin/business console keeps the URL.
//   2. FAQ/Help/Support carry no invented settlement product, card
//      storage, solutions-engineer org, or unmeetable SLAs.
//   3. Privacy Policy claims no card tokenisation / penetration
//      testing / BoZ compliance that does not exist.
//   4. Hero/landing make no unconditional withdrawal or worldwide
//      sell-for-kwacha promise.
//   5. llms.txt + /business meta do not overclaim PayPal-send or
//      live mobile-money collection; P2P is labelled Zambia only.
//   6. Mobile bottom nav carries Receive + Send (Bitcoin rails).
//   7. P2P and PayPal fees are disclosed before confirm.
//   8. Dark is the default theme.

import { describe, it, expect } from "vitest";
import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";

const read = (p: string) => readFileSync(resolve(process.cwd(), p), "utf8");

describe("public compliance page", () => {
  it("/compliance renders the public page, not a role guard", () => {
    const routes = read("src/components/AnimatedRoutes.tsx");
    expect(routes).toContain('path="/compliance" element={<ComplianceRoute />}');
    expect(routes).toContain("PublicCompliance");
    expect(existsSync(resolve(process.cwd(), "src/pages/PublicCompliance.tsx"))).toBe(true);
  });

  it("the public page states the BoZ position plainly", () => {
    const page = read("src/pages/PublicCompliance.tsx");
    expect(page).toContain("holds no Bank of Zambia licence or");
    expect(page).toContain("awaiting its");
    expect(page).toContain("not in an authorisation approval process");
    expect(page).not.toContain("currently pending");
    expect(page).toContain("not bank deposits");
    expect(page).not.toMatch(/holds a Bank of Zambia licence(?! or)/);
  });
});

describe("FAQ / Help / Support honesty", () => {
  const faq = read("src/pages/Faq.tsx");
  const help = read("src/pages/Help.tsx");
  const support = read("src/pages/Support.tsx");

  it("no tokenised card storage claim (no cards are stored)", () => {
    for (const src of [faq, help, support]) {
      expect(src).not.toContain("tokenised card storage");
    }
  });

  it("no invented settlement product or support org", () => {
    expect(faq).not.toContain("same-day settlement");
    expect(faq).not.toContain("Configure settlement frequency");
    expect(faq).not.toContain("solutions engineers");
    expect(faq).not.toContain("developer community");
    expect(faq).toContain("There are no settlement reports");
  });

  it("sign-up is email + password; no 24h KYC / reply SLAs", () => {
    expect(faq).toContain("Enter your email and a password");
    for (const src of [faq, help, support]) {
      expect(src).not.toContain("within 24 hours");
      expect(src).not.toContain("completes within 24");
    }
  });

  it("money-safety answer carries the uninsured/no-licence truth", () => {
    expect(faq).toContain("holds no Bank of Zambia licence or authorisation today");
    expect(faq).toContain("not insured");
  });
});

describe("privacy policy honesty", () => {
  const privacy = read("src/pages/PrivacyPolicy.tsx");
  it("claims no card tokenisation, pen-testing or BoZ compliance", () => {
    expect(privacy).not.toContain("tokenisation for card data");
    expect(privacy).not.toContain("penetration testing");
    expect(privacy).not.toContain("Complying with Bank of Zambia regulations");
    expect(privacy).not.toContain("payment card details");
    expect(privacy).toContain("We do not collect or store payment card numbers");
  });
});

describe("hero / landing promises", () => {
  it("no unconditional withdrawal or worldwide sell-for-kwacha", () => {
    const hero = read("src/components/Hero.tsx");
    expect(hero).not.toContain("whenever you like");
    const landing = read("src/components/LandingSections.tsx");
    expect(landing).not.toContain("Sell Bitcoin from your phone");
    expect(landing).toContain("In Zambia you can also sell Bitcoin for kwacha");
  });
});

describe("llms.txt + business meta", () => {
  const llms = read("public/llms.txt");
  it("PayPal is receive/deposit only; mobile money is sandbox-qualified", () => {
    expect(llms).not.toContain("send and receive payments via PayPal");
    expect(llms).toContain("PayPal withdrawals are not live yet");
    expect(llms).toContain("production collection is not live yet");
    expect(llms).toContain("P2P marketplace (Zambia only)");
    expect(llms).toContain("does not hold a Bank of Zambia licence");
  });

  it("/business meta does not claim live mobile-money collection", () => {
    const meta = read("src/lib/pageMeta.ts");
    expect(meta).not.toContain("Accept Bitcoin & Mobile Money Payments");
    expect(meta).toContain("sandbox testing today");
    expect(meta).toContain('"/compliance"');
  });
});

describe("mobile nav + fee disclosure + theme", () => {
  it("bottom nav carries Receive and Send on the Bitcoin rails", () => {
    const nav = read("src/components/MobileBottomNav.tsx");
    expect(nav).toContain("label: 'Receive'");
    expect(nav).toContain("/bitcoin-wallet?action=receive");
    expect(nav).toContain("/bitcoin-wallet?action=send");
    expect(nav).not.toContain("path: '/transfer'");
    const wallet = read("src/pages/BitcoinWallet.tsx");
    expect(wallet).toContain('navAction === "receive"');
    expect(wallet).toContain('navAction === "send"');
  });

  it("P2P fee is shown before the order opens", () => {
    const card = read("src/components/p2p/AdCard.tsx");
    expect(card).toContain("BMaGlass fee:");
    expect(card).toContain("charged");
    expect(card).toContain("buyerReceivesSats");
  });

  it("PayPal 1% receiving fee is shown at link creation and deposit", () => {
    const links = read("src/pages/PaymentLinks.tsx");
    expect(links).toContain("Payments made through PayPal instead carry a 1%");
    const wallet = read("src/pages/Wallet.tsx");
    expect(wallet).toContain("no receiving fee on deposits into your own wallet");
  });

  it("dark is the default theme", () => {
    expect(read("src/main.tsx")).toContain('defaultTheme="dark"');
  });
});
