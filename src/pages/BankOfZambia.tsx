import React from "react";
import { Link } from "react-router";
import Header from "@/components/Header";
import Footer from "@/components/Footer";
import { Card, CardContent } from "@/components/ui/card";
import {
  Landmark,
  Bitcoin,
  Coins,
  ShieldCheck,
  KeyRound,
  Scale,
  AlertTriangle,
  Route,
  Handshake,
  Building2,
  Globe2,
  GraduationCap,
} from "lucide-react";

// Public proposal page (CEO directive 2027-01-02).
//
// Truth guardrails — this page is a PROPOSAL addressed to the Bank of
// Zambia, Zambia's central bank. It must never read as a partnership,
// endorsement, licence or approval, and the proposed ZMW digital coin
// must never read as existing, issued or legal tender. BMaGlass Pay is
// pre-revenue with real users testing, holds no BoZ licence, stablecoin
// features are disabled (flags off), and nothing here is financial
// advice. tests/seo/bozProposal.test.ts pins these guardrails.

const honestStatus = [
  "BMaGlass Pay holds no Bank of Zambia licence or authorisation today, and this page claims none.",
  "We have shared a service-by-service breakdown with the Bank of Zambia and are awaiting its guidance; we are not in an authorisation approval process.",
  "BMaGlass Pay is pre-revenue. Real users are testing the platform; it is not yet moving money at scale, and we say so plainly.",
  "Custodial USD/USDT stablecoin features are built but disabled — the flags stay off until custody arrangements, operational float and regulatory clearance are real.",
  "BMaGlass Pay is a solo-founder company: Mabvuto Banda builds and operates the platform from Lusaka, Zambia.",
];

const todayCards = [
  {
    icon: Bitcoin,
    title: "Bitcoin wallet — the main product",
    body: "A custodial Bitcoin wallet and a self-custody wallet where the user holds their own seed phrase, with sending and receiving on-chain and over the Lightning Network. Send and Receive/Deposit are always visible; if a settlement pool cannot cover a send, the platform refuses plainly rather than pretending it settled.",
  },
  {
    icon: Handshake,
    title: "P2P, payment links and Bitcoin POS",
    body: "A peer-to-peer Bitcoin marketplace, Bitcoin payment links for getting paid, and Bitcoin POS for in-person merchants — supporting infrastructure around the wallet, labelled Zambia only or Global so users can see exactly where each service works.",
  },
  {
    icon: Globe2,
    title: "Developer connectors",
    body: "Ready-made connectors and an API so merchants and developers can accept Bitcoin and wallet payments from their existing store or system. Part of the estate is genuinely open source (the bmaglasspay-connectors packages); the core platform is closed-source.",
  },
  {
    icon: ShieldCheck,
    title: "KYC just-in-time, human review",
    body: "Identity checks are asked only when a feature requires them — live-camera face capture with human review — rather than upfront. Features that depend on approvals, partners or float stay honestly disabled rather than simulated.",
  },
];

const bitcoinRoutes = [
  {
    icon: Scale,
    title: "1. Mandate and law first",
    body: "Any holding of Bitcoin by or for Zambia would begin with the Bank's own policy decision and the applicable law — reserve-management rules, accounting treatment, risk limits and disclosure. BMaGlass Pay proposes technology and education in support of that decision; the decision itself belongs to the Bank of Zambia and the Government of Zambia.",
  },
  {
    icon: Route,
    title: "2. Acquisition through regulated routes only",
    body: "If the Bank chose to acquire Bitcoin, the routes we propose are regulated ones: licensed exchanges and over-the-counter desks with full AML/KYC, best-execution records, and settlement into custody the Bank controls — never anonymous or offshore grey-market channels.",
  },
  {
    icon: KeyRound,
    title: "3. Custody the Bank controls",
    body: "Cold storage with multi-signature control, segregated wallets, documented key ceremonies, independent audit and regular attestation of holdings. BMaGlass Pay does not propose to custody central-bank reserves; that role belongs with the Bank itself or a qualified custodian the Bank appoints under law.",
  },
  {
    icon: AlertTriangle,
    title: "4. A small, capped pilot — with volatility stated plainly",
    body: "Bitcoin's price is volatile and can fall sharply; it is not a deposit, is not insured, and carries custody and market risk. Any pilot we propose would be small, capped, separately reported, and reversible — a learning allocation under the Bank's risk framework, not a bet of the nation's reserves.",
  },
];

