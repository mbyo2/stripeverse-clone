import React from "react";
import { Link } from "react-router";
import Header from "@/components/Header";
import Footer from "@/components/Footer";

// Anti-fake audit 2026-12-15: these terms previously described
// services that are not live (card processing, USSD payments,
// virtual cards, subscription tiers) with invented settlement
// times, and omitted crypto/P2P/USDT risk and regulatory status.
// Every statement below matches what the platform actually does
// today; features that are not live are named as not live.
const TermsOfService = () => {
  return (
    <div className="min-h-screen flex flex-col bg-background">
      <Header />
      <main className="flex-1 pt-6 pb-16 px-4 max-w-4xl mx-auto w-full">
        <h1 className="text-3xl font-bold mb-6">Terms of Service</h1>

        <div className="prose max-w-none text-foreground">
          <p className="text-muted-foreground mb-8">Last updated: December 15, 2026</p>

          <section className="mb-8">
            <h2 className="text-xl font-semibold mb-4">1. Introduction</h2>
            <p className="text-muted-foreground">Welcome to BMaGlass Pay ("Company", "we", "our", "us"). These Terms of Service ("Terms") govern your use of our website and payment services. By accessing or using our service, you agree to be bound by these Terms.</p>
          </section>

          <section className="mb-8">
            <h2 className="text-xl font-semibold mb-4">2. Regulatory status — read this first</h2>
            <p className="text-muted-foreground mb-4">BMaGlass Pay holds no Bank of Zambia licence or authorisation today. We have shared a service-by-service breakdown with the Bank of Zambia and are awaiting its guidance; we are not in an authorisation approval process to operate as a payment service provider under the National Payment Systems Act, and we do not claim to hold any other financial-services licence today. We build our operations with Zambian financial regulations in mind.</p>
            <p className="text-muted-foreground">Balances held with BMaGlass Pay are not bank deposits and are not insured by any deposit-insurance scheme. Cryptocurrency and stablecoin balances are not insured either.</p>
          </section>

          <section className="mb-8">
            <h2 className="text-xl font-semibold mb-4">3. Account Registration</h2>
            <p className="text-muted-foreground mb-4">You must provide accurate, complete, and current information. You are responsible for maintaining the confidentiality of your account credentials and for all activities under your account. You must be at least 18 years old to create an account.</p>
            <p className="text-muted-foreground">Some features — such as higher P2P trading tiers and higher transaction limits — require identity verification (KYC). We ask for it only when you use one of those features. Your wallet, Bitcoin, and everyday payments work without it.</p>
          </section>

          <section className="mb-8">
            <h2 className="text-xl font-semibold mb-4">4. What is live, and what is not</h2>
            <p className="text-muted-foreground mb-4">Live today: the Bitcoin wallet (custodial and self-custody, on-chain and Lightning), the peer-to-peer Bitcoin marketplace, Bitcoin payment links and POS, wallet-to-wallet transfers, PayPal deposits in US dollars, merchant mobile-money collections in Zambia through the merchant's own mobile-money gateway account, and a non-custodial external USDT wallet where you hold your own keys.</p>
            <p className="text-muted-foreground mb-4">Not live yet, whatever older marketing may have said: virtual cards, card processing, USSD payments, direct MTN/Airtel/Zamtel mobile-money deposits and withdrawals, bank withdrawals, PayPal withdrawals, bill payments, Buy Now Pay Later, and agent cash-in/cash-out. Where the app shows these, it labels them as not live and takes no money for them. If a payment cannot settle, we refuse it before taking your money rather than completing it on paper.</p>
            <p className="text-muted-foreground">All transactions are subject to our fraud prevention systems. Transactions may be delayed or declined if unusual or suspicious activity is detected. We reserve the right to hold funds pending compliance verification. Settlement times depend on the rail: Bitcoin on-chain payments settle after network confirmations, Lightning payments are usually fast but are not guaranteed instant, and PayPal deposits are credited once PayPal confirms the payment.</p>
          </section>

          <section className="mb-8">
            <h2 className="text-xl font-semibold mb-4">5. Fees and Charges</h2>
            <p className="text-muted-foreground mb-4">BMaGlass Pay has no subscriptions. We charge percentage fees on transactions, disclosed before you confirm each transaction. Current fee schedules are available on our Pricing page.</p>
            <p className="text-muted-foreground">We may change fees with 30 days' prior notice. Continued use after changes constitutes acceptance.</p>
          </section>

          <section className="mb-8">
            <h2 className="text-xl font-semibold mb-4">6. Cryptocurrency and stablecoin risk</h2>
            <p className="text-muted-foreground mb-4">Bitcoin and other crypto assets are volatile: their value can fall sharply, including to zero, and past performance does not predict future results. Crypto transactions are generally irreversible — sending to a wrong address usually means the funds are lost. Network fees and confirmation times vary and are outside our control.</p>
            <p className="text-muted-foreground mb-4">USDT is issued by Tether, not by BMaGlass Pay. Tether can freeze USDT at an address, and USDT can lose its US-dollar peg. BMaGlass Pay cannot unfreeze issuer-frozen funds or guarantee redemption. In the external USDT wallet you hold your own keys: if you lose them, nobody — including us — can recover the funds. The same applies to the self-custody Bitcoin wallet seed phrase.</p>
            <p className="text-muted-foreground">In the custodial Bitcoin wallet, BMaGlass Pay holds the keys. Custodial balances depend on the platform's solvency and security; they are not insured deposits.</p>
          </section>

          <section className="mb-8">
            <h2 className="text-xl font-semibold mb-4">7. Peer-to-peer trading risk</h2>
            <p className="text-muted-foreground">P2P trades are with other users, not with BMaGlass Pay. Escrow holds the Bitcoin during a trade, but payment outside the platform (for example a bank or mobile-money transfer) can be reversed, faked or never arrive. Never release escrow before you have verified payment in your own account, never trade off-platform with someone you met here, and use the dispute process if something goes wrong. Prices are set by traders and can differ from market prices.</p>
          </section>

          <section className="mb-8">
            <h2 className="text-xl font-semibold mb-4">8. Virtual Cards</h2>
            <p className="text-muted-foreground">Virtual cards are coming soon and are not issued today. No card balance exists until a card issuer is connected and cards launch; card balances, when they exist, will not be insured deposits.</p>
          </section>

          <section className="mb-8">
            <h2 className="text-xl font-semibold mb-4">9. User Obligations</h2>
            <p className="text-muted-foreground mb-4">You agree not to:</p>
            <ul className="list-disc pl-5 mb-4 text-muted-foreground space-y-1">
              <li>Use our services for illegal or unauthorised purposes</li>
              <li>Engage in money laundering, fraud, or financing of illegal activities</li>
              <li>Attempt to circumvent security measures or rate limits</li>
              <li>Share account credentials or allow unauthorised access</li>
              <li>Use automated systems to access our services without permission</li>
              <li>Transmit malware or harmful code</li>
            </ul>
          </section>

          <section className="mb-8">
            <h2 className="text-xl font-semibold mb-4">10. Disputes and Refunds</h2>
            <p className="text-muted-foreground">Transaction disputes must be filed within 30 days. We review disputes within 3-5 business days. Refunds, if approved, are credited to your original payment method where that rail supports refunds; otherwise they are credited to your BMaGlass wallet. Dispute decisions may be appealed once within 14 days.</p>
          </section>

          <section className="mb-8">
            <h2 className="text-xl font-semibold mb-4">11. Limitation of Liability</h2>
            <p className="text-muted-foreground">BMaGlass Pay shall not be liable for indirect, incidental, special, consequential, or punitive damages, including loss of profits, data, or goodwill, resulting from your use of or inability to use the service. Our total liability shall not exceed the fees paid by you in the 12 months preceding the claim. Nothing in these Terms limits liability that cannot be limited under Zambian law.</p>
          </section>

          <section className="mb-8">
            <h2 className="text-xl font-semibold mb-4">12. Governing Law</h2>
            <p className="text-muted-foreground">These Terms are governed by the laws of the Republic of Zambia. Any disputes shall be resolved in the courts of Zambia.</p>
          </section>

          <section className="mb-8">
            <h2 className="text-xl font-semibold mb-4">13. Account Termination</h2>
            <p className="text-muted-foreground">We may suspend or terminate your account for violation of these Terms, suspected fraud, or regulatory requirements. You may close your account at any time by contacting support. Outstanding balances will be settled within 30 days of closure, subject to compliance checks and to the settlement rails available for that balance.</p>
          </section>

          <section>
            <h2 className="text-xl font-semibold mb-4">14. Contact Us</h2>
            <p className="text-muted-foreground">For questions about these Terms, contact us through the <Link to="/contact" className="text-primary hover:underline">contact form</Link> or write to: BMaGlass Pay, Cairo Road, Lusaka, Zambia.</p>
          </section>
        </div>
      </main>
      <Footer />
    </div>
  );
};

export default TermsOfService;
