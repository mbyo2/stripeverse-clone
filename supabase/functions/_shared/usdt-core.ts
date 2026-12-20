// usdt-core: pure, dependency-free core for the custodial USDT/USD
// balance (CEO decision 2026-12-15, workstream K).
//
// SECURITY MODEL — read before touching:
//   * Deposit addresses are derived WATCH-ONLY from extended PUBLIC
//     keys (USDT_EVM_XPUB / USDT_TRON_XPUB, edge-function secrets).
//     No seed phrase or private key exists anywhere in this codebase,
//     the client, or the database. parseXpub() REFUSES xprv input.
//   * If an xpub secret is not configured the callers must answer
//     `not_configured` — never invent an address or a balance.
//   * Withdrawal signing is NOT in this module and NOT automated:
//     withdrawals queue for admin approval and are signed from a
//     hot wallet whose key is a CEO-only secret, by a separate
//     signer step (see docs/CUSTODIAL-USDT.md). This module only
//     validates destination addresses.
//   * Amounts are integer micro-USDT (6dp) everywhere in the ledger.
//     BSC USDT has 18 decimals on-chain; the watcher normalises to
//     micro before crediting (dust below 1 micro is never credited).
//
// The module is dependency-free so vitest can import it directly
// (repo pattern: tests/payments/usdtCustodial.test.ts cross-checks
// derivation against @scure/bip32).

// ---------------------------------------------------------------------------
// Chain registry. Contracts verified 2026-12-15 (branch
// feat/usdt-multichain-external-wallet): Ethereum + Tron are the
// Tether-listed deployments; Polygon/Arbitrum canonical USDT is now
// USDT0; Base is bridged; BSC is Binance-Peg BSC-USD (Binance-issued,
// NOT Tether) with 18 decimals. The UI labels each honestly.
// ---------------------------------------------------------------------------

export type UsdtChainId =
  | "ethereum"
  | "base"
  | "polygon"
  | "arbitrum"
  | "bsc"
  | "tron";

export interface UsdtChain {
  id: UsdtChainId;
  label: string;
  family: "evm" | "tron";
  /** EVM chain id; null for Tron. */
  evmChainId: number | null;
  contract: string;
  decimals: number;
  deployment: string;
  /** Confirmations required before a deposit is credited. */
  requiredConfirmations: number;
  explorerTxBase: string;
  /** Public JSON-RPC endpoints tried in order (EVM only). */
  rpcUrls: string[];
  /** Native gas asset + its decimals (gas-float accounting). */
  gasAsset: string;
  gasDecimals: number;
  /** Approx seconds per block, for confirmation-time estimates only. */
  blockTimeSec: number;
}

export const USDT_CHAINS: UsdtChain[] = [
  {
    id: "tron",
    label: "Tron (TRC-20)",
    family: "tron",
    evmChainId: null,
    contract: "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t",
    decimals: 6,
    deployment: "Tether-issued TRC-20",
    requiredConfirmations: 19,
    explorerTxBase: "https://tronscan.org/#/transaction/",
    rpcUrls: [],
    gasAsset: "TRX",
    gasDecimals: 6,
    blockTimeSec: 3,
  },
  {
    id: "ethereum",
    label: "Ethereum (ERC-20)",
    family: "evm",
    evmChainId: 1,
    contract: "0xdAC17F958D2ee523a2206206994597C13D831ec7",
    decimals: 6,
    deployment: "Tether-issued ERC-20",
    requiredConfirmations: 12,
    explorerTxBase: "https://etherscan.io/tx/",
    rpcUrls: ["https://ethereum-rpc.publicnode.com", "https://eth.llamarpc.com"],
    gasAsset: "ETH",
    gasDecimals: 18,
    blockTimeSec: 12,
  },
  {
    id: "base",
    label: "Base",
    family: "evm",
    evmChainId: 8453,
    contract: "0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2",
    decimals: 6,
    deployment: "Bridged Tether USD",
    requiredConfirmations: 150,
    explorerTxBase: "https://basescan.org/tx/",
    rpcUrls: ["https://mainnet.base.org", "https://base-rpc.publicnode.com"],
    gasAsset: "ETH",
    gasDecimals: 18,
    blockTimeSec: 2,
  },
  {
    id: "polygon",
    label: "Polygon",
    family: "evm",
    evmChainId: 137,
    contract: "0xc2132D05D31c914a87C6611C10748AEb04B58e8F",
    decimals: 6,
    deployment: "USDT0 (omnichain)",
    requiredConfirmations: 128,
    explorerTxBase: "https://polygonscan.com/tx/",
    rpcUrls: ["https://polygon-rpc.com", "https://polygon-bor-rpc.publicnode.com"],
    gasAsset: "POL",
    gasDecimals: 18,
    blockTimeSec: 2,
  },
  {
    id: "arbitrum",
    label: "Arbitrum",
    family: "evm",
    evmChainId: 42161,
    contract: "0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9",
    decimals: 6,
    deployment: "USDT0 (omnichain)",
    requiredConfirmations: 400,
    explorerTxBase: "https://arbiscan.io/tx/",
    rpcUrls: ["https://arb1.arbitrum.io/rpc", "https://arbitrum-one-rpc.publicnode.com"],
    gasAsset: "ETH",
    gasDecimals: 18,
    blockTimeSec: 1,
  },
  {
    id: "bsc",
    label: "BNB Smart Chain (BEP-20)",
    family: "evm",
    evmChainId: 56,
    contract: "0x55d398326f99059fF775485246999027B3197955",
    decimals: 18,
    deployment: "Binance-Peg BSC-USD (Binance-issued, not Tether)",
    requiredConfirmations: 15,
    explorerTxBase: "https://bscscan.com/tx/",
    rpcUrls: ["https://bsc-dataseed.binance.org", "https://bsc-rpc.publicnode.com"],
    gasAsset: "BNB",
    gasDecimals: 18,
    blockTimeSec: 3,
  },
];

export const usdtChain = (id: string): UsdtChain | undefined =>
  USDT_CHAINS.find((c) => c.id === id);

export const TRONGRID_ORIGIN = "https://api.trongrid.io";
export const MICRO_PER_USDT = 1_000_000n;

// ---------------------------------------------------------------------------
// Amounts — integer micro-USDT, string in / string out, no floats.
// ---------------------------------------------------------------------------

