
import React from "react";
import { Link } from "react-router";
import Header from "@/components/Header";
import Footer from "@/components/Footer";
import { Card, CardContent } from "@/components/ui/card";
import { Shield, Users, Lightbulb, Eye, MapPin, Award, Building2 } from "lucide-react";

const About = () => {
  const values = [
    { icon: Shield, title: "Security", description: "Encryption and tokenisation protect every transaction and customer data point." },
    { icon: Users, title: "Accessibility", description: "Solutions designed for everyone with a smartphone or computer, in Zambia and worldwide." },
    { icon: Lightbulb, title: "Innovation", description: "Building on Bitcoin, Lightning, and an API-first architecture. Features that are not live yet are labelled as coming soon, never presented as available." },
    { icon: Eye, title: "Transparency", description: "Clear, honest communication about our policies and how we handle your data." },
  ];

  const stats = [
    { value: "Lusaka", label: "Founded in Zambia" },
    { value: "ZMW · USD · EUR · GBP", label: "Currencies Supported" },
    { value: "Bitcoin + Lightning", label: "Built In" },
    { value: "Email", label: "Support" },
  ];

  return (
    <div className="min-h-screen flex flex-col bg-background">
      <Header />
      <main className="flex-1 pt-6 pb-16 px-4 max-w-5xl mx-auto w-full">
        <div className="text-center mb-12">
          <h1 className="text-4xl font-bold mb-4">About BMaGlass Pay</h1>
          <p className="text-xl text-muted-foreground max-w-2xl mx-auto">
            A Bitcoin wallet and payments platform — making digital payments secure and accessible for everyone, everywhere.
          </p>
        </div>

        {/* Stats */}
        <div className="grid grid-cols-2 md:grid-cols-4 gap-4 mb-12">
          {stats.map((stat) => (
            <Card key={stat.label}>
              <CardContent className="p-6 text-center">
                <div className="text-3xl font-bold text-primary mb-1">{stat.value}</div>
                <div className="text-sm text-muted-foreground">{stat.label}</div>
              </CardContent>
            </Card>
          ))}
        </div>

        {/* Mission */}
        <section className="mb-12">
          <h2 className="text-2xl font-semibold mb-4">Our Mission</h2>
          <p className="text-muted-foreground leading-relaxed">
            At BMaGlass Pay, we believe financial inclusion is a right, not a privilege. Our mission is to provide secure, reliable, and accessible payment solutions for individuals and businesses across the world — bridging the gap between traditional banking, mobile money, and emerging payment technologies.
          </p>
        </section>

        {/* Story */}
        <section className="mb-12">
          <h2 className="text-2xl font-semibold mb-4">Our Story</h2>
          <p className="text-muted-foreground leading-relaxed mb-4">
            Founded by Mabvuto Banda in Lusaka, BMaGlass Pay emerged from a recognition of the challenges facing the payment ecosystem in Africa. BMaGlass Pay is founder-led: Mabvuto Banda builds and operates the platform, with the goal of a payments platform that works for everyone — from urban merchants to first-time Bitcoin users.
          </p>
          <p className="text-muted-foreground leading-relaxed">
            Today, we're building BMaGlass Pay into a payment platform for everyone in the world — built in Zambia, serving businesses and individuals everywhere, with a commitment to innovation, security, and customer satisfaction.
          </p>
        </section>

        {/* Values */}
        <section className="mb-12">
          <h2 className="text-2xl font-semibold mb-6">Our Values</h2>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {values.map((value) => (
              <Card key={value.title}>
                <CardContent className="p-6 flex gap-4">
                  <div className="p-2 rounded-lg bg-primary/10 h-fit">
                    <value.icon className="h-6 w-6 text-primary" />
                  </div>
                  <div>
                    <h3 className="font-semibold mb-1">{value.title}</h3>
                    <p className="text-sm text-muted-foreground">{value.description}</p>
                  </div>
                </CardContent>
              </Card>
            ))}
          </div>
        </section>

        {/* Compliance */}
        <section className="mb-12">
          <h2 className="text-2xl font-semibold mb-4">Regulatory Compliance</h2>
          <p className="text-muted-foreground mb-6">
            BMaGlass Pay holds no Bank of Zambia licence or authorisation today. We have shared a service-by-service breakdown with the Bank of Zambia and are awaiting its guidance; we are not in an authorisation approval process. We build our operations with Zambian financial regulations in mind.
          </p>
          <div className="flex flex-wrap gap-3">
            {[
              { icon: Shield, label: "Encrypted & Tokenised" },
              { icon: Award, label: "AML/KYC procedures in place" },
            ].map((badge) => (
              <div key={badge.label} className="flex items-center gap-2 px-4 py-2 rounded-lg border bg-card">
                <badge.icon className="h-4 w-4 text-primary" />
                <span className="text-sm font-medium">{badge.label}</span>
              </div>
            ))}
          </div>
        </section>

        {/* Team */}
        <section className="mb-12">
          <h2 className="text-2xl font-semibold mb-4">Who runs BMaGlass Pay</h2>
          <p className="text-muted-foreground mb-4">
            BMaGlass Pay is a solo-founder company: Mabvuto Banda is the founder and the team. We say so plainly rather than presenting a larger organisation than exists.
          </p>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4 mb-4">
            <Card>
              <CardContent className="p-6">
                <Award className="h-6 w-6 text-primary mb-3" />
                <h3 className="font-semibold mb-1">Breez Time2Build Challenge 2025 winner</h3>
                <p className="text-sm text-muted-foreground">
                  Mabvuto Banda, a graduate of Zambia's inaugural Lusaka Lightning Developer Bootcamp, was among the winners of the global Breez Time2Build Challenge 2025 for an OBS Studio plugin enabling self-custodial Lightning donations from livestream viewers.{' '}
                  <a
                    href="https://bitcoinnews.africa/from-lightning-bootcamp-graduate-to-bitcoin-builder-mabvuto-bandas-path-with-bmaglass-pay-in-zambia/"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-primary hover:underline"
                  >
                    Read the Africa Bitcoin News profile
                  </a>.
                </p>
              </CardContent>
            </Card>
            <Card>
              <CardContent className="p-6">
                <Users className="h-6 w-6 text-primary mb-3" />
                <h3 className="font-semibold mb-1">Economics-first Bitcoin teaching</h3>
                <p className="text-sm text-muted-foreground">
                  Mabvuto teaches economics and Bitcoin at Bitcoin Zambia, on a simple principle: Bitcoin cannot be understood without basic economics first — money, inflation, scarcity and incentives before wallets and keys. Education is how users learn to tell real Bitcoin from scam coins.
                </p>
              </CardContent>
            </Card>
          </div>
          <p className="text-muted-foreground">
            Interested in joining? Reach out via our{' '}
            <Link to="/contact" className="text-primary hover:underline">contact page</Link>.
          </p>
        </section>

        {/* BoZ readiness — honest gates, no licence claim */}
        <section className="mb-12">
          <h2 className="text-2xl font-semibold mb-4">Bank of Zambia readiness — where we honestly stand</h2>
          <p className="text-muted-foreground leading-relaxed mb-4">
            BMaGlass Pay holds no Bank of Zambia licence or authorisation today, and we do not claim otherwise. We have shared a service-by-service breakdown with the Bank of Zambia and are awaiting its guidance; we are not in an authorisation approval process, and any future sandbox, virtual-asset service provider or payment-system authorisation route will depend on that guidance and the applicable law. Until the required approvals, partners and operational float are real, features that depend on them stay honestly disabled rather than simulated:
          </p>
          <ul className="list-disc pl-6 space-y-2 text-muted-foreground leading-relaxed">
            <li>Custodial USD/USDT balances are built but disabled until custody arrangements, pool float and regulatory clearance are in place — no deposit address is shown while disabled.</li>
            <li>Zambian bill payments stay gated off until a licensed aggregator contract, funded float and enablement are real; the service refuses honestly instead of debiting.</li>
            <li>Send and Receive/Deposit are always visible; if a settlement pool cannot cover a send, the platform refuses plainly rather than pretending it settled.</li>
            <li>Features are labelled Zambia only or Global so users can see exactly where each service works.</li>
            <li>KYC is just-in-time — asked only when a feature requires it — with live-camera face capture and human review.</li>
          </ul>
          <p className="text-muted-foreground leading-relaxed mt-4">
            We have also published{' '}
            <Link to="/bank-of-zambia" className="text-primary hover:underline">
              a proposal for the Bank of Zambia
            </Link>{' '}
            — regulated routes for Zambia to access Bitcoin assets, and a ZMW digital coin issued and backed under the Bank's authority with BMaGlass Pay providing the technology. It is a proposal only: no partnership, endorsement or licence, and the proposed coin does not exist.
          </p>
        </section>

        {/* Key facts — plain, quotable entity statements */}
        <section className="mb-12">
          <h2 className="text-2xl font-semibold mb-4">Key Facts About BMaGlass Pay</h2>
          <ul className="list-disc pl-6 space-y-2 text-muted-foreground leading-relaxed">
            <li>BMaGlass Pay is a Bitcoin wallet and payments platform for everyone in the world.</li>
            <li>The Bitcoin wallet is BMaGlass Pay's main product, offered as a custodial wallet and as a self-custody wallet where the user holds their own seed phrase.</li>
            <li>BMaGlass Pay supports sending and receiving Bitcoin on-chain and over the Lightning Network.</li>
            <li>Supporting features include a peer-to-peer Bitcoin marketplace, Bitcoin payment links, Bitcoin POS for in-person merchants, PayPal payments, and mobile money collections for merchants in Zambia.</li>
            <li>BMaGlass Pay was founded by Mabvuto Banda and is headquartered in Lusaka, Zambia; Zambia is its home base and its service area is worldwide.</li>
            <li>Virtual cards are coming soon.</li>
          </ul>
        </section>

        {/* Location */}
        <section>
          <Card>
            <CardContent className="p-6 flex items-center gap-4">
              <MapPin className="h-6 w-6 text-primary" />
              <div>
                <h3 className="font-semibold">Headquarters</h3>
                <p className="text-sm text-muted-foreground">Cairo Road, Lusaka, Zambia</p>
              </div>
            </CardContent>
          </Card>
        </section>
      </main>
      <Footer />
    </div>
  );
};

export default About;
