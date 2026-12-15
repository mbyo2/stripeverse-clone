// Non-custodial USDT (USD) registry + pure helpers for the external-wallet
// surface. BMaGlass Pay never holds these funds: balances are read from
// public RPCs / TronGrid, sends are signed by the user's own connected
// wallet, and the convert card is a quote only — nothing here settles.
//
// Contract verification (15 Dec 2026):
// - Ethereum + Tron are the deployments Tether itself lists (Supported
//   Protocols page, tether.to). Polygon / Arbitrum canonical USDT is now
//   USDT0 (LayerZero omnichain, same long-standing contract addresses,
//   on-chain symbol reads "USDT0" on Polygon — verified by eth_call).
//   Base USDT is the canonical bridged deployment. BSC USDT is
//   Binance-Peg BSC-USD, issued by Binance against USDT reserves — NOT
//   issued by Tether. The UI labels each one as what it actually is.
// - Decimals verified against the live contracts / explorers: 6 everywhere
//   except BSC, where USDT (and USDC) use 18. Assuming 6 on BSC misstates
//   amounts by 10^12, so decimals live on the registry entry, never as a
//   global constant.

import { sha256 } from "viem";

export interface UsdtToken {
  chainId: number;
  chainLabel: string;
  contract: `0x${string}`;
  decimals: number;
  /** Honest issuer/deployment label shown next to the balance. */
  deployment: string;
  explorerTxBase: string;
  explorerAddressBase: string;
}

export const USDT_TOKENS: UsdtToken[] = [
  {
    chainId: 1,
    chainLabel: "Ethereum",
    contract: "0xdAC17F958D2ee523a2206206994597C13D831ec7",
    decimals: 6,
    deployment: "Tether-issued ERC-20",
    explorerTxBase: "https://etherscan.io/tx/",
    explorerAddressBase: "https://etherscan.io/address/",
  },
  {
    chainId: 8453,
    chainLabel: "Base",
    contract: "0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2",
    decimals: 6,
    deployment: "Bridged Tether USD",
    explorerTxBase: "https://basescan.org/tx/",
    explorerAddressBase: "https://basescan.org/address/",
  },
  {
    chainId: 137,
    chainLabel: "Polygon",
    contract: "0xc2132D05D31c914a87C6611C10748AEb04B58e8F",
    decimals: 6,
    deployment: "USDT0 (omnichain)",
    explorerTxBase: "https://polygonscan.com/tx/",
    explorerAddressBase: "https://polygonscan.com/address/",
  },
  {
    chainId: 42161,
    chainLabel: "Arbitrum",
    contract: "0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9",
    decimals: 6,
    deployment: "USDT0 (omnichain)",
    explorerTxBase: "https://arbiscan.io/tx/",
    explorerAddressBase: "https://arbiscan.io/address/",
  },
  {
    chainId: 56,
    chainLabel: "BNB Smart Chain",
    contract: "0x55d398326f99059fF775485246999027B3197955",
    decimals: 18,
    deployment: "Binance-Peg BSC-USD (Binance-issued, not Tether)",
    explorerTxBase: "https://bscscan.com/tx/",
    explorerAddressBase: "https://bscscan.com/address/",
  },
];

export const usdtTokenForChain = (chainId: number): UsdtToken | undefined =>
  USDT_TOKENS.find((t) => t.chainId === chainId);

// ---------------------------------------------------------------------------
// Amount parsing — string in, base units out. Rejects anything a float
// would silently mangle: exponents, signs, thousands separators, and more
// fractional digits than the token actually supports on that chain.
// ---------------------------------------------------------------------------

export type ParseAmountResult =
  | { ok: true; baseUnits: bigint }
  | { ok: false; error: string };

export function parseTokenAmount(input: string, decimals: number): ParseAmountResult {
  const trimmed = input.trim();
  if (!trimmed) return { ok: false, error: "Enter an amount." };
  if (!/^\d+(\.\d+)?$/.test(trimmed)) {
    return { ok: false, error: "Amount must be a plain positive number (no sign, exponent, or commas)." };
  }
  const [whole, fraction = ""] = trimmed.split(".");
  if (fraction.length > decimals) {
    return {
      ok: false,
      error: `Too many decimal places — this token supports at most ${decimals} on this chain.`,
    };
  }
  const baseUnits =
    BigInt(whole) * 10n ** BigInt(decimals) +
    (fraction ? BigInt(fraction.padEnd(decimals, "0")) : 0n);
  if (baseUnits === 0n) return { ok: false, error: "Amount must be greater than zero." };
  return { ok: true, baseUnits };
}

/** Format base units for display: grouped, up to 6dp shown, no float math. */
export function formatTokenAmount(baseUnits: bigint, decimals: number): string {
  const negative = baseUnits < 0n;
  const abs = negative ? -baseUnits : baseUnits;
  const scale = 10n ** BigInt(decimals);
  const whole = (abs / scale).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const fraction = (abs % scale).toString().padStart(decimals, "0").slice(0, 6).replace(/0+$/, "");
  return `${negative ? "-" : ""}${whole}${fraction ? `.${fraction}` : ""}`;
}

/** Approximate USD value of a USDT balance (USDT targets 1 USD; display only). */
export function usdtApproxUsd(baseUnits: bigint, decimals: number): number {
  // Display-only approximation; the exact figure is the token amount above.
  return Number(baseUnits) / 10 ** decimals;
}

// ---------------------------------------------------------------------------
// BTC <-> USDT/USD quote math. Quote/estimate only — BMaGlass Pay does not
// execute this conversion; there is no house settlement behind it.
// ---------------------------------------------------------------------------