export function parseUsdtAmount(
  input: string,
): { ok: true; micro: bigint } | { ok: false; error: string } {
  const trimmed = (input ?? "").trim();
  if (!/^\d+(\.\d+)?$/.test(trimmed)) {
    return { ok: false, error: "Amount must be a plain positive number." };
  }
  const [whole, fraction = ""] = trimmed.split(".");
  if (fraction.length > 6) {
    return { ok: false, error: "USDT supports at most 6 decimal places here." };
  }
  const micro =
    BigInt(whole) * MICRO_PER_USDT +
    (fraction ? BigInt(fraction.padEnd(6, "0")) : 0n);
  if (micro === 0n) return { ok: false, error: "Amount must be greater than zero." };
  return { ok: true, micro };
}

export function formatMicroUsdt(micro: bigint): string {
  const negative = micro < 0n;
  const abs = negative ? -micro : micro;
  const whole = (abs / MICRO_PER_USDT).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const fraction = (abs % MICRO_PER_USDT).toString().padStart(6, "0").replace(/0+$/, "");
  return `${negative ? "-" : ""}${whole}${fraction ? `.${fraction}` : ""}`;
}

/** Normalise an on-chain base-unit amount to micro-USDT (floor). */
export function baseUnitsToMicro(baseUnits: bigint, decimals: number): bigint {
  if (decimals === 6) return baseUnits;
  if (decimals > 6) return baseUnits / 10n ** BigInt(decimals - 6);
  return baseUnits * 10n ** BigInt(6 - decimals);
}

export function microToBaseUnits(micro: bigint, decimals: number): bigint {
  if (decimals === 6) return micro;
  if (decimals > 6) return micro * 10n ** BigInt(decimals - 6);
  return micro / 10n ** BigInt(6 - decimals);
}

// ---------------------------------------------------------------------------
// Hashes (pure): SHA-256, SHA-512, Keccak-256.
// ---------------------------------------------------------------------------

const rotr32 = (x: number, n: number) => ((x >>> n) | (x << (32 - n))) >>> 0;

export function sha256(data: Uint8Array): Uint8Array {
  const K = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ];
  let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
  let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
  const bitLen = data.length * 8;
  const padded = new Uint8Array((((data.length + 9 + 63) >> 6) << 6));
  padded.set(data);
  padded[data.length] = 0x80;
  const dv = new DataView(padded.buffer);
  dv.setUint32(padded.length - 4, bitLen >>> 0);
  dv.setUint32(padded.length - 8, Math.floor(bitLen / 2 ** 32));
  const w = new Uint32Array(64);
  for (let off = 0; off < padded.length; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = dv.getUint32(off + i * 4);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr32(w[i - 15], 7) ^ rotr32(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr32(w[i - 2], 17) ^ rotr32(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + K[i] + w[i]) >>> 0;
      const S0 = rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0;
      d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }
  const out = new Uint8Array(32);
  const odv = new DataView(out.buffer);
  [h0, h1, h2, h3, h4, h5, h6, h7].forEach((v, i) => odv.setUint32(i * 4, v));
  return out;
}

const M64 = (1n << 64n) - 1n;
const rotr64 = (x: bigint, n: bigint) => ((x >> n) | (x << (64n - n))) & M64;

export function sha512(data: Uint8Array): Uint8Array {
  const K = [
    0x428a2f98d728ae22n, 0x7137449123ef65cdn, 0xb5c0fbcfec4d3b2fn, 0xe9b5dba58189dbbcn,
    0x3956c25bf348b538n, 0x59f111f1b605d019n, 0x923f82a4af194f9bn, 0xab1c5ed5da6d8118n,
    0xd807aa98a3030242n, 0x12835b0145706fben, 0x243185be4ee4b28cn, 0x550c7dc3d5ffb4e2n,
    0x72be5d74f27b896fn, 0x80deb1fe3b1696b1n, 0x9bdc06a725c71235n, 0xc19bf174cf692694n,
    0xe49b69c19ef14ad2n, 0xefbe4786384f25e3n, 0x0fc19dc68b8cd5b5n, 0x240ca1cc77ac9c65n,
    0x2de92c6f592b0275n, 0x4a7484aa6ea6e483n, 0x5cb0a9dcbd41fbd4n, 0x76f988da831153b5n,
    0x983e5152ee66dfabn, 0xa831c66d2db43210n, 0xb00327c898fb213fn, 0xbf597fc7beef0ee4n,
    0xc6e00bf33da88fc2n, 0xd5a79147930aa725n, 0x06ca6351e003826fn, 0x142929670a0e6e70n,
    0x27b70a8546d22ffcn, 0x2e1b21385c26c926n, 0x4d2c6dfc5ac42aedn, 0x53380d139d95b3dfn,
    0x650a73548baf63den, 0x766a0abb3c77b2a8n, 0x81c2c92e47edaee6n, 0x92722c851482353bn,
    0xa2bfe8a14cf10364n, 0xa81a664bbc423001n, 0xc24b8b70d0f89791n, 0xc76c51a30654be30n,
    0xd192e819d6ef5218n, 0xd69906245565a910n, 0xf40e35855771202an, 0x106aa07032bbd1b8n,
    0x19a4c116b8d2d0c8n, 0x1e376c085141ab53n, 0x2748774cdf8eeb99n, 0x34b0bcb5e19b48a8n,
    0x391c0cb3c5c95a63n, 0x4ed8aa4ae3418acbn, 0x5b9cca4f7763e373n, 0x682e6ff3d6b2b8a3n,
    0x748f82ee5defb2fcn, 0x78a5636f43172f60n, 0x84c87814a1f0ab72n, 0x8cc702081a6439ecn,
    0x90befffa23631e28n, 0xa4506cebde82bde9n, 0xbef9a3f7b2c67915n, 0xc67178f2e372532bn,
    0xca273eceea26619cn, 0xd186b8c721c0c207n, 0xeada7dd6cde0eb1en, 0xf57d4f7fee6ed178n,
    0x06f067aa72176fban, 0x0a637dc5a2c898a6n, 0x113f9804bef90daen, 0x1b710b35131c471bn,
    0x28db77f523047d84n, 0x32caab7b40c72493n, 0x3c9ebe0a15c9bebcn, 0x431d67c49c100d4cn,
    0x4cc5d4becb3e42b6n, 0x597f299cfc657e2an, 0x5fcb6fab3ad6faecn, 0x6c44198c4a475817n,
  ];
  let H = [
    0x6a09e667f3bcc908n, 0xbb67ae8584caa73bn, 0x3c6ef372fe94f82bn, 0xa54ff53a5f1d36f1n,
    0x510e527fade682d1n, 0x9b05688c2b3e6c1fn, 0x1f83d9abfb41bd6bn, 0x5be0cd19137e2179n,
  ];
  const bitLen = BigInt(data.length) * 8n;
  const total = ((data.length + 17 + 127) >> 7) << 7;
  const padded = new Uint8Array(total);
  padded.set(data);
  padded[data.length] = 0x80;
  let v = bitLen;
  for (let i = total - 1; i >= total - 16; i--) {
    padded[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  const w = new Array<bigint>(80).fill(0n);
  for (let off = 0; off < total; off += 128) {
    for (let i = 0; i < 16; i++) {
      let x = 0n;
      for (let j = 0; j < 8; j++) x = (x << 8n) | BigInt(padded[off + i * 8 + j]);
      w[i] = x;
    }
    for (let i = 16; i < 80; i++) {
      const s0 = rotr64(w[i - 15], 1n) ^ rotr64(w[i - 15], 8n) ^ (w[i - 15] >> 7n);
      const s1 = rotr64(w[i - 2], 19n) ^ rotr64(w[i - 2], 61n) ^ (w[i - 2] >> 6n);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) & M64;
    }
    let [a, b, c, d, e, f, g, h] = H;
    for (let i = 0; i < 80; i++) {
      const S1 = rotr64(e, 14n) ^ rotr64(e, 18n) ^ rotr64(e, 41n);
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + K[i] + w[i]) & M64;
      const S0 = rotr64(a, 28n) ^ rotr64(a, 34n) ^ rotr64(a, 39n);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) & M64;
      h = g; g = f; f = e; e = (d + t1) & M64;
      d = c; c = b; b = a; a = (t1 + t2) & M64;
    }
    H = [
      (H[0] + a) & M64, (H[1] + b) & M64, (H[2] + c) & M64, (H[3] + d) & M64,
      (H[4] + e) & M64, (H[5] + f) & M64, (H[6] + g) & M64, (H[7] + h) & M64,
    ];
  }
  const out = new Uint8Array(64);
  H.forEach((word, i) => {
    let x = word;
    for (let j = 7; j >= 0; j--) {
      out[i * 8 + j] = Number(x & 0xffn);
      x >>= 8n;
    }
  });
  return out;
}

