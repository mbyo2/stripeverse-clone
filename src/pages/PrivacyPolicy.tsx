import React from "react";
import { Link } from "react-router";
import Header from "@/components/Header";
import Footer from "@/components/Footer";

// World-release claims fix (2026-12-20): the previous policy claimed
// card-data collection/tokenisation, field-level encryption for
// virtual cards, biometric verification, regular penetration
// testing, disclosure to MTN/Airtel/Zamtel and compliance with Bank
// of Zambia regulations — none of which matched the live product
// (card payments and virtual cards are not live, direct mobile-money
// connections are not live, and no BoZ licence/authorisation held, guidance awaited). This
// rewrite describes only what the platform actually collects and
// does today, mirroring the Terms of Service (2026-12-15).
const PrivacyPolicy = () => {
  return (
    <div className="min-h-screen flex flex-col bg-background">
      <Header />
      <main className="flex-1 pt-6 pb-16 px-4 max-w-4xl mx-auto w-full">
        <h1 className="text-3xl font-bold mb-6">Privacy Policy</h1>

        <div className="prose max-w-none text-foreground">
          <p className="text-muted-foreground mb-8">Last updated: December 20, 2026</p>

          <section className="mb-8">
            <h2 className="text-xl font-semibold mb-4">1. Introduction</h2>
            <p className="text-muted-foreground">BMaGlass Pay ("we", "our", or "us") is a Bitcoin wallet and payments platform. This Privacy Policy explains what information we collect, why, and who we share it with. Our regulatory status is stated on the <Link to="/compliance" className="text-primary hover:underline">Compliance page</Link>: we hold no Bank of Zambia licence or authorisation and no other financial-services licence today; we have shared a service breakdown with the Bank and await its guidance.</p>
          </section>

          <section className="mb-8">
            <h2 className="text-xl font-semibold mb-4">2. Information We Collect</h2>
            <p className="text-muted-foreground mb-4">We collect only what the live service needs:</p>
            <ul className="list-disc pl-5 mb-4 text-muted-foreground space-y-1">
              <li>Account information: your email address and password (stored hashed by our authentication provider). Sign-up asks for nothing else.</li>
              <li>Identity verification information, only if you use a feature that requires it (such as higher P2P trading tiers or higher limits): government ID images, a selfie captured live with your camera, and proof of address. We ask at the time and explain why.</li>
              <li>Transaction data: amounts, currencies, counterparties within BMaGlass Pay, Bitcoin addresses and transaction references, payment-link and P2P trade records.</li>
              <li>PayPal deposit records: the order reference and amount PayPal confirms to us. We never see or store your PayPal password.</li>
              <li>Merchant mobile-money connection details, if you are a merchant who connects your own mobile-money gateway account: the credentials you give us are stored encrypted and used only to process your collections.</li>
              <li>Technical data: IP address, browser type and device information, and usage data such as login patterns, used for security and fraud prevention.</li>
              <li>Support messages you send us.</li>
            </ul>
            <p className="text-muted-foreground">We do not collect or store payment card numbers: card payments are not live, and virtual cards are not issued today. In the self-custody Bitcoin wallet your seed phrase stays with you — we never receive it and cannot recover it.</p>
          </section>

          <section className="mb-8">
            <h2 className="text-xl font-semibold mb-4">3. How We Use Your Information</h2>
            <ul className="list-disc pl-5 mb-4 text-muted-foreground space-y-1">
              <li>Operating your wallet and processing the transactions you ask for</li>
              <li>Identity verification where a feature requires it, and anti-money-laundering checks</li>
              <li>Detecting and preventing fraud and abuse</li>
              <li>Meeting legal and regulatory obligations that apply to us, including engagement with the Bank of Zambia, whose guidance we await</li>
              <li>Answering support requests</li>
              <li>Improving the service</li>
            </ul>
            <p className="text-muted-foreground">We do not sell your personal data, and we do not use it for third-party advertising.</p>
          </section>

          <section className="mb-8">
            <h2 className="text-xl font-semibold mb-4">4. Data Protection and Security</h2>
            <p className="text-muted-foreground mb-4">What we actually do today:</p>
            <ul className="list-disc pl-5 mb-4 text-muted-foreground space-y-1">
              <li>All traffic to BMaGlass Pay is encrypted in transit (HTTPS/TLS).</li>
              <li>Data is stored with our database provider under access controls; row-level security restricts each account to its own records.</li>
              <li>Merchant gateway credentials you connect are encrypted at rest.</li>
              <li>Accounts support two-factor authentication with an authenticator app.</li>
              <li>Access to administrative functions is role-restricted and audited.</li>
            </ul>
            <p className="text-muted-foreground">No system is perfectly secure, and custodial balances are not insured deposits. The <Link to="/transparency" className="text-primary hover:underline">Transparency page</Link> states the custody risks plainly.</p>
          </section>

          <section className="mb-8">
            <h2 className="text-xl font-semibold mb-4">5. Disclosure of Information</h2>
            <p className="text-muted-foreground mb-4">We share personal information only where the service requires it:</p>
            <ul className="list-disc pl-5 mb-4 text-muted-foreground space-y-1">
              <li>With PayPal, to process PayPal deposits and payments you initiate (PayPal's own privacy policy applies to its side).</li>
              <li>With the mobile-money gateway a merchant has connected, to process that merchant's collections. Direct connections to MTN, Airtel and Zamtel are not live, so we do not disclose your data to them.</li>
              <li>With our infrastructure providers (hosting, database, email delivery) as processors acting on our instructions.</li>
              <li>With a counterparty to your transaction, only the details that transaction requires (for example, a P2P seller sees the payment details needed to be paid).</li>
              <li>With regulatory or law-enforcement authorities where the law requires it.</li>
            </ul>
            <p className="text-muted-foreground">Bitcoin transactions are recorded on a public blockchain by design; addresses and amounts there are visible to anyone.</p>
          </section>

          <section className="mb-8">
            <h2 className="text-xl font-semibold mb-4">6. Data Retention</h2>
            <p className="text-muted-foreground">We keep account and transaction records while your account is active and afterwards for the period Zambian financial regulations require for transaction records. Identity-verification documents are kept while the verified status they support is relied on. You may request deletion of data we are not required to retain.</p>
          </section>

          <section className="mb-8">
            <h2 className="text-xl font-semibold mb-4">7. Your Rights</h2>
            <ul className="list-disc pl-5 mb-4 text-muted-foreground space-y-1">
              <li>Access the personal information we hold about you</li>
              <li>Correct inaccurate information</li>
              <li>Request deletion, subject to the retention duties above</li>
              <li>Restrict or object to processing</li>
              <li>Data portability</li>
            </ul>
            <p className="text-muted-foreground">To exercise these rights, send us a message through the <Link to="/contact" className="text-primary hover:underline">contact form</Link>. BMaGlass Pay is run by its founder, so requests are handled personally; we do not promise a fixed response time we cannot keep.</p>
          </section>

          <section className="mb-8">
            <h2 className="text-xl font-semibold mb-4">8. Children's Privacy</h2>
            <p className="text-muted-foreground">Our services are not intended for individuals under 18. We do not knowingly collect personal information from children.</p>
          </section>

          <section>
            <h2 className="text-xl font-semibold mb-4">9. Contact Us</h2>
            <p className="text-muted-foreground">For privacy questions, contact us through the <Link to="/contact" className="text-primary hover:underline">contact form</Link> or write to: BMaGlass Pay, Cairo Road, Lusaka, Zambia.</p>
          </section>
        </div>
      </main>
      <Footer />
    </div>
  );
};

export default PrivacyPolicy;