export interface ConvertQuote {
  /** Amount the user typed, in the "from" asset. */
  fromAmount: number;
  /** Estimated amount received in the "to" asset, before any venue fees/spread. */
  toAmount: number;
  btcUsd: number;
}

export function quoteBtcUsdt(
  amountInput: string,
  direction: "BTC_TO_USDT" | "USDT_TO_BTC",
  btcUsd: number,
): ConvertQuote | { error: string } {
  const amount = Number(amountInput);
  if (!amountInput.trim() || !Number.isFinite(amount) || amount <= 0) {
    return { error: "Enter a positive amount." };
  }
  if (!Number.isFinite(btcUsd) || btcUsd <= 0) {
    return { error: "Live BTC/USD price unavailable — no quote shown rather than a guessed one." };
  }
  const toAmount = direction === "BTC_TO_USDT" ? amount * btcUsd : amount / btcUsd;
  return { fromAmount: amount, toAmount, btcUsd };
}

/**
 * Live BTC/USD spot from Coinbase — the same public price feed the
 * self-custody wallet already uses (origin already in the CSP connect-src).
 * Returns null on any failure; callers must show "unavailable", never a
 * stale or invented price.
 */
export async function fetchBtcUsdSpot(): Promise<{ price: number; fetchedAt: Date } | null> {
  try {
    const res = await fetch("https://api.coinbase.com/v2/prices/BTC-USD/spot", {
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return null;
    const data = await res.json();
    const price = Number.parseFloat(data?.data?.amount);
    if (!Number.isFinite(price) || price <= 0) return null;
    return { price, fetchedAt: new Date() };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Tron (TRC-20) — watch / receive only.
//
// Sending TRC-20 requires a Tron signer (TronLink); there is no clean,
// free, no-key path to sign from this page, and asking for a seed/private
// key would break the non-custodial rule. So Tron support here is:
// validate a public address, show its USDT balance via TronGrid's public
// API (no key; anonymous tier is rate-limited to a few req/s per IP, so we
// fetch on demand only, never poll), and show a receive QR. The send is
// done in the user's own Tron wallet.
// ---------------------------------------------------------------------------

export const TRON_USDT_CONTRACT = "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t";
export const TRON_USDT_DECIMALS = 6;
export const TRONGRID_ORIGIN = "https://api.trongrid.io";

const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

function base58Decode(input: string): Uint8Array | null {
  const bytes: number[] = [0];
  for (const ch of input) {
    const value = BASE58_ALPHABET.indexOf(ch);
    if (value === -1) return null;
    let carry = value;
    for (let i = 0; i < bytes.length; i++) {
      carry += bytes[i] * 58;
      bytes[i] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) {
      bytes.push(carry & 0xff);
      carry >>= 8;
    }
  }
  // Leading '1's are leading zero bytes.
  for (let i = 0; i < input.length && input[i] === "1"; i++) bytes.push(0);
  return new Uint8Array(bytes.reverse());
}

/**
 * Full Tron address validation: base58check decode, 0x41 mainnet prefix,
 * 21-byte payload, double-SHA256 checksum. A regex alone would accept
 * typo'd addresses and send receive-QRs to the void.
 */
export function isValidTronAddress(address: string): boolean {
  const trimmed = address.trim();
  if (!/^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(trimmed)) return false;
  const decoded = base58Decode(trimmed);
  if (!decoded || decoded.length !== 25) return false;
  if (decoded[0] !== 0x41) return false;
  const payload = decoded.slice(0, 21);
  const checksum = decoded.slice(21);
  const first = sha256(payload, "bytes");
  const second = sha256(first, "bytes");
  return checksum.every((b, i) => b === second[i]);
}

export interface TronAccountBalance {
  /** Raw USDT base units (6 decimals), 0n if the account holds none. */
  usdtBaseUnits: bigint;
  /** TRX balance in sun (1 TRX = 1_000_000 sun), for gas awareness. */
  trxSun: bigint;
}

/** Parse a TronGrid GET /v1/accounts/{address} response. Pure, for tests. */
export function parseTronGridAccount(json: unknown): TronAccountBalance | null {
  const data = (json as { data?: unknown[] })?.data;
  if (!Array.isArray(data) || data.length === 0) return null;
  const account = data[0] as {
    balance?: number | string;
    trc20?: Array<Record<string, string>>;
  };
  let usdtBaseUnits = 0n;
  if (Array.isArray(account.trc20)) {
    for (const entry of account.trc20) {
      const raw = entry?.[TRON_USDT_CONTRACT];
      if (typeof raw === "string" && /^\d+$/.test(raw)) {
        usdtBaseUnits = BigInt(raw);
        break;
      }
    }
  }
  const trxRaw = account.balance;
  const trxSun =
    typeof trxRaw === "number" && Number.isFinite(trxRaw)
      ? BigInt(Math.trunc(trxRaw))
      : typeof trxRaw === "string" && /^\d+$/.test(trxRaw)
        ? BigInt(trxRaw)
        : 0n;
  return { usdtBaseUnits, trxSun };
}

/**
 * Fetch a Tron account's USDT balance from TronGrid (public, no API key).
 * On-demand only — the anonymous tier rate-limits aggressively, so callers
 * must not poll this. Returns null on any failure (rate limit included);
 * the UI says "unavailable / try again", never a fabricated zero.
 */
export async function fetchTronUsdtBalance(
  address: string,
): Promise<TronAccountBalance | null> {
  try {
    const res = await fetch(`${TRONGRID_ORIGIN}/v1/accounts/${encodeURIComponent(address.trim())}`, {
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) return null;
    return parseTronGridAccount(await res.json());
  } catch {
    return null;
  }
}