const connections = [
  {
    icon: Globe2,
    title: "Lightning corridors and remittances",
    body: "Bitcoin over the Lightning Network can settle small cross-border payments in seconds. We propose exploring, under the Bank's guidance, whether regulated Lightning corridors could lower the cost of remittances into Zambia — with licensed partners handling the kwacha leg.",
  },
  {
    icon: Building2,
    title: "Merchant acceptance in Zambia",
    body: "Bitcoin POS and payment links already exist in BMaGlass Pay for merchants who choose them. Under clear rules, Zambian merchants could accept Bitcoin from visitors and export customers while settling in kwacha through licensed channels.",
  },
  {
    icon: GraduationCap,
    title: "Education before speculation",
    body: "Mabvuto Banda teaches economics and Bitcoin at Bitcoin Zambia — money, inflation, scarcity and incentives before wallets and keys. We propose joint public education so Zambians can tell real Bitcoin from scam coins, whoever provides the wallet.",
  },
];

const coinPrinciples = [
  {
    title: "Issued and backed under Bank of Zambia authority — or not at all",
    body: "The coin we propose would exist only if the Bank of Zambia decides to issue or authorise it under Zambian law. BMaGlass Pay would provide technology; it would not issue Zambian currency, and nothing on this page makes the proposed coin legal tender.",
  },
  {
    title: "One coin, one kwacha, redeemable at par",
    body: "Every unit in circulation would be backed one-for-one by kwacha reserves held at the Bank of Zambia or in segregated accounts at licensed banks, with published reserve reporting and independent audit. Redemption back into kwacha, bank or mobile-money balances would be a right of the holder, not a favour.",
  },
  {
    title: "Distributed through banks and mobile-money agents",
    body: "Zambians would obtain and redeem the coin through institutions they already trust — commercial banks and mobile-money agents — with tiered KYC: small balances with light checks, larger balances with full identification, under the Bank's AML rules.",
  },
  {
    title: "Works on the phones Zambians actually have",
    body: "A wallet that fits every phone size, with the same Send and Receive clarity as BMaGlass Pay today, plus merchant POS and payment links. Offline and low-connectivity use would be designed in from the start, because connectivity cannot be assumed.",
  },
  {
    title: "Privacy with accountability",
    body: "Small everyday payments should not build a surveillance record of a citizen's life; large or suspicious flows must be visible to compliance. We propose the Bank set those tiers in law and policy, with the technology enforcing them transparently.",
  },
  {
    title: "Interoperable, not a walled garden",
    body: "Open APIs and connectors — the pattern BMaGlass Pay already ships — so banks, fintechs and merchants can build on the coin. A digital kwacha that only one company can touch would fail Zambia; the rails should belong to the country.",
  },
];

const roadmap = [
  {
    phase: "Phase 0 — Guidance",
    body: "The Bank of Zambia advises on the correct route: sandbox, virtual-asset service provider or payment-system authorisation, and what evidence it needs from us. Nothing launches in this phase.",
  },
  {
    phase: "Phase 1 — Supervised pilot design",
    body: "Together with the Bank and licensed partners, design a small pilot: custody arrangements, reserve reporting, consumer-protection rules, limits, and an exit plan that returns every kwacha if the pilot ends.",
  },
  {
    phase: "Phase 2 — Independent assurance",
    body: "External security review, code and custody audit, and public reporting of results before any member of the public touches the pilot.",
  },
  {
    phase: "Phase 3 — Limited live pilot",
    body: "A capped number of users and value, in the open, with the Bank able to pause or end it. Scale is the Bank's decision, taken on pilot evidence — never assumed by us.",
  },
];