function hmacSha512(key: Uint8Array, data: Uint8Array): Uint8Array {
  const block = 128;
  const k = key.length > block ? sha512(key) : key;
  const ipad = new Uint8Array(block).fill(0x36);
  const opad = new Uint8Array(block).fill(0x5c);
  k.forEach((b, i) => {
    ipad[i] ^= b;
    opad[i] ^= b;
  });
  const inner = new Uint8Array(block + data.length);
  inner.set(ipad);
  inner.set(data, block);
  const innerHash = sha512(inner);
  const outer = new Uint8Array(block + innerHash.length);
  outer.set(opad);
  outer.set(innerHash, block);
  return sha512(outer);
}

// Keccak-256 (original Keccak padding 0x01, NOT NIST SHA3 0x06).
const KECCAK_RC = [
  0x0000000000000001n, 0x0000000000008082n, 0x800000000000808an, 0x8000000080008000n,
  0x000000000000808bn, 0x0000000080000001n, 0x8000000080008081n, 0x8000000000008009n,
  0x000000000000008an, 0x0000000000000088n, 0x0000000080008009n, 0x000000008000000an,
  0x000000008000808bn, 0x800000000000008bn, 0x8000000000008089n, 0x8000000000008003n,
  0x8000000000008002n, 0x8000000000000080n, 0x000000000000800an, 0x800000008000000an,
  0x8000000080008081n, 0x8000000000008080n, 0x0000000080000001n, 0x8000000080008008n,
];
const KECCAK_ROT = [
  [0, 36, 3, 41, 18], [1, 44, 10, 45, 2], [62, 6, 43, 15, 61],
  [28, 55, 25, 21, 56], [27, 20, 39, 8, 14],
];
const rotl64 = (x: bigint, n: number) =>
  n === 0 ? x : ((x << BigInt(n)) | (x >> BigInt(64 - n))) & M64;

