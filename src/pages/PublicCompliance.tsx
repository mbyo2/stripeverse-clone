import React from "react";
import { Link } from "react-router";
import Header from "@/components/Header";
import Footer from "@/components/Footer";

// Public compliance page (world-release fix, 2026-12-20): the landing
// page's "Read our compliance page" CTA and the footer Compliance
// link pointed at /compliance, which was guarded to
// admin/super_admin/business — guests hit a login wall and regular
// users were bounced home, so the Bank of Zambia disclosure was
// unreachable from the places that promise it. /compliance now
// renders this page for guests and regular users; the admin/business
// console keeps the same URL for those roles (see AnimatedRoutes).
// Copy mirrors Terms §2/§4, About's BoZ-readiness section and the
// Transparency page — the platform's existing honesty layer.
const PublicCompliance = () => {
  return (
    <div className="min-h-screen flex flex-col bg-background">
      <Header />
      <main className="flex-1 pt-6 pb-16 px-4 max-w-4xl mx-auto w-full">
        <h1 className="text-3xl font-bold mb-6">Compliance</h1>

        <div className="prose max-w-none text-foreground">
          <p className="text-muted-foreground mb-8">
            Where BMaGlass Pay honestly stands — no licence claim, no
            simulated features, and the gates that stay shut until the
            approvals, partners and float behind them are real.
          </p>

          <section className="mb-8">
            <h2 className="text-xl font-semibold mb-4">Regulatory status — read this first</h2>
            <p className="text-muted-foreground mb-4">
              BMaGlass Pay holds no Bank of Zambia licence or
              authorisation today. We have shared a service-by-service
              breakdown with the Bank of Zambia and are awaiting its
              guidance; we are not in an authorisation approval process
              to operate as a payment service provider under the National
              Payment Systems Act. We do not claim to hold any other
              financial-services licence today either, and we build our
              operations with Zambian financial regulations in mind.
            </p>
            <p className="text-muted-foreground">
              Balances held with BMaGlass Pay are not bank deposits and
              are not insured by any deposit-insurance scheme.
              Cryptocurrency and stablecoin balances are not insured
              either. There is no insurance fund and no third-party
              reserve audit yet, and our treasury float is small — do
              not keep more with us than you are prepared to trust.
            </p>
          </section>

          <section className="mb-8">
            <h2 className="text-xl font-semibold mb-4">What is live, and what is not</h2>
            <p className="text-muted-foreground mb-4">
              Live today: the Bitcoin wallet (custodial and self-custody,
              on-chain and Lightning), the peer-to-peer Bitcoin
              marketplace (Zambia only), Bitcoin payment links and POS,
              wallet-to-wallet transfers, PayPal deposits in US dollars,
              and merchant mobile-money collections in Zambia through
              the merchant's own connected gateway account (sandbox
              testing today; production collection is not live yet).
            </p>
            <p className="text-muted-foreground">
              Not live yet: virtual cards, card processing, USSD
              payments, direct MTN/Airtel/Zamtel mobile-money deposits
              and withdrawals, bank withdrawals, PayPal withdrawals, bill
              payments, Buy Now Pay Later, and agent cash-in/cash-out.
              Where the app shows these, it labels them as not live and
              takes no money for them. If a payment cannot settle, we
              refuse it before taking your money rather than completing
              it on paper.
            </p>
          </section>

          <section className="mb-8">
            <h2 className="text-xl font-semibold mb-4">Custody and settlement honesty</h2>
            <ul className="list-disc pl-5 mb-4 text-muted-foreground space-y-1">
              <li>In the custodial Bitcoin wallet, BMaGlass Pay holds the keys; balances depend on the platform's solvency and security. In the self-custody wallet you hold your own seed phrase and we cannot recover it.</li>
              <li>Send and Receive/Deposit are always visible. A custodial send or withdrawal settles only when the payout pool covers it; if it cannot, the platform refuses plainly instead of pretending it settled.</li>
              <li>Custodial USD/USDT balances stay disabled until custody arrangements, pool float and regulatory clearance are in place — no deposit address is shown while disabled.</li>
              <li>Zambian bill payments stay gated off until a licensed aggregator contract, funded float and enablement are real.</li>
              <li>Features are labelled Global, Zambia only or Select countries so you can see exactly where each service works.</li>
            </ul>
          </section>

          <section className="mb-8">
            <h2 className="text-xl font-semibold mb-4">Identity verification and account security</h2>
            <p className="text-muted-foreground mb-4">
              KYC is just-in-time: sign-up is email and password only, and
              identity verification is asked only when a feature requires
              it (such as higher P2P trading tiers or higher limits) —
              with government ID, a selfie captured live with your
              camera, proof of address, and human review. We do not
              promise a fixed verification turnaround.
            </p>
            <p className="text-muted-foreground">
              Payments are encrypted in transit, accounts support
              authenticator-app two-factor authentication, and
              transactions are monitored for fraud. Card payments are not
              live and we store no card numbers.
            </p>
          </section>

          <section>
            <h2 className="text-xl font-semibold mb-4">Read more</h2>
            <ul className="list-disc pl-5 text-muted-foreground space-y-1">
              <li><Link to="/terms-of-service" className="text-primary hover:underline">Terms of Service</Link> — including the regulatory-status and risk sections.</li>
              <li><Link to="/transparency" className="text-primary hover:underline">Transparency</Link> — how custody works and what we do not have yet.</li>
              <li><Link to="/privacy-policy" className="text-primary hover:underline">Privacy Policy</Link> — what we collect and who we share it with.</li>
              <li><Link to="/about" className="text-primary hover:underline">About</Link> — Bank of Zambia readiness and who runs BMaGlass Pay.</li>
            </ul>
            <p className="text-muted-foreground mt-4">
              Questions about compliance? Use the{" "}
              <Link to="/contact" className="text-primary hover:underline">contact form</Link>{" "}
              or write to BMaGlass Pay, Cairo Road, Lusaka, Zambia.
            </p>
          </section>
        </div>
      </main>
      <Footer />
    </div>
  );
};

export default PublicCompliance;
