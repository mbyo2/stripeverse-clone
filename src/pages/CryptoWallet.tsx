import { useState } from "react";
import { Web3Provider } from "@/components/web3/Web3Provider";
import { LinkAddressCard } from "@/components/web3/LinkAddressCard";
import { WalletConnectStatus } from "@/components/web3/WalletConnectStatus";
import { LinkedAddressList } from "@/components/web3/LinkedAddressList";
import { BalancesCard } from "@/components/web3/BalancesCard";
import { UsdtWalletCard } from "@/components/web3/UsdtWalletCard";
import { TronUsdtCard } from "@/components/web3/TronUsdtCard";
import { ConvertQuoteCard } from "@/components/web3/ConvertQuoteCard";
import { RequestPayoutForm } from "@/components/web3/RequestPayoutForm";
import { PayoutHistoryTable } from "@/components/web3/PayoutHistoryTable";
import { ScopeBadge } from "@/components/ScopeBadge";

const CryptoWallet = () => {
  const [refreshKey, setRefreshKey] = useState(0);
  const bump = () => setRefreshKey((k) => k + 1);

  return (
    <Web3Provider>
      <div className="container mx-auto max-w-5xl space-y-6 p-4 pb-20 md:p-6">
        <header className="space-y-1">
          <h1 className="flex flex-wrap items-center gap-2 text-2xl font-semibold tracking-tight">Crypto Wallet <ScopeBadge feature="externalWallet" /></h1>
          <p className="text-sm text-muted-foreground">
            Your external wallet, non-custodial: USDT (USD) across Ethereum, Base, Polygon,
            Arbitrum and BNB Smart Chain, Tron TRC-20 watch &amp; receive, plus USDC and
            native-token payouts. BMaGlass Pay never holds these funds or your keys — you sign
            every send in your own wallet.
          </p>
          <p className="text-sm text-muted-foreground">
            Risk: USDT is issued by Tether, not BMaGlass Pay. Tether can freeze USDT at
            an address and USDT can lose its US-dollar peg; we cannot unfreeze funds or
            guarantee redemption. Crypto sends are irreversible and sending on the wrong
            network can lose funds permanently. Balances here are not insured deposits.
          </p>
        </header>

        <WalletConnectStatus />

        <UsdtWalletCard />

        <div className="grid gap-6 md:grid-cols-2">
          <ConvertQuoteCard />
          <TronUsdtCard />
        </div>

        <div className="grid gap-6 md:grid-cols-2">
          <LinkAddressCard onLinked={bump} />
          <BalancesCard />
        </div>

        <LinkedAddressList refreshKey={refreshKey} />

        <div className="grid gap-6 md:grid-cols-2">
          <RequestPayoutForm onSubmitted={bump} />
          <PayoutHistoryTable refreshKey={refreshKey} />
        </div>
      </div>
    </Web3Provider>
  );
};

export default CryptoWallet;
