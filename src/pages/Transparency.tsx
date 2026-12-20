import { useQuery } from "@tanstack/react-query";
import Header from "@/components/Header";
import Footer from "@/components/Footer";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { ShieldCheck, RefreshCw, Landmark, Wallet, Scale } from "lucide-react";
import { fetchBackingSnapshot, coverageLabel } from "@/lib/sendSafety";

const fmtSats = (n: number) => `${n.toLocaleString()} sats`;
const fmtBtc = (sats: number) => `${(sats / 100_000_000).toFixed(8)} BTC`;

/**
 * Public backing & transparency page (benchmark hardening,
 * 2026-12-03). Every number on this page comes live from the
 * platform_backing_snapshot RPC — aggregates only, no per-user data —
 * and the copy is deliberately plain about what the platform does
 * not yet have (no insurance fund, no licence, a small pre-launch
 * treasury float). Nothing here is rounded up or dressed up.
 */
const Transparency = () => {
  const snapshot = useQuery({
    queryKey: ["backing-snapshot"],
    queryFn: fetchBackingSnapshot,
    staleTime: 60_000,
  });
  const s = snapshot.data;

  return (
    <div className="min-h-screen flex flex-col bg-background">
      <Header />
      <main className="flex-1 px-4 py-10">
        <div className="max-w-4xl mx-auto space-y-8">
          <div className="space-y-3">
            <h1 className="text-3xl font-bold flex items-center gap-2">
              <ShieldCheck className="h-8 w-8 text-primary" />
              Backing &amp; Transparency
            </h1>
            <p className="text-muted-foreground max-w-2xl">
              What backs the Bitcoin balances on BMaGlass Pay, in real numbers,
              read live from the platform. We would rather show you a small
              true number than a big invented one.
            </p>
          </div>

          <div className="grid gap-4 sm:grid-cols-3">
            <Card>
              <CardHeader className="pb-2">
                <CardTitle className="text-sm font-medium flex items-center gap-2">
                  <Landmark className="h-4 w-4 text-primary" /> Treasury float
                </CardTitle>
              </CardHeader>
              <CardContent>
                <p className="text-2xl font-extrabold">
                  {s ? fmtSats(s.treasury_float_sats) : "—"}
                </p>
                <p className="text-xs text-muted-foreground">
                  {s ? fmtBtc(s.treasury_float_sats) : "Loading…"}
                </p>
              </CardContent>
            </Card>
            <Card>
              <CardHeader className="pb-2">
                <CardTitle className="text-sm font-medium flex items-center gap-2">
                  <Wallet className="h-4 w-4 text-primary" /> User Bitcoin balances
                </CardTitle>
              </CardHeader>
              <CardContent>
                <p className="text-2xl font-extrabold">
                  {s ? fmtSats(s.total_user_btc_sats) : "—"}
                </p>
                <p className="text-xs text-muted-foreground">
                  {s ? `Across ${s.custodial_wallets} custodial wallet(s)` : "Loading…"}
                </p>
              </CardContent>
            </Card>
            <Card>
              <CardHeader className="pb-2">
                <CardTitle className="text-sm font-medium flex items-center gap-2">
                  <Scale className="h-4 w-4 text-primary" /> Coverage
                </CardTitle>
              </CardHeader>
              <CardContent>
                <p className="text-2xl font-extrabold">
                  {s
                    ? s.coverage_percent === null
                      ? "—"
                      : `${s.coverage_percent}%`
                    : "—"}
                </p>
                <p className="text-xs text-muted-foreground">
                  Treasury float vs user balances
                </p>
              </CardContent>
            </Card>
          </div>

          {s && (
            <p className="text-sm rounded-lg border p-4 bg-muted/40">
              {coverageLabel(s)}{" "}
              <span className="text-muted-foreground">
                Figures as of {new Date(s.as_of).toLocaleString()}.
              </span>
            </p>
          )}
          {snapshot.isError && (
            <p className="text-sm rounded-lg border p-4">
              We couldn't load the live figures just now.{" "}
              <Button
                variant="link"
                className="p-0 h-auto"
                onClick={() => snapshot.refetch()}
              >
                <RefreshCw className="h-3 w-3 mr-1" /> Try again
              </Button>
            </p>
          )}

          <div className="space-y-4 text-sm leading-relaxed">
            <h2 className="text-xl font-semibold">How custody works here</h2>
            <p>
              BMaGlass Pay is a Bitcoin wallet. When you hold a balance with
              us, it is recorded in your custodial wallet and backed by the
              platform's treasury. A withdrawal is only settled when the
              backing covers it — if it cannot be covered, the withdrawal is
              refused honestly rather than promised and failed later. You can
              also hold your own keys instead: send your Bitcoin to a wallet
              only you control, at any time, and it stops being our
              responsibility and becomes entirely yours.
            </p>
            <h2 className="text-xl font-semibold">What we do not have yet</h2>
            <p>
              Plainly: BMaGlass Pay is a young, pre-revenue platform run from
              Zambia. We do not yet carry an insurance fund, a banking
              licence, or third-party reserve audits, and our treasury float
              is small. Larger exchanges hold most customer funds in offline
              cold storage, publish proof-of-reserves, and carry insurance —
              that is the standard we are building toward, and this page will
              keep showing the real numbers, good or bad, as we grow. Do not
              keep more Bitcoin with any custodian — including us — than you
              are prepared to trust them with.
            </p>
            <h2 className="text-xl font-semibold">What protects your account today</h2>
            <p>
              Authenticator-app two-factor authentication; an optional
              withdrawal allowlist that only lets money leave to
              destinations you approved — Bitcoin and Lightning
              addresses, USDT addresses, PayPal emails and saved bank
              accounts — with a 24-hour safety wait on new
              destinations; a step-up authenticator check on large
              withdrawals on every rail;
              a personal anti-phishing code; sign-in alerts for new devices;
              and the ability to sign out every other device. You can set all
              of these in Security Settings.
            </p>
          </div>
        </div>
      </main>
      <Footer />
    </div>
  );
};

export default Transparency;
