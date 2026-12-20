import { getDefaultConfig, connectorsForWallets } from "@rainbow-me/rainbowkit";
import { injectedWallet, coinbaseWallet } from "@rainbow-me/rainbowkit/wallets";
import { createConfig, http } from "wagmi";
import { mainnet, base, polygon, arbitrum, bsc, sepolia } from "wagmi/chains";
import { isWalletConnectProjectIdUsable } from "./walletConnect";

// WalletConnect Project ID is publishable (safe in client code).
// Set VITE_WALLETCONNECT_PROJECT_ID in your .env to enable WalletConnect QR on mobile.
// Get one at https://cloud.reown.com. When unset/placeholder, QR
// pairing is simply not offered (audit D4) — no placeholder string
// is ever shipped or shown to users.
export const WALLETCONNECT_PROJECT_ID =
  (import.meta.env.VITE_WALLETCONNECT_PROJECT_ID as string | undefined) || "";

export const walletConnectQrEnabled =
  isWalletConnectProjectIdUsable(WALLETCONNECT_PROJECT_ID);

export const SUPPORTED_CHAINS = [mainnet, base, polygon, arbitrum, bsc, sepolia] as const;

export const CHAIN_LABELS: Record<number, string> = {
  [mainnet.id]: "Ethereum",
  [base.id]: "Base",
  [polygon.id]: "Polygon",
  [arbitrum.id]: "Arbitrum",
  [bsc.id]: "BNB Smart Chain",
  [sepolia.id]: "Sepolia (testnet)",
};

// USDC contract addresses per chain (native USDC, not bridged where possible)
export const USDC_ADDRESSES: Record<number, `0x${string}`> = {
  [mainnet.id]: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
  [base.id]: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
  [polygon.id]: "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359",
  [arbitrum.id]: "0xaf88d065e77c8cC2239327C5EDb3A432268e5831",
  [bsc.id]: "0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d",
  [sepolia.id]: "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238",
};

// USDC decimals per chain: 6 everywhere except BSC, where the Binance-Peg
// token uses 18 (verified against the live contract). Never assume 6.
export const USDC_DECIMALS: Record<number, number> = {
  [mainnet.id]: 6,
  [base.id]: 6,
  [polygon.id]: 6,
  [arbitrum.id]: 6,
  [bsc.id]: 18,
  [sepolia.id]: 6,
};

export const NATIVE_SYMBOLS: Record<number, string> = {
  [mainnet.id]: "ETH",
  [base.id]: "ETH",
  [polygon.id]: "POL",
  [arbitrum.id]: "ETH",
  [bsc.id]: "BNB",
  [sepolia.id]: "ETH",
};

// Explicit public RPCs — must stay in sync with connect-src in vercel.json,
// otherwise the browser CSP blocks balance/contract reads after connecting.
export const CHAIN_RPCS: Record<number, string> = {
  [mainnet.id]: "https://ethereum-rpc.publicnode.com",
  [base.id]: "https://mainnet.base.org",
  [polygon.id]: "https://polygon-bor-rpc.publicnode.com",
  [arbitrum.id]: "https://arb1.arbitrum.io/rpc",
  [bsc.id]: "https://bsc-dataseed.binance.org",
  [sepolia.id]: "https://ethereum-sepolia-rpc.publicnode.com",
};

const transports = Object.fromEntries(
  SUPPORTED_CHAINS.map((c) => [c.id, http(CHAIN_RPCS[c.id])]),
) as any;

const hasWalletConnectProjectId = walletConnectQrEnabled;

// With a real Reown project ID: full RainbowKit set incl. WalletConnect QR.
// Without one, WalletConnect connectors error on connect (invalid projectId),
// so offer only connectors that work standalone: injected browser wallets
// (MetaMask, Phantom, Binance, Trust, Rabby...) and Coinbase Wallet.
export const wagmiConfig = hasWalletConnectProjectId
  ? getDefaultConfig({
      appName: "BMaGlass Pay",
      projectId: WALLETCONNECT_PROJECT_ID,
      chains: SUPPORTED_CHAINS as any,
      transports,
      ssr: false,
    })
  : createConfig({
      chains: SUPPORTED_CHAINS as any,
      transports,
      ssr: false,
      connectors: connectorsForWallets(
        [
          {
            groupName: "Popular",
            wallets: [injectedWallet, coinbaseWallet],
          },
        ],
        // Injected/Coinbase connectors don't use the WalletConnect
        // relay; a neutral app id keeps the factory satisfied
        // without shipping a placeholder project ID.
        { appName: "BMaGlass Pay", projectId: "bmaglass-pay" },
      ),
    });