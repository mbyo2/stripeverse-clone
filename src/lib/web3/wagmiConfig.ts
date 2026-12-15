import { getDefaultConfig, connectorsForWallets } from "@rainbow-me/rainbowkit";
import { injectedWallet, coinbaseWallet } from "@rainbow-me/rainbowkit/wallets";
import { createConfig, http } from "wagmi";
import { mainnet, base, polygon, arbitrum, sepolia } from "wagmi/chains";

// WalletConnect Project ID is publishable (safe in client code).
// Set VITE_WALLETCONNECT_PROJECT_ID in your .env to enable WalletConnect QR on mobile.
// Get one at https://cloud.reown.com.
export const WALLETCONNECT_PROJECT_ID =
  (import.meta.env.VITE_WALLETCONNECT_PROJECT_ID as string | undefined) ||
  "REPLACE_WITH_WALLETCONNECT_PROJECT_ID";

export const SUPPORTED_CHAINS = [mainnet, base, polygon, arbitrum, sepolia] as const;

export const CHAIN_LABELS: Record<number, string> = {
  [mainnet.id]: "Ethereum",
  [base.id]: "Base",
  [polygon.id]: "Polygon",
  [arbitrum.id]: "Arbitrum",
  [sepolia.id]: "Sepolia (testnet)",
};

// USDC contract addresses per chain (native USDC, not bridged where possible)
export const USDC_ADDRESSES: Record<number, `0x${string}`> = {
  [mainnet.id]: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
  [base.id]: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
  [polygon.id]: "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359",
  [arbitrum.id]: "0xaf88d065e77c8cC2239327C5EDb3A432268e5831",
  [sepolia.id]: "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238",
};

export const NATIVE_SYMBOLS: Record<number, string> = {
  [mainnet.id]: "ETH",
  [base.id]: "ETH",
  [polygon.id]: "MATIC",
  [arbitrum.id]: "ETH",
  [sepolia.id]: "ETH",
};

// Explicit public RPCs — must stay in sync with connect-src in vercel.json,
// otherwise the browser CSP blocks balance/contract reads after connecting.
export const CHAIN_RPCS: Record<number, string> = {
  [mainnet.id]: "https://ethereum-rpc.publicnode.com",
  [base.id]: "https://mainnet.base.org",
  [polygon.id]: "https://polygon-bor-rpc.publicnode.com",
  [arbitrum.id]: "https://arb1.arbitrum.io/rpc",
  [sepolia.id]: "https://ethereum-sepolia-rpc.publicnode.com",
};

const transports = Object.fromEntries(
  SUPPORTED_CHAINS.map((c) => [c.id, http(CHAIN_RPCS[c.id])]),
) as any;

const hasWalletConnectProjectId =
  WALLETCONNECT_PROJECT_ID !== "REPLACE_WITH_WALLETCONNECT_PROJECT_ID" &&
  WALLETCONNECT_PROJECT_ID.length >= 16;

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
        { appName: "BMaGlass Pay", projectId: WALLETCONNECT_PROJECT_ID },
      ),
    });