export function keccak256(data: Uint8Array): Uint8Array {
  const rate = 136;
  const state = new Array<bigint>(25).fill(0n);
  const padded = new Uint8Array(((data.length + rate) / rate | 0) * rate || rate);
  padded.set(data);
  padded[data.length] ^= 0x01;
  padded[padded.length - 1] ^= 0x80;
  for (let off = 0; off < padded.length; off += rate) {
    for (let i = 0; i < rate / 8; i++) {
      let lane = 0n;
      for (let j = 7; j >= 0; j--) lane = (lane << 8n) | BigInt(padded[off + i * 8 + j]);
      state[i] ^= lane;
    }
    for (let round = 0; round < 24; round++) {
      const C = new Array<bigint>(5);
      const D = new Array<bigint>(5);
      for (let x = 0; x < 5; x++) {
        C[x] = state[x] ^ state[x + 5] ^ state[x + 10] ^ state[x + 15] ^ state[x + 20];
      }
      for (let x = 0; x < 5; x++) D[x] = C[(x + 4) % 5] ^ rotl64(C[(x + 1) % 5], 1);
      for (let x = 0; x < 5; x++) {
        for (let y = 0; y < 5; y++) state[x + 5 * y] ^= D[x];
      }
      const B = new Array<bigint>(25).fill(0n);
      for (let x = 0; x < 5; x++) {
        for (let y = 0; y < 5; y++) {
          B[y + 5 * ((2 * x + 3 * y) % 5)] = rotl64(state[x + 5 * y], KECCAK_ROT[x][y]);
        }
      }
      for (let x = 0; x < 5; x++) {
        for (let y = 0; y < 5; y++) {
          state[x + 5 * y] =
            B[x + 5 * y] ^ (~B[((x + 1) % 5) + 5 * y] & B[((x + 2) % 5) + 5 * y]);
          state[x + 5 * y] &= M64;
        }
      }
      state[0] ^= KECCAK_RC[round];
    }
  }
  const out = new Uint8Array(32);
  for (let i = 0; i < 4; i++) {
    let lane = state[i];
    for (let j = 0; j < 8; j++) {
      out[i * 8 + j] = Number(lane & 0xffn);
      lane >>= 8n;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Base58check + BIP32 watch-only derivation (CKDpub, non-hardened only).
// ---------------------------------------------------------------------------

const BASE58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

export function base58Encode(bytes: Uint8Array): string {
  let zeros = 0;
  while (zeros < bytes.length && bytes[zeros] === 0) zeros++;
  let n = 0n;
  for (const b of bytes) n = (n << 8n) | BigInt(b);
  let out = "";
  while (n > 0n) {
    out = BASE58[Number(n % 58n)] + out;
    n /= 58n;
  }
  return "1".repeat(zeros) + out;
}

export function base58Decode(input: string): Uint8Array | null {
  let n = 0n;
  for (const ch of input) {
    const v = BASE58.indexOf(ch);
    if (v === -1) return null;
    n = n * 58n + BigInt(v);
  }
  let zeros = 0;
  while (zeros < input.length && input[zeros] === "1") zeros++;
  const body: number[] = [];
  while (n > 0n) {
    body.unshift(Number(n & 0xffn));
    n >>= 8n;
  }
  return new Uint8Array([...new Array(zeros).fill(0), ...body]);
}

export function base58CheckEncode(payload: Uint8Array): string {
  const checksum = sha256(sha256(payload)).slice(0, 4);
  const full = new Uint8Array(payload.length + 4);
  full.set(payload);
  full.set(checksum, payload.length);
  return base58Encode(full);
}

export function base58CheckDecode(input: string): Uint8Array | null {
  const decoded = base58Decode(input.trim());
  if (!decoded || decoded.length < 5) return null;
  const payload = decoded.slice(0, -4);
  const checksum = decoded.slice(-4);
  const expected = sha256(sha256(payload)).slice(0, 4);
  return checksum.every((b, i) => b === expected[i]) ? payload : null;
}

// secp256k1
const P = 0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2fn;
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const GX = 0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n;
const GY = 0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n;

type Point = { x: bigint; y: bigint } | null;
const mod = (a: bigint) => ((a % P) + P) % P;
function modInv(a: bigint): bigint {
  let [oldR, r] = [mod(a), P];
  let [oldS, s] = [1n, 0n];
  while (r !== 0n) {
    const q = oldR / r;
    [oldR, r] = [r, oldR - q * r];
    [oldS, s] = [s, oldS - q * s];
  }
  return mod(oldS);
}
function pointAdd(a: Point, b: Point): Point {
  if (!a) return b;
  if (!b) return a;
  if (a.x === b.x && mod(a.y + b.y) === 0n) return null;
  const slope = a.x === b.x && a.y === b.y
    ? mod(3n * a.x * a.x * modInv(2n * a.y))
    : mod((b.y - a.y) * modInv(b.x - a.x));
  const x = mod(slope * slope - a.x - b.x);
  return { x, y: mod(slope * (a.x - x) - a.y) };
}
function pointMul(k: bigint, point: Point = { x: GX, y: GY }): Point {
  let result: Point = null;
  let addend = point;
  let scalar = k % N;
  while (scalar > 0n) {
    if (scalar & 1n) result = pointAdd(result, addend);
    addend = pointAdd(addend, addend);
    scalar >>= 1n;
  }
  return result;
}
function decompress(compressed: Uint8Array): Point {
  if (compressed.length !== 33 || (compressed[0] !== 0x02 && compressed[0] !== 0x03)) {
    return null;
  }
  let x = 0n;
  for (let i = 1; i < 33; i++) x = (x << 8n) | BigInt(compressed[i]);
  if (x >= P) return null;
  const ySq = mod(x * x * x + 7n);
  // p % 4 == 3, so sqrt = ySq^((p+1)/4)
  let y = 1n;
  let base = ySq;
  let exp = (P + 1n) / 4n;
  while (exp > 0n) {
    if (exp & 1n) y = mod(y * base);
    base = mod(base * base);
    exp >>= 1n;
  }
  if (mod(y * y) !== ySq) return null;
  const wantOdd = compressed[0] === 0x03;
  if ((y & 1n) === 1n !== wantOdd) y = P - y;
  return { x, y };
}
function compress(point: { x: bigint; y: bigint }): Uint8Array {
  const out = new Uint8Array(33);
  out[0] = (point.y & 1n) === 1n ? 0x03 : 0x02;
  let x = point.x;
  for (let i = 32; i >= 1; i--) {
    out[i] = Number(x & 0xffn);
    x >>= 8n;
  }
  return out;
}

export interface XpubNode {
  chainCode: Uint8Array;
  publicKey: Uint8Array; // 33-byte compressed
  depth: number;
}

/**
 * Parse an extended PUBLIC key. Only the BIP32 xpub version bytes are
 * accepted; an xprv (or anything else) is refused loudly — private
 * material must never be pasted into a server secret for this system.
 */
export function parseXpub(raw: string): XpubNode {
  const cleaned = (raw ?? "").replace(/["'\s]/g, "");
  if (/^(x|y|z|t)prv/.test(cleaned)) {
    throw new Error(
      "Refusing extended PRIVATE key: configure the watch-only xpub only.",
    );
  }
  const payload = base58CheckDecode(cleaned);
  if (!payload || payload.length !== 78) {
    throw new Error("Invalid xpub: not a 78-byte base58check payload.");
  }
  const version = (payload[0] << 24) | (payload[1] << 16) | (payload[2] << 8) | payload[3];
  if (version !== 0x0488b21e) {
    throw new Error("Invalid xpub: version bytes are not BIP32 xpub (0x0488B21E).");
  }
  const publicKey = payload.slice(45, 78);
  if (!decompress(publicKey)) throw new Error("Invalid xpub: public key not on curve.");
  return { chainCode: payload.slice(13, 45), publicKey, depth: payload[4] };
}

/** BIP32 CKDpub for a non-hardened index (< 2^31). */
export function deriveChild(node: XpubNode, index: number): XpubNode {
  if (!Number.isInteger(index) || index < 0 || index >= 0x80000000) {
    throw new Error("Derivation index must be a non-hardened integer < 2^31.");
  }
  const data = new Uint8Array(37);
  data.set(node.publicKey);
  new DataView(data.buffer).setUint32(33, index);
  const I = hmacSha512(node.chainCode, data);
  let il = 0n;
  for (let i = 0; i < 32; i++) il = (il << 8n) | BigInt(I[i]);
  if (il >= N) throw new Error("Invalid child key material (IL >= n); skip this index.");
  const parent = decompress(node.publicKey);
  const child = pointAdd(pointMul(il), parent);
  if (!child) throw new Error("Invalid child key (point at infinity); skip this index.");
  return { chainCode: I.slice(32), publicKey: compress(child), depth: node.depth + 1 };
}

/**
 * Derive the deposit node for a user index from an account-level xpub.
 * Path below the xpub is 0/<index> (external chain), matching the
 * standard BIP44 account export m/44'/60'/0' (EVM) or m/44'/195'/0'
 * (Tron): addresses land at m/44'/coin'/0'/0/<index>.
 */
export function deriveDepositNode(xpub: string, index: number): XpubNode {
  return deriveChild(deriveChild(parseXpub(xpub), 0), index);
}

function addressBytesFromNode(node: XpubNode): Uint8Array {
  const point = decompress(node.publicKey);
  if (!point) throw new Error("Public key not on curve.");
  const uncompressed = new Uint8Array(64);
  let { x, y } = point;
  for (let i = 31; i >= 0; i--) {
    uncompressed[i] = Number(x & 0xffn);
    x >>= 8n;
    uncompressed[32 + i] = Number(y & 0xffn);
    y >>= 8n;
  }
  return keccak256(uncompressed).slice(12);
}

const toHex = (bytes: Uint8Array) =>
  [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");

/** EIP-55 checksummed EVM address for a derived node. */
export function evmAddressFromNode(node: XpubNode): string {
  const lower = toHex(addressBytesFromNode(node));
  const hash = toHex(keccak256(new TextEncoder().encode(lower)));
  let out = "0x";
  for (let i = 0; i < 40; i++) {
    out += parseInt(hash[i], 16) >= 8 ? lower[i].toUpperCase() : lower[i];
  }
  return out;
}

/** Tron base58check address (0x41 prefix) for a derived node. */
export function tronAddressFromNode(node: XpubNode): string {
  const payload = new Uint8Array(21);
  payload[0] = 0x41;
  payload.set(addressBytesFromNode(node), 1);
  return base58CheckEncode(payload);
}

export function deriveEvmDepositAddress(xpub: string, index: number): string {
  return evmAddressFromNode(deriveDepositNode(xpub, index));
}

export function deriveTronDepositAddress(xpub: string, index: number): string {
  return tronAddressFromNode(deriveDepositNode(xpub, index));
}

// ---------------------------------------------------------------------------
// Destination address validation (withdrawals).
// ---------------------------------------------------------------------------

export function isValidEvmAddress(address: string): boolean {
  const a = (address ?? "").trim();
  if (!/^0x[0-9a-fA-F]{40}$/.test(a)) return false;
  const body = a.slice(2);
  // All-lower or all-upper carries no checksum; mixed case must verify.
  if (body === body.toLowerCase() || body === body.toUpperCase()) return true;
  const hash = toHex(keccak256(new TextEncoder().encode(body.toLowerCase())));
  for (let i = 0; i < 40; i++) {
    const shouldBeUpper = parseInt(hash[i], 16) >= 8;
    const isUpper = body[i] === body[i].toUpperCase() && body[i] !== body[i].toLowerCase();
    if (/[a-fA-F]/.test(body[i]) && shouldBeUpper !== isUpper) return false;
  }
  return true;
}

export function isValidTronAddress(address: string): boolean {
  const a = (address ?? "").trim();
  if (!/^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(a)) return false;
  const payload = base58CheckDecode(a);
  return !!payload && payload.length === 21 && payload[0] === 0x41;
}

export function isValidDestination(chain: UsdtChain, address: string): boolean {
  return classifyDestination(chain, address).ok;
}

export interface DestinationVerdict {
  ok: boolean;
  /** Plain-language refusal, naming the likely wrong network. */
  error?: string;
}

/**
 * Classify a withdrawal destination for a chain (stream C hardening).
 * Beyond format/checksum this refuses the loss-making destinations a
 * format check alone accepts: the zero address and the USDT contract
 * itself (sending USDT to the token contract strands it), and it
 * names the wrong network when the address clearly belongs to the
 * other family (Tron T… on an EVM chain, 0x… on Tron, a Bitcoin
 * address anywhere) so the user fixes the network instead of losing
 * funds. EVM chains share one address format, so cross-EVM mistakes
 * cannot be detected from the address alone — the UI must warn and
 * the allowlist/step-up destination is chain-scoped (below).
 */
export function classifyDestination(
  chain: UsdtChain,
  address: string,
): DestinationVerdict {
  const a = (address ?? "").trim();
  if (!a) return { ok: false, error: "Enter a destination address." };
  const looksTron = /^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(a);
  const looksEvm = /^0x[0-9a-fA-F]{40}$/.test(a);
  const looksBtc = /^(bc1|tb1|[13])[a-zA-HJ-NP-Z0-9]{25,62}$/.test(a);
  if (looksBtc && !looksEvm) {
    return {
      ok: false,
      error:
        "That looks like a Bitcoin address. USDT cannot be sent to it — use a USDT wallet address on the selected network.",
    };
  }
  if (chain.family === "tron") {
    if (looksEvm) {
      return {
        ok: false,
        error:
          "That is an EVM (0x…) address, but Tron (TRC-20) is selected. Pick the EVM network this address belongs to, or paste a Tron T… address.",
      };
    }
    if (!isValidTronAddress(a)) {
      return {
        ok: false,
        error: "That destination address is not valid for this network.",
      };
    }
    if (a === chain.contract) {
      return {
        ok: false,
        error:
          "That is the USDT contract address itself. Sending USDT there would strand it — use your wallet address.",
      };
    }
    return { ok: true };
  }
  if (looksTron) {
    return {
      ok: false,
      error: `That is a Tron (TRC-20) address, but ${chain.label} is selected. Select Tron (TRC-20), or paste an EVM 0x… address for ${chain.label}.`,
    };
  }
  if (!isValidEvmAddress(a)) {
    return {
      ok: false,
      error: "That destination address is not valid for this network.",
    };
  }
  if (/^0x0{40}$/i.test(a)) {
    return {
      ok: false,
      error:
        "That is the zero address. USDT sent there is burned and cannot be recovered.",
    };
  }
  if (a.toLowerCase() === chain.contract.toLowerCase()) {
    return {
      ok: false,
      error:
        "That is the USDT contract address itself. Sending USDT there would strand it — use your wallet address.",
    };
  }
  return { ok: true };
}

/**
 * The send-safety destination for a USDT withdrawal: chain-scoped so
 * an allowlist entry or step-up authorization for one network can
 * never be spent on another (all EVM chains share the address
 * format). EVM addresses are lowercased (case is checksum only);
 * Tron base58 is case-sensitive and preserved. Must match the SQL
 * trigger in migration 20261296 and src/lib/sendSafety.ts exactly.
 */
export function usdtSafetyDestination(chainId: string, address: string): string {
  const a = (address ?? "").trim();
  return `usdt:${chainId}:${chainId === "tron" ? a : a.toLowerCase()}`;
}

/** Broadcast tx-hash format per family (admin transition guard). */
export function isValidTxHash(chain: UsdtChain, txHash: string): boolean {
  const h = (txHash ?? "").trim();
  return chain.family === "tron"
    ? /^[0-9a-fA-F]{64}$/.test(h)
    : /^0x[0-9a-fA-F]{64}$/.test(h);
}

/** ERC-20 Transfer(address,address,uint256) topic0. */
export const ERC20_TRANSFER_TOPIC =
  "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

/** Pad an EVM address to a 32-byte log topic. */
export function addressTopic(address: string): string {
  return "0x" + "0".repeat(24) + address.trim().toLowerCase().replace(/^0x/, "");
}

// ---------------------------------------------------------------------------
// Convert math (BTC / ZMW / USD / USDT) in minor units, BigInt-exact.
// Minor units: BTC = sats (8dp), USDT = micro (6dp), USD/ZMW = cents (2dp).
// Rates are USD value of one MAJOR unit: BTC -> btcUsd, USDT -> usdtUsd,
// USD -> 1, ZMW -> 1/usdZmw. A disclosed spread (bps) is applied by
// reducing the received amount; the default configured spread is 0
// until the CEO sets one — no hidden margin is invented here.
// ---------------------------------------------------------------------------

export type ConvertAsset = "BTC" | "USDT" | "USD" | "ZMW";
export const ASSET_DECIMALS: Record<ConvertAsset, number> = {
  BTC: 8,
  USDT: 6,
  USD: 2,
  ZMW: 2,
};

export interface ConvertRates {
  btcUsd: number;
  usdtUsd: number;
  usdZmw: number;
}

export function usdPerMajor(asset: ConvertAsset, rates: ConvertRates): number {
  switch (asset) {
    case "BTC": return rates.btcUsd;
    case "USDT": return rates.usdtUsd;
    case "USD": return 1;
    case "ZMW": return 1 / rates.usdZmw;
  }
}

export function convertMinor(
  from: ConvertAsset,
  to: ConvertAsset,
  fromMinor: bigint,
  rates: ConvertRates,
  spreadBps = 0,
): { toMinor: bigint; rate: number } {
  if (fromMinor <= 0n) throw new Error("Amount must be greater than zero.");
  for (const [name, value] of Object.entries(rates)) {
    if (!Number.isFinite(value) || value <= 0) {
      throw new Error(`Live rate unavailable (${name}); refusing to guess.`);
    }
  }
  if (!Number.isInteger(spreadBps) || spreadBps < 0 || spreadBps >= 10_000) {
    throw new Error("Invalid spread configuration.");
  }
  // rate = major-to per major-from, before spread (stored on the record).
  const rate = usdPerMajor(from, rates) / usdPerMajor(to, rates);
  // Scale the rate to 1e12 integer precision, then exact BigInt math.
  const scaledRate = BigInt(Math.round(rate * 1e12));
  const numerator =
    fromMinor * scaledRate * 10n ** BigInt(ASSET_DECIMALS[to]) *
    BigInt(10_000 - spreadBps);
  const denominator =
    10n ** BigInt(ASSET_DECIMALS[from]) * 1_000_000_000_000n * 10_000n;
  return { toMinor: numerator / denominator, rate };
}

/** Parse a major-unit amount string into minor units for an asset. */
export function parseAssetAmount(
  asset: ConvertAsset,
  input: string,
): { ok: true; minor: bigint } | { ok: false; error: string } {
  const decimals = ASSET_DECIMALS[asset];
  const trimmed = (input ?? "").trim();
  if (!/^\d+(\.\d+)?$/.test(trimmed)) {
    return { ok: false, error: "Amount must be a plain positive number." };
  }
  const [whole, fraction = ""] = trimmed.split(".");
  if (fraction.length > decimals) {
    return { ok: false, error: `${asset} supports at most ${decimals} decimal places.` };
  }
  const minor =
    BigInt(whole) * 10n ** BigInt(decimals) +
    (fraction ? BigInt(fraction.padEnd(decimals, "0")) : 0n);
  if (minor === 0n) return { ok: false, error: "Amount must be greater than zero." };
  return { ok: true, minor };
}

export function formatAssetMinor(asset: ConvertAsset, minor: bigint): string {
  const decimals = ASSET_DECIMALS[asset];
  const scale = 10n ** BigInt(decimals);
  const negative = minor < 0n;
  const abs = negative ? -minor : minor;
  const whole = (abs / scale).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const fraction = (abs % scale).toString().padStart(decimals, "0").replace(/0+$/, "");
  return `${negative ? "-" : ""}${whole}${fraction ? `.${fraction}` : ""}`;
}

// ---------------------------------------------------------------------------
// Double-entry journal shape. Every USDT balance movement is a journal
// whose lines sum to zero: user lines (available/reserved) against the
// platform contra line. The SQL RPCs enforce the same invariant; this
// builder is the shared specification + test surface.
// ---------------------------------------------------------------------------

export type LedgerAccount =
  | "user_available"
  | "user_reserved"
  | "platform_contra"
  | "platform_revenue";

export interface LedgerLine {
  account: LedgerAccount;
  userId: string | null;
  amountMicro: bigint;
}

export function assertJournalBalanced(lines: LedgerLine[]): void {
  const sum = lines.reduce((acc, l) => acc + l.amountMicro, 0n);
  if (sum !== 0n) throw new Error(`Ledger journal does not balance (sum ${sum}).`);
  if (lines.length < 2) throw new Error("Ledger journal needs at least two lines.");
}

export const journalDepositCredit = (userId: string, micro: bigint): LedgerLine[] => [
  { account: "user_available", userId, amountMicro: micro },
  { account: "platform_contra", userId: null, amountMicro: -micro },
];

export const journalWithdrawReserve = (userId: string, micro: bigint): LedgerLine[] => [
  { account: "user_available", userId, amountMicro: -micro },
  { account: "user_reserved", userId, amountMicro: micro },
];

export const journalWithdrawSettle = (
  userId: string,
  micro: bigint,
  feeMicro: bigint,
): LedgerLine[] => [
  { account: "user_reserved", userId, amountMicro: -(micro + feeMicro) },
  { account: "platform_contra", userId: null, amountMicro: micro },
  ...(feeMicro > 0n
    ? [{ account: "platform_revenue" as const, userId: null, amountMicro: feeMicro }]
    : []),
];

export const journalWithdrawRefund = (userId: string, micro: bigint): LedgerLine[] => [
  { account: "user_reserved", userId, amountMicro: -micro },
  { account: "user_available", userId, amountMicro: micro },
];

// ---------------------------------------------------------------------------
// Account-XPUB validation (2026-12-20 custody/watcher hardening).
// parseXpub() accepts any depth (tests use the BIP32 master vector);
// a CONFIGURED deposit xpub must be the account node m/44'/coin'/acct'
// (depth 3, hardened account index). A master/address-level xpub pasted
// by mistake would silently derive addresses the CEO wallet does not
// show at 0/<index> — refuse it before any address is shown.
// ---------------------------------------------------------------------------

export interface AccountXpubInfo {
  depth: number;
  /** Hardened account index (child number minus 2^31). */
  accountIndex: number;
  /** Internal id: sha256(pubkey||chainCode)[0..8] hex. NOT the BIP32
   *  parent fingerprint; stored on address rows so a sweep signer knows
   *  which seed/xpub generation an address came from after rotation. */
  fingerprintId: string;
}

export function xpubFingerprintId(node: XpubNode): string {
  const data = new Uint8Array(node.publicKey.length + node.chainCode.length);
  data.set(node.publicKey);
  data.set(node.chainCode, node.publicKey.length);
  return toHex(sha256(data).slice(0, 8));
}

export function validateAccountXpub(raw: string): AccountXpubInfo {
  const node = parseXpub(raw); // refuses xprv / garbage / off-curve
  const payload = base58CheckDecode((raw ?? "").replace(/["'\s]/g, ""));
  if (!payload) throw new Error("Invalid xpub.");
  const childNumber =
    ((payload[9] << 24) | (payload[10] << 16) | (payload[11] << 8) | payload[12]) >>> 0;
  if (node.depth !== 3) {
    throw new Error(
      `Deposit xpub must be account-level m/44'/coin'/account' (depth 3); got depth ${node.depth}. Export the account xpub, never the master or an address key.`,
    );
  }
  if (childNumber < 0x80000000) {
    throw new Error("Deposit xpub account index must be hardened (m/44'/coin'/account').");
  }
  if (node.chainCode.every((b) => b === 0)) {
    throw new Error("Invalid xpub: zero chain code.");
  }
  return {
    depth: node.depth,
    accountIndex: childNumber - 0x80000000,
    fingerprintId: xpubFingerprintId(node),
  };
}

/** True only for a usable account xpub; never throws, never leaks why. */
export function isUsableAccountXpub(raw: string | null | undefined): boolean {
  if (!raw || !raw.trim()) return false;
  try {
    validateAccountXpub(raw);
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Stablecoin registry beyond custodial USDT. STATUS IS THE CONTRACT:
//   live_watch  — watcher credits it today (USDT on the 6 chains above)
//   gated       — watcher/pool/withdraw loop built (USDC EVM, stream
//                 B 2026-12-20) but the per-asset custodial flag is
//                 OFF; nothing is credited or offered until the CEO
//                 enables it with XPUB + float in place
//   planned     — same EVM deposit address can receive it; needs the
//                 asset column + watcher contract loop + separate pool
//                 accounting before any UI may offer it
//   blocked     — no watch-only derivation exists (Solana, see below)
//   unsupported — issuer discontinued it (USDC on Tron, Circle 2024-02)
// Nothing here enables anything; flags stay off until CEO inputs land.
// ---------------------------------------------------------------------------

export type StablecoinAsset = "USDT" | "USDC";
export type StablecoinStatus = "live_watch" | "gated" | "planned" | "blocked" | "unsupported";

export interface StablecoinDeployment {
  asset: StablecoinAsset;
  chain: string; // UsdtChainId, or "solana"
  contract: string | null;
  decimals: number;
  deployment: string;
  status: StablecoinStatus;
  note: string;
}

export const STABLECOIN_DEPLOYMENTS: StablecoinDeployment[] = [
  ...USDT_CHAINS.map((c): StablecoinDeployment => ({
    asset: "USDT",
    chain: c.id,
    contract: c.contract,
    decimals: c.decimals,
    deployment: c.deployment,
    status: "live_watch",
    note: "Credited by usdt-watcher once deposits are enabled.",
  })),
  // USDC EVM contracts already in repo src/lib/web3/wagmiConfig.ts
  // (non-custodial surface); decimals 6 except Binance-Peg BSC 18.
  { asset: "USDC", chain: "ethereum", contract: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", decimals: 6, deployment: "Circle native USDC", status: "gated", note: "Same deposit address; watcher/pool built, usdc_deposits_enabled flag off." },
  { asset: "USDC", chain: "base", contract: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", decimals: 6, deployment: "Circle native USDC", status: "gated", note: "Same deposit address; watcher/pool built, usdc_deposits_enabled flag off." },
  { asset: "USDC", chain: "polygon", contract: "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359", decimals: 6, deployment: "Circle native USDC (PoS)", status: "gated", note: "Same deposit address; watcher/pool built, usdc_deposits_enabled flag off." },
  { asset: "USDC", chain: "arbitrum", contract: "0xaf88d065e77c8cC2239327C5EDb3A432268e5831", decimals: 6, deployment: "Circle native USDC", status: "gated", note: "Same deposit address; watcher/pool built, usdc_deposits_enabled flag off." },
  { asset: "USDC", chain: "bsc", contract: "0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d", decimals: 18, deployment: "Binance-Peg USDC (Binance-issued, not Circle)", status: "gated", note: "18 decimals; label honestly, never as Circle USDC. Flag off." },
  { asset: "USDC", chain: "tron", contract: null, decimals: 6, deployment: "Discontinued by Circle 2024-02-21", status: "unsupported", note: "No issuer-supported USDC on Tron; never offer it." },
  // Solana: ed25519 SLIP-0010 derivation is hardened-only, so there is
  // NO watch-only xpub -> per-user address derivation. Options are a
  // signing service/MPC generating keys, or one treasury address +
  // reference/memo attribution. Neither is built; do not fake it.
  { asset: "USDT", chain: "solana", contract: "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", decimals: 6, deployment: "Tether SPL mint", status: "blocked", note: "No watch-only derivation (ed25519 hardened-only); needs MPC/signer or treasury+memo design." },
  { asset: "USDC", chain: "solana", contract: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", decimals: 6, deployment: "Circle SPL mint", status: "blocked", note: "No watch-only derivation (ed25519 hardened-only); needs MPC/signer or treasury+memo design." },
];

// ---------------------------------------------------------------------------
// Confirmation / reorg policy (pure).
// Base/Arbitrum/Polygon thresholds are time proxies, not L1 finality:
// a sequencer/checkpoint reorg deeper than the threshold is handled by
// the credited-reorg alert path, never by silent auto-debit.
// ---------------------------------------------------------------------------

/** Large deposits wait longer: >=10k USDT double, >=100k quadruple. */
export function effectiveRequiredConfirmations(
  chain: UsdtChain,
  amountMicro: bigint,
): number {
  const base = chain.requiredConfirmations;
  if (amountMicro >= 100_000_000_000n) return base * 4;
  if (amountMicro >= 10_000_000_000n) return base * 2;
  return base;
}

export type DepositObservationAction =
  | "credit"
  | "wait"
  | "mark_reorged"
  | "alert_credited_reorg"
  | "ignore_terminal";

export function classifyDepositObservation(input: {
  status: string;
  /** Tx/log still present in the canonical chain. */
  canonical: boolean;
  confirmations: number;
  requiredConfirmations: number;
}): DepositObservationAction {
  if (input.status === "credited") {
    return input.canonical ? "ignore_terminal" : "alert_credited_reorg";
  }
  if (input.status === "below_minimum" || input.status === "ignored" ||
      input.status === "reorged") {
    // A reorged deposit that reappears canonically is re-recorded by the
    // watcher as a fresh observation only via explicit re-check; the
    // classifier never resurrects terminal rows on its own.
    return input.canonical && input.status === "reorged" ? "wait" : "ignore_terminal";
  }
  if (!input.canonical) return "mark_reorged";
  return input.confirmations >= input.requiredConfirmations ? "credit" : "wait";
}

/** Canonical tx-hash form for the (chain, asset, tx, log) unique key. */
export function normalizeTxHash(family: "evm" | "tron", txHash: string): string {
  const h = (txHash ?? "").trim().toLowerCase();
  return family === "evm" && !h.startsWith("0x") ? `0x${h}` : h.replace(/^0x/, family === "tron" ? "" : "0x");
}

/**
 * TronGrid TRC-20 rows carry no log index and one tx can contain
 * several transfers to the same address. Assign a deterministic index
 * per tx (sorted by from/amount; identical duplicates are
 * interchangeable) so rescans are idempotent and multi-transfer txs
 * are not collapsed into one credit.
 */
export function assignTronLogIndexes<T extends {
  txHash: string; from: string; baseUnits: bigint;
}>(transfers: T[]): Array<T & { logIndex: number }> {
  const byTx = new Map<string, T[]>();
  for (const t of transfers) {
    const key = normalizeTxHash("tron", t.txHash);
    byTx.set(key, [...(byTx.get(key) ?? []), t]);
  }
  const out: Array<T & { logIndex: number }> = [];
  for (const rows of byTx.values()) {
    [...rows]
      .sort((a, b) =>
        a.from.localeCompare(b.from) ||
        (a.baseUnits < b.baseUnits ? -1 : a.baseUnits > b.baseUnits ? 1 : 0))
      .forEach((row, i) => out.push({ ...row, logIndex: i }));
  }
  return out;
}

// ---------------------------------------------------------------------------
// Sweep + gas-float planning (pure; signing stays offline/CEO).
// A sweep moves one deposit address -> hot (or hot -> cold). It costs
// native gas on that chain (TRX energy/bandwidth on Tron). Never sweep
// when gas would eat a material share of the amount; batch dust until
// it clears the threshold instead of stranding it silently.
// ---------------------------------------------------------------------------

export interface SweepCandidate {
  address: string;
  balanceMicro: bigint;
}

export interface SweepPlan {
  sweep: SweepCandidate[];
  defer: Array<SweepCandidate & { reason: string }>;
  totalSweepMicro: bigint;
}

export function planSweeps(input: {
  candidates: SweepCandidate[];
  /** Minimum balance worth sweeping, micro stablecoin. */
  minSweepMicro: bigint;
  /** Estimated gas cost of one sweep, in micro stablecoin equivalent. */
  gasCostMicroEquiv: bigint;
  /** Gas may be at most 1/N of the swept amount (default 20 = 5%). */
  maxGasShareDenominator?: number;
  maxSweepsPerBatch?: number;
}): SweepPlan {
  const denom = BigInt(input.maxGasShareDenominator ?? 20);
  const gasFloor = input.gasCostMicroEquiv * denom;
  const threshold = input.minSweepMicro > gasFloor ? input.minSweepMicro : gasFloor;
  const sorted = [...input.candidates]
    .filter((c) => c.balanceMicro > 0n)
    .sort((a, b) => (a.balanceMicro > b.balanceMicro ? -1 : 1));
  const sweep: SweepCandidate[] = [];
  const defer: SweepPlan["defer"] = [];
  for (const c of sorted) {
    if (c.balanceMicro < threshold) {
      defer.push({ ...c, reason: `below sweep threshold ${threshold} micro (min/gas-share)` });
    } else if (input.maxSweepsPerBatch && sweep.length >= input.maxSweepsPerBatch) {
      defer.push({ ...c, reason: "batch cap; next sweep run" });
    } else {
      sweep.push(c);
    }
  }
  return {
    sweep,
    defer,
    totalSweepMicro: sweep.reduce((a, c) => a + c.balanceMicro, 0n),
  };
}

export interface GasFloatStatus {
  /** Native base units available after reservations. */
  availableNative: bigint;
  sweepsAffordable: number;
  lowWater: boolean;
  /** Native base units to top up to reach low-water + planned sweeps. */
  topUpNative: bigint;
}

export function gasFloatStatus(input: {
  observedNative: bigint;
  reservedNative: bigint;
  lowWaterNative: bigint;
  perSweepGasNative: bigint;
  plannedSweeps: number;
}): GasFloatStatus {
  const available = input.observedNative > input.reservedNative
    ? input.observedNative - input.reservedNative
    : 0n;
  const per = input.perSweepGasNative;
  const sweepsAffordable = per > 0n ? Number(available / per) : 0;
  const needed = input.lowWaterNative + per * BigInt(Math.max(input.plannedSweeps, 0));
  return {
    availableNative: available,
    sweepsAffordable,
    lowWater: available < input.lowWaterNative,
    topUpNative: needed > available ? needed - available : 0n,
  };
}

/** Hot-wallet target check: excess above target belongs in cold. */
export function hotColdSplit(input: {
  hotMicro: bigint;
  hotTargetMicro: bigint;
  pendingWithdrawMicro: bigint;
}): { moveToColdMicro: bigint; refillFromColdMicro: bigint } {
  const needed = input.hotTargetMicro + input.pendingWithdrawMicro;
  return {
    moveToColdMicro: input.hotMicro > needed ? input.hotMicro - needed : 0n,
    refillFromColdMicro: needed > input.hotMicro ? needed - input.hotMicro : 0n,
  };
}