const risks = [
  {
    risk: "Bitcoin price volatility",
    safeguard: "Any public-sector holding is small, capped, separately reported and reversible; no citizen is required to hold Bitcoin, and the proposed digital kwacha is backed by kwacha, not by Bitcoin.",
  },
  {
    risk: "Custody and key loss",
    safeguard: "Multi-signature cold storage, documented key ceremonies, segregated wallets and independent audit for any institutional holding; self-custody users are taught that their seed phrase is their responsibility.",
  },
  {
    risk: "Illicit finance",
    safeguard: "Regulated acquisition routes only, tiered KYC, transaction monitoring and reporting under the Bank's AML framework — designed with the Bank, not around it.",
  },
  {
    risk: "Consumer confusion and scams",
    safeguard: "Plain labelling of what is live, what is disabled and what is only proposed — starting with this page. The proposed coin does not exist today and there is nothing to buy.",
  },
  {
    risk: "Monetary-policy and stability effects",
    safeguard: "The Bank sets issuance, limits and reserve rules; the technology enforces them. A digital kwacha must strengthen, never bypass, the Bank's control of the currency.",
  },
];

const BankOfZambia = () => {
  return (
    <div className="min-h-screen flex flex-col bg-background">
      <Header />
      <main className="flex-1 w-full">
        {/* Hero — navy shell, gold accent, identical in light and dark mode */}
        <section className="bg-[#003087] text-white">
          <div className="max-w-5xl mx-auto px-4 py-14 sm:py-20">
            <p className="inline-flex items-center gap-2 rounded-full border border-[#FFC439]/60 px-3 py-1 text-xs font-semibold uppercase tracking-wide text-[#FFC439]">
              <Landmark className="h-3.5 w-3.5" aria-hidden />
              A proposal — not a partnership
            </p>
            <h1 className="mt-5 text-3xl sm:text-5xl font-bold leading-tight">
              For the Bank of Zambia: Bitcoin infrastructure for Zambia, and a
              digital kwacha under the Bank&apos;s authority
            </h1>
            <p className="mt-5 text-base sm:text-lg text-white/85 max-w-3xl leading-relaxed">
              BMaGlass Pay is a Bitcoin wallet and payments platform built in
              Lusaka. This page proposes three things to the Bank of Zambia,
              Zambia&apos;s central bank: how Zambia could access and hold
              Bitcoin assets through regulated routes, how BMaGlass Pay&apos;s
              wallet infrastructure could serve that goal, and a ZMW digital
              coin issued and backed under the Bank of Zambia&apos;s authority
              with BMaGlass Pay providing the technology.
            </p>
            <p className="mt-4 text-sm sm:text-base font-medium text-[#FFC439] max-w-3xl leading-relaxed">
              Nothing here is agreed, endorsed or licensed. The proposed coin
              does not exist, is not legal tender, and there is nothing to
              buy. Everything on this page is a proposal, subject to the Bank
              of Zambia&apos;s approval and to Zambian law.
            </p>
          </div>
        </section>

        <div className="max-w-5xl mx-auto px-4 py-12 sm:py-16 w-full">
          {/* Honest status */}
          <section className="mb-14">
            <h2 className="text-2xl sm:text-3xl font-semibold mb-4">
              Where we honestly stand
            </h2>
            <Card className="border-[#FFC439]/70">
              <CardContent className="p-6">
                <ul className="list-disc pl-6 space-y-2 text-muted-foreground leading-relaxed">
                  {honestStatus.map((line) => (
                    <li key={line}>{line}</li>
                  ))}
                </ul>
              </CardContent>
            </Card>
          </section>

          {/* What exists today */}
          <section className="mb-14">
            <h2 className="text-2xl sm:text-3xl font-semibold mb-4">
              What BMaGlass Pay is today
            </h2>
            <p className="text-muted-foreground leading-relaxed mb-6">
              The Bitcoin wallet is the main product; everything else is
              supporting infrastructure. Zambia is our home base and first
              fiat rail — the platform itself is built for everyone in the
              world.
            </p>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              {todayCards.map((card) => (
                <Card key={card.title}>
                  <CardContent className="p-6">
                    <card.icon className="h-6 w-6 text-primary mb-3" aria-hidden />
                    <h3 className="font-semibold mb-1">{card.title}</h3>
                    <p className="text-sm text-muted-foreground leading-relaxed">
                      {card.body}
                    </p>
                  </CardContent>
                </Card>
              ))}
            </div>
          </section>

          {/* Bitcoin assets through regulated routes */}
          <section className="mb-14">
            <h2 className="text-2xl sm:text-3xl font-semibold mb-4">
              How Zambia could access and hold Bitcoin assets — through
              regulated routes
            </h2>
            <p className="text-muted-foreground leading-relaxed mb-6">
              Countries and institutions around the world are deciding what
              role, if any, Bitcoin should play in their reserves and payment
              systems. We propose that Zambia make that decision deliberately,
              in the open, and on regulated rails — and that Zambian-built
              technology be ready to serve whichever decision the Bank takes.
            </p>
            <div className="space-y-4">
              {bitcoinRoutes.map((step) => (
                <Card key={step.title}>
                  <CardContent className="p-6 flex gap-4">
                    <div className="p-2 rounded-lg bg-primary/10 h-fit shrink-0">
                      <step.icon className="h-6 w-6 text-primary" aria-hidden />
                    </div>
                    <div>
                      <h3 className="font-semibold mb-1">{step.title}</h3>
                      <p className="text-sm text-muted-foreground leading-relaxed">
                        {step.body}
                      </p>
                    </div>
                  </CardContent>
                </Card>
              ))}
            </div>
          </section>

          {/* Connections */}
          <section className="mb-14">
            <h2 className="text-2xl sm:text-3xl font-semibold mb-4">
              Connections this could open for Zambia
            </h2>
            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
              {connections.map((card) => (
                <Card key={card.title}>
                  <CardContent className="p-6">
                    <card.icon className="h-6 w-6 text-primary mb-3" aria-hidden />
                    <h3 className="font-semibold mb-1">{card.title}</h3>
                    <p className="text-sm text-muted-foreground leading-relaxed">
                      {card.body}
                    </p>
                  </CardContent>
                </Card>
              ))}
            </div>
          </section>

          {/* The ZMW digital coin proposal */}
          <section className="mb-14">
            <div className="rounded-2xl bg-[#003087] text-white p-6 sm:p-10 mb-6">
              <p className="inline-flex items-center gap-2 text-xs font-semibold uppercase tracking-wide text-[#FFC439]">
                <Coins className="h-4 w-4" aria-hidden />
                The proposal
              </p>
              <h2 className="mt-3 text-2xl sm:text-3xl font-bold leading-tight">
                A digital kwacha: a ZMW coin issued and backed under Bank of Zambia authority, on BMaGlass Pay technology
              </h2>
              <p className="mt-4 text-white/85 leading-relaxed max-w-3xl">
                We propose making a coin for the kwacha — a digital form of
                ZMW that Zambians could hold in a wallet, spend with
                merchants, send to family, and redeem back into kwacha at
                par. Whether it takes the form of a central bank digital
                currency or a regulated, fully backed digital coin is the
                Bank&apos;s choice to make under law. Our proposal is the
                technology and the operating discipline underneath it.
              </p>
              <p className="mt-4 font-medium text-[#FFC439] leading-relaxed">
                This coin does not exist today. It is not issued, not backed
                by anyone, and not legal tender. It would exist only if the
                Bank of Zambia decides to create it.
              </p>
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              {coinPrinciples.map((principle) => (
                <Card key={principle.title}>
                  <CardContent className="p-6">
                    <h3 className="font-semibold mb-1">{principle.title}</h3>
                    <p className="text-sm text-muted-foreground leading-relaxed">
                      {principle.body}
                    </p>
                  </CardContent>
                </Card>
              ))}
            </div>
          </section>

          {/* Roadmap */}
          <section className="mb-14">
            <h2 className="text-2xl sm:text-3xl font-semibold mb-4">
              A gated roadmap — the Bank holds every gate
            </h2>
            <div className="space-y-4">
              {roadmap.map((step) => (
                <div
                  key={step.phase}
                  className="flex gap-4 rounded-xl border bg-card p-6"
                >
                  <div className="w-1.5 rounded-full bg-[#FFC439] shrink-0" aria-hidden />
                  <div>
                    <h3 className="font-semibold mb-1">{step.phase}</h3>
                    <p className="text-sm text-muted-foreground leading-relaxed">
                      {step.body}
                    </p>
                  </div>
                </div>
              ))}
            </div>
          </section>

          {/* Risks */}
          <section className="mb-14">
            <h2 className="text-2xl sm:text-3xl font-semibold mb-4">
              Risks, stated plainly — and the safeguards we propose
            </h2>
            <div className="space-y-4">
              {risks.map((row) => (
                <Card key={row.risk}>
                  <CardContent className="p-6">
                    <h3 className="font-semibold mb-1">{row.risk}</h3>
                    <p className="text-sm text-muted-foreground leading-relaxed">
                      {row.safeguard}
                    </p>
                  </CardContent>
                </Card>
              ))}
            </div>
          </section>

          {/* The ask */}
          <section className="mb-4">
            <div className="rounded-2xl bg-[#003087] text-white p-6 sm:p-10">
              <h2 className="text-2xl sm:text-3xl font-bold leading-tight">
                What we are asking the Bank of Zambia for
              </h2>
              <ul className="mt-4 list-disc pl-6 space-y-2 text-white/85 leading-relaxed">
                <li>
                  Guidance on the correct authorisation route for BMaGlass
                  Pay&apos;s services, and on what evidence the Bank needs
                  from us.
                </li>
                <li>
                  A supervised path — sandbox or pilot — to test Bitcoin
                  wallet infrastructure and a digital-kwacha design under the
                  Bank&apos;s rules, with licensed partners.
                </li>
                <li>
                  The Bank&apos;s view on whether, and how, Zambia should
                  access Bitcoin assets through regulated routes — so
                  Zambian technology is ready either way.
                </li>
              </ul>
              <p className="mt-5 text-white/85 leading-relaxed">
                Zambia built this platform. We would be proud for Zambia to
                lead with it — under the Bank of Zambia&apos;s authority, in
                the open, and only ever with its approval.
              </p>
              <div className="mt-6 flex flex-wrap gap-3">
                <Link
                  to="/contact"
                  className="inline-flex items-center rounded-full bg-[#FFC439] px-5 py-2.5 text-sm font-semibold text-[#001435] hover:brightness-105"
                >
                  Contact BMaGlass Pay
                </Link>
                <Link
                  to="/about"
                  className="inline-flex items-center rounded-full border border-white/40 px-5 py-2.5 text-sm font-semibold text-white hover:bg-white/10"
                >
                  About BMaGlass Pay
                </Link>
                <Link
                  to="/transparency"
                  className="inline-flex items-center rounded-full border border-white/40 px-5 py-2.5 text-sm font-semibold text-white hover:bg-white/10"
                >
                  Backing &amp; transparency
                </Link>
              </div>
              <p className="mt-6 text-xs text-white/60 leading-relaxed">
                BMaGlass Pay is pre-revenue, holds no Bank of Zambia licence
                or authorisation, and is not in an authorisation approval
                process. This page is a proposal only: it is not a
                partnership, endorsement or approval by the Bank of Zambia,
                the proposed ZMW digital coin does not exist and is not
                legal tender, and this page is not financial advice.
              </p>
            </div>
          </section>
        </div>
      </main>
      <Footer />
    </div>
  );
};

export default BankOfZambia;
