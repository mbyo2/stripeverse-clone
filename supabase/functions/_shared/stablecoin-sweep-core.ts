// stablecoin-sweep-core: pure core for the USDC EVM watcher/withdraw
// loop and the unsigned sweep / offline-sign queue (2026-12-20,
// stream B). Dependency-free so vitest imports it directly.
//
// SECURITY MODEL — read before touching:
//   * NO private key, seed or signing happens here or anywhere on the
//     server. This module builds UNSIGNED EVM transactions (ERC-20
//     transfer calldata + RLP) for the CEO to sign OFFLINE
//     (hardware wallet / air-gapped signer). The server only ever
//     records the broadcast tx hash and verifies the transfer
//     on-chain before settling the ledger.
//   * USDC is EVM-only here. USDC on Tron is UNSUPPORTED (Circle
//     discontinued minting 2024-02-21): a Tron address / Tron chain
//     for USDC is refused by name, and the legacy Tron USDC contract
//     is never watched or credited. Solana stays blocked (no
//     watch-only derivation).
//   * Decimals come from the registry per (asset, chain): BSC
//     Binance-Peg USDT *and* USDC are 18dp, everything else 6dp.
//     Amounts in the ledger are integer micro (6dp) for both assets.
//   * Custodial flags stay OFF (stable_config.usdc_*_enabled default
//     false); nothing here enables anything.

import {
  baseUnitsToMicro,
  classifyDestination,
  isValidEvmAddress,
  keccak256,
  microToBaseUnits,
  sha256,
  STABLECOIN_DEPLOYMENTS,
  usdtChain,
  type DestinationVerdict,
  type StablecoinAsset,
  type StablecoinDeployment,
  type UsdtChain,
} from "./usdt-core.ts";

export type { StablecoinAsset };

// ---------------------------------------------------------------------------
// Registry view: one (asset, chain) deployment as a chain object the
// watcher/withdraw code can consume exactly like a USDT chain.
// ---------------------------------------------------------------------------

export function stablecoinDeployment(
  asset: string,
  chainId: string,
): StablecoinDeployment | undefined {
  return STABLECOIN_DEPLOYMENTS.find(
    (d) => d.asset === asset && d.chain === chainId,
  );
}

export type StableChainView =
  | { ok: true; chain: UsdtChain; deployment: StablecoinDeployment }
  | { ok: false; error: string };

/**
 * Resolve (asset, chain) to a watchable chain view, or a named refusal.
 * USDC/Tron and anything/Solana refuse by name — never silently map to
 * another network or asset.
 */
export function stableChainView(asset: string, chainId: string): StableChainView {
  const a = (asset ?? "").trim().toUpperCase();
  const c = (chainId ?? "").trim().toLowerCase();
  if (a !== "USDT" && a !== "USDC") {
    return { ok: false, error: `Unknown stablecoin asset "${asset}".` };
  }
  if (c === "solana") {
    return {
      ok: false,
      error:
        `${a} on Solana is not supported yet: there is no watch-only address derivation for Solana, so deposits cannot be attributed safely.`,
    };
  }
  if (a === "USDC" && c === "tron") {
    return {
      ok: false,
      error:
        "USDC on Tron (TRC-20) is not supported: Circle discontinued USDC minting on Tron on 21 February 2024. Use USDC on an EVM network (Ethereum, Base, Polygon, Arbitrum or BNB Smart Chain), or USDT on Tron.",
    };
  }
  const base = usdtChain(c);
  const deployment = stablecoinDeployment(a, c);
  if (!base || !deployment || !deployment.contract) {
    return { ok: false, error: `Unknown network "${chainId}" for ${a}.` };
  }
  if (deployment.status === "unsupported" || deployment.status === "blocked") {
    return {
      ok: false,
      error: `${a} on ${base.label} is ${deployment.status}: ${deployment.note}`,
    };
  }
  return {
    ok: true,
    deployment,
    chain: {
      ...base,
      contract: deployment.contract,
      decimals: deployment.decimals,
      deployment: deployment.deployment,
    },
  };
}

/** EVM chains USDC can be watched/withdrawn on (registry order). */
export const USDC_EVM_CHAIN_IDS = [
  "ethereum",
  "base",
  "polygon",
  "arbitrum",
  "bsc",
] as const;

// ---------------------------------------------------------------------------
// Destination classification per asset (wrong-network named errors).
// ---------------------------------------------------------------------------

export function classifyStableDestination(
  asset: string,
  chainId: string,
  address: string,
): DestinationVerdict {
  const view = stableChainView(asset, chainId);
  if (!view.ok) return { ok: false, error: view.error };
  const a = (asset ?? "").trim().toUpperCase();
  const addr = (address ?? "").trim();
  // A Tron address pasted for an EVM stablecoin: name both networks.
  if (view.chain.family === "evm" && /^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(addr)) {
    return {
      ok: false,
      error: a === "USDC"
        ? `That is a Tron (TRC-20) address, but ${view.chain.label} is selected. USDC on Tron is not supported (Circle discontinued it in February 2024) — paste an EVM 0x… address for ${view.chain.label}, or withdraw USDT on Tron instead.`
        : `That is a Tron (TRC-20) address, but ${view.chain.label} is selected. Select Tron (TRC-20), or paste an EVM 0x… address for ${view.chain.label}.`,
    };
  }
  const verdict = classifyDestination(view.chain, addr);
  if (!verdict.ok && verdict.error) {
    // classifyDestination copy says USDT; rebrand for the asset.
    return { ok: false, error: verdict.error.replaceAll("USDT", a) };
  }
  return verdict;
}

/**
 * Send-safety destination, asset+chain scoped: an allowlist entry or
 * step-up authorization for USDT/Ethereum can never be spent on
 * USDC/Ethereum or USDT/BSC. Must match the SQL trigger in migration
 * 20261299 exactly: '<asset-lower>:<chain>:<address>' (EVM lowercased,
 * Tron case-preserved).
 */
export function stableSafetyDestination(
  asset: string,
  chainId: string,
  address: string,
): string {
  const a = (address ?? "").trim();
  return `${asset.trim().toLowerCase()}:${chainId}:${
    chainId === "tron" ? a : a.toLowerCase()
  }`;
}

// ---------------------------------------------------------------------------
// ERC-20 transfer calldata + unsigned transaction building (RLP).
// ---------------------------------------------------------------------------

const toHex = (bytes: Uint8Array) =>
  [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.replace(/^0x/, "");
  if (clean.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(clean)) {
    throw new Error("Invalid hex.");
  }
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function bigintToBytes(value: bigint): Uint8Array {
  if (value < 0n) throw new Error("Negative value cannot be RLP-encoded.");
  if (value === 0n) return new Uint8Array(0);
  let hex = value.toString(16);
  if (hex.length % 2) hex = "0" + hex;
  return hexToBytes(hex);
}

/** RLP encode a byte string, bigint, or nested list thereof. */
export function rlpEncode(
  value: Uint8Array | bigint | Array<Uint8Array | bigint | unknown[]>,
): Uint8Array {
  if (Array.isArray(value)) {
    const payload = concatBytes(
      value.map((v) => rlpEncode(v as Uint8Array | bigint | unknown[])),
    );
    return concatBytes([rlpLength(payload.length, 0xc0), payload]);
  }
  const bytes = typeof value === "bigint" ? bigintToBytes(value) : value;
  if (bytes.length === 1 && bytes[0] < 0x80) return bytes;
  return concatBytes([rlpLength(bytes.length, 0x80), bytes]);
}

function rlpLength(length: number, offset: number): Uint8Array {
  if (length < 56) return new Uint8Array([offset + length]);
  const lenBytes = bigintToBytes(BigInt(length));
  return concatBytes([new Uint8Array([offset + 55 + lenBytes.length]), lenBytes]);
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

/** ERC-20 transfer(address,uint256) calldata. */
export function erc20TransferCalldata(
  toAddress: string,
  amountBaseUnits: bigint,
): string {
  if (!isValidEvmAddress(toAddress)) {
    throw new Error("Transfer destination is not a valid EVM address.");
  }
  if (amountBaseUnits <= 0n) throw new Error("Transfer amount must be positive.");
  const to = toAddress.trim().toLowerCase().replace(/^0x/, "").padStart(64, "0");
  const amount = amountBaseUnits.toString(16).padStart(64, "0");
  if (amount.length > 64) throw new Error("Transfer amount exceeds uint256.");
  return `0xa9059cbb${to}${amount}`;
}

export interface UnsignedEvmTx {
  asset: StablecoinAsset;
  chainId: string;
  evmChainId: number;
  /** Token contract the tx calls. */
  contract: string;
  fromAddress: string;
  toAddress: string;
  amountMicro: string;
  amountBaseUnits: string;
  decimals: number;
  nonce: number;
  gasLimit: string;
  /** EIP-1559 fields (type 2) or legacy gasPrice; exactly one shape. */
  txType: "eip1559" | "legacy";
  maxFeePerGasWei: string | null;
  maxPriorityFeePerGasWei: string | null;
  gasPriceWei: string | null;
  /** ERC-20 transfer calldata. */
  data: string;
  /** Serialized unsigned tx (type2: 0x02||rlp; legacy: EIP-155 rlp). */
  unsignedTxHex: string;
  /** keccak256(unsignedTxHex) — what the offline signer signs. */
  signingHash: string;
  /** sha256 of the canonical field string; binds queue row to payload. */
  fingerprint: string;
  /** Worst-case native gas cost: gasLimit * fee cap, in wei. */
  maxGasCostWei: string;
}

/** Canonical, deterministic string the fingerprint commits to. */
export function unsignedTxCanonical(tx: Omit<UnsignedEvmTx, "fingerprint">): string {
  return [
    "bmaglass-unsigned-v1",
    tx.asset,
    tx.chainId,
    String(tx.evmChainId),
    tx.contract.toLowerCase(),
    tx.fromAddress.toLowerCase(),
    tx.toAddress.toLowerCase(),
    tx.amountMicro,
    tx.amountBaseUnits,
    String(tx.decimals),
    String(tx.nonce),
    tx.gasLimit,
    tx.txType,
    tx.maxFeePerGasWei ?? "",
    tx.maxPriorityFeePerGasWei ?? "",
    tx.gasPriceWei ?? "",
    tx.data.toLowerCase(),
    tx.unsignedTxHex.toLowerCase(),
    tx.signingHash.toLowerCase(),
  ].join("|");
}

export function unsignedTxFingerprint(
  tx: Omit<UnsignedEvmTx, "fingerprint">,
): string {
  return toHex(sha256(new TextEncoder().encode(unsignedTxCanonical(tx))));
}

/**
 * Build an unsigned ERC-20 transfer tx for offline signing. EVM only
 * (Tron signing is a different format and is refused, not faked).
 * BSC uses legacy txs (its fee market is gasPrice-based); the other
 * EVM chains use EIP-1559 type-2.
 */
export function buildUnsignedTransferTx(input: {
  asset: StablecoinAsset;
  chainId: string;
  fromAddress: string;
  toAddress: string;
  amountMicro: bigint;
  nonce: number;
  gasLimit: bigint;
  maxFeePerGasWei?: bigint;
  maxPriorityFeePerGasWei?: bigint;
  gasPriceWei?: bigint;
}): UnsignedEvmTx {
  const view = stableChainView(input.asset, input.chainId);
  if (!view.ok) throw new Error(view.error);
  const { chain, deployment } = view;
  if (chain.family !== "evm" || chain.evmChainId === null) {
    throw new Error(
      "Unsigned transaction building is EVM-only; Tron transfers are signed with Tron tooling, not this builder.",
    );
  }
  if (!isValidEvmAddress(input.fromAddress)) {
    throw new Error("Source address is not a valid EVM address.");
  }
  const verdict = classifyStableDestination(
    input.asset,
    input.chainId,
    input.toAddress,
  );
  if (!verdict.ok) throw new Error(verdict.error);
  if (input.fromAddress.toLowerCase() === input.toAddress.toLowerCase()) {
    throw new Error("Source and destination are the same address; refusing a no-op transfer.");
  }
  if (input.amountMicro <= 0n) throw new Error("Amount must be greater than zero.");
  if (!Number.isInteger(input.nonce) || input.nonce < 0) {
    throw new Error("Nonce must be a non-negative integer.");
  }
  if (input.gasLimit <= 0n) throw new Error("Gas limit must be positive.");

  const amountBaseUnits = microToBaseUnits(input.amountMicro, deployment.decimals);
  // Exactness: micro -> base must round-trip (18dp BSC scales up,
  // 6dp is identity; a future <6dp deployment would lose dust).
  if (baseUnitsToMicro(amountBaseUnits, deployment.decimals) !== input.amountMicro) {
    throw new Error("Amount cannot be represented exactly at this deployment's decimals.");
  }
  const data = erc20TransferCalldata(input.toAddress, amountBaseUnits);
  const toBytes = hexToBytes(chain.contract);
  const dataBytes = hexToBytes(data);

  const legacy = input.chainId === "bsc";
  let unsignedTxHex: string;
  let maxGasCostWei: bigint;
  if (legacy) {
    const gasPrice = input.gasPriceWei;
    if (!gasPrice || gasPrice <= 0n) {
      throw new Error("BSC legacy transaction needs a positive gasPrice.");
    }
    // EIP-155 signing payload: rlp([nonce, gasPrice, gasLimit, to,
    // value, data, chainId, 0, 0]).
    unsignedTxHex = "0x" + toHex(rlpEncode([
      BigInt(input.nonce), gasPrice, input.gasLimit, toBytes, 0n,
      dataBytes, BigInt(chain.evmChainId), 0n, 0n,
    ]));
    maxGasCostWei = input.gasLimit * gasPrice;
  } else {
    const maxFee = input.maxFeePerGasWei;
    const maxPriority = input.maxPriorityFeePerGasWei;
    if (!maxFee || maxFee <= 0n) {
      throw new Error("EIP-1559 transaction needs a positive maxFeePerGas.");
    }
    if (maxPriority === undefined || maxPriority < 0n) {
      throw new Error("EIP-1559 transaction needs a maxPriorityFeePerGas.");
    }
    if (maxPriority > maxFee) {
      throw new Error("maxPriorityFeePerGas cannot exceed maxFeePerGas.");
    }
    unsignedTxHex = "0x02" + toHex(rlpEncode([
      BigInt(chain.evmChainId), BigInt(input.nonce), maxPriority, maxFee,
      input.gasLimit, toBytes, 0n, dataBytes, [],
    ]));
    maxGasCostWei = input.gasLimit * maxFee;
  }

  const partial: Omit<UnsignedEvmTx, "fingerprint"> = {
    asset: input.asset,
    chainId: input.chainId,
    evmChainId: chain.evmChainId,
    contract: chain.contract,
    fromAddress: input.fromAddress,
    toAddress: input.toAddress,
    amountMicro: input.amountMicro.toString(),
    amountBaseUnits: amountBaseUnits.toString(),
    decimals: deployment.decimals,
    nonce: input.nonce,
    gasLimit: input.gasLimit.toString(),
    txType: legacy ? "legacy" : "eip1559",
    maxFeePerGasWei: legacy ? null : input.maxFeePerGasWei!.toString(),
    maxPriorityFeePerGasWei: legacy
      ? null
      : input.maxPriorityFeePerGasWei!.toString(),
    gasPriceWei: legacy ? input.gasPriceWei!.toString() : null,
    data,
    unsignedTxHex,
    signingHash: "0x" + toHex(keccak256(hexToBytes(unsignedTxHex))),
    maxGasCostWei: maxGasCostWei.toString(),
  };
  return { ...partial, fingerprint: unsignedTxFingerprint(partial) };
}

// ---------------------------------------------------------------------------
// Gas estimation / refusal. An ERC-20 transfer is 45k-100k gas on
// every chain here; an estimate outside sane bounds means the RPC,
// contract or destination is wrong — refuse, never pad blindly.
// ---------------------------------------------------------------------------

export const ERC20_TRANSFER_GAS_CEILING = 300_000n;
export const ERC20_TRANSFER_GAS_FLOOR = 21_000n;

export interface GasAssessment {
  ok: boolean;
  /** Buffered gas limit to put in the unsigned tx. */
  gasLimit: bigint;
  /** Worst-case native cost at the fee cap, wei. */
  maxGasCostWei: bigint;
  refusals: string[];
}

export function assessGas(input: {
  /** eth_estimateGas result for the exact transfer. */
  estimateGas: bigint;
  /** Fee cap per gas (maxFeePerGas, or legacy gasPrice), wei. */
  feeCapWei: bigint;
  /** Native balance of the source address, wei; null = unreachable. */
  nativeBalanceWei: bigint | null;
  amountMicro: bigint;
  /** Native asset USD price, when known, for the gas-share check. */
  nativeUsdPrice?: number | null;
  /** Gas may be at most 1/N of the amount (default 20 = 5%). */
  maxGasShareDenominator?: number;
  /** Safety buffer over the estimate, percent (default 20). */
  bufferPercent?: number;
}): GasAssessment {
  const refusals: string[] = [];
  const buffer = BigInt(input.bufferPercent ?? 20);
  let gasLimit = input.estimateGas + (input.estimateGas * buffer) / 100n;
  if (input.estimateGas <= 0n) {
    refusals.push("Gas estimation returned zero; refusing to build the transaction.");
    gasLimit = 0n;
  } else if (input.estimateGas < ERC20_TRANSFER_GAS_FLOOR) {
    refusals.push(
      `Gas estimate ${input.estimateGas} is below the 21000 floor for any transaction; the RPC answer cannot be trusted.`,
    );
  } else if (gasLimit > ERC20_TRANSFER_GAS_CEILING) {
    refusals.push(
      `Gas estimate ${input.estimateGas} (buffered ${gasLimit}) exceeds the ${ERC20_TRANSFER_GAS_CEILING} ceiling for an ERC-20 transfer; check the contract and destination before signing anything.`,
    );
  }
  if (input.feeCapWei <= 0n) {
    refusals.push("Fee cap is zero; refusing to build a transaction that can never be mined.");
  }
  const maxGasCostWei = gasLimit * (input.feeCapWei > 0n ? input.feeCapWei : 0n);
  if (input.nativeBalanceWei === null) {
    refusals.push(
      "Native gas balance could not be read; refusing to queue a sweep that may not be able to pay gas.",
    );
  } else if (input.nativeBalanceWei < maxGasCostWei) {
    refusals.push(
      `Source holds ${input.nativeBalanceWei} wei of native gas but the worst-case cost is ${maxGasCostWei} wei; fund gas first.`,
    );
  }
  if (input.nativeUsdPrice && input.nativeUsdPrice > 0 && maxGasCostWei > 0n) {
    const gasUsdMicro = Number(maxGasCostWei) / 1e18 * input.nativeUsdPrice * 1e6;
    const denom = input.maxGasShareDenominator ?? 20;
    if (gasUsdMicro * denom > Number(input.amountMicro)) {
      refusals.push(
        `Worst-case gas (~$${(gasUsdMicro / 1e6).toFixed(2)}) exceeds 1/${denom} of the amount; defer this sweep until the balance is larger or gas is cheaper.`,
      );
    }
  }
  return { ok: refusals.length === 0, gasLimit, maxGasCostWei, refusals };
}

// ---------------------------------------------------------------------------
// Hot/cold route discipline + queue state machine (mirrors SQL).
// ---------------------------------------------------------------------------

export type SweepKind =
  | "deposit_to_hot"
  | "hot_to_cold"
  | "cold_to_hot"
  | "withdrawal";

export function validateSweepRoute(input: {
  kind: SweepKind;
  fromAddress: string;
  toAddress: string;
  hotAddress: string | null;
  coldAddress: string | null;
}): DestinationVerdict {
  const eq = (a: string, b: string | null) =>
    !!b && a.toLowerCase() === b.toLowerCase();
  const { kind, fromAddress, toAddress, hotAddress, coldAddress } = input;
  if (fromAddress.toLowerCase() === toAddress.toLowerCase()) {
    return { ok: false, error: "Sweep source and destination are the same address." };
  }
  switch (kind) {
    case "deposit_to_hot":
      if (!hotAddress) return { ok: false, error: "No hot wallet is configured for this chain; set it before sweeping." };
      if (!eq(toAddress, hotAddress)) return { ok: false, error: "Deposit sweeps must land in the configured hot wallet, nowhere else." };
      if (eq(fromAddress, hotAddress) || eq(fromAddress, coldAddress)) {
        return { ok: false, error: "Deposit sweep source is the hot/cold wallet itself; use hot_to_cold or cold_to_hot instead." };
      }
      return { ok: true };
    case "hot_to_cold":
      if (!hotAddress || !coldAddress) return { ok: false, error: "Hot and cold wallets must both be configured before moving funds to cold." };
      if (!eq(fromAddress, hotAddress)) return { ok: false, error: "hot_to_cold must originate from the configured hot wallet." };
      if (!eq(toAddress, coldAddress)) return { ok: false, error: "hot_to_cold must land in the configured cold wallet, nowhere else." };
      return { ok: true };
    case "cold_to_hot":
      if (!hotAddress || !coldAddress) return { ok: false, error: "Hot and cold wallets must both be configured before refilling hot." };
      if (!eq(fromAddress, coldAddress)) return { ok: false, error: "cold_to_hot must originate from the configured cold wallet." };
      if (!eq(toAddress, hotAddress)) return { ok: false, error: "cold_to_hot must land in the configured hot wallet, nowhere else." };
      return { ok: true };
    case "withdrawal":
      if (!hotAddress) return { ok: false, error: "No hot wallet is configured for this chain; withdrawals are paid from hot." };
      if (!eq(fromAddress, hotAddress)) return { ok: false, error: "Withdrawal transactions must originate from the configured hot wallet." };
      if (eq(toAddress, hotAddress) || eq(toAddress, coldAddress)) {
        return { ok: false, error: "Withdrawal destination is a platform wallet; refusing." };
      }
      return { ok: true };
  }
}

export type SweepStatus =
  | "planned"
  | "approved"
  | "awaiting_signature"
  | "broadcast"
  | "confirmed"
  | "failed"
  | "cancelled"
  | "expired"
  // Legacy rows from migration 20261294.
  | "gas_funded";

export type SweepAction =
  | "approve"
  | "attach_unsigned"
  | "record_broadcast"
  | "settle"
  | "fail"
  | "cancel"
  | "expire";

/**
 * Offline-sign queue transitions. The order is the security property:
 * admin approve -> unsigned tx attached -> CEO signs offline ->
 * broadcast hash recorded -> on-chain verify -> settle. No skipping
 * approval, no settling an unverified hash, terminal states final.
 */
export const SWEEP_TRANSITIONS: Record<SweepAction, SweepStatus[]> = {
  approve: ["planned"],
  attach_unsigned: ["approved"],
  record_broadcast: ["awaiting_signature"],
  settle: ["broadcast"],
  fail: ["planned", "approved", "awaiting_signature", "broadcast"],
  cancel: ["planned", "approved", "awaiting_signature"],
  expire: ["approved", "awaiting_signature"],
};

export function canSweepTransition(
  status: string,
  action: SweepAction,
): boolean {
  return (SWEEP_TRANSITIONS[action] as string[]).includes(status);
}

/** Unsigned txs go stale (nonce/fee market moves); default 24h. */
export function unsignedTxExpired(
  builtAtMs: number,
  nowMs: number,
  ttlMs = 24 * 60 * 60 * 1000,
): boolean {
  return nowMs - builtAtMs > ttlMs;
}

// ---------------------------------------------------------------------------
// On-chain verification of a broadcast hash (settle gate).
// ---------------------------------------------------------------------------

export interface ObservedTransfer {
  from: string;
  to: string;
  baseUnits: bigint;
}

/**
 * Exact match: the receipt must contain a transfer of the exact base
 * units from the exact source to the exact destination on the asset's
 * contract (contract filtering happens in the RPC reader). A
 * micro-equal but base-different BSC amount (extra dust) does NOT
 * settle a queue row built for an exact amount.
 */
export function verifyTransferMatch(input: {
  transfers: ObservedTransfer[];
  fromAddress: string;
  toAddress: string;
  amountBaseUnits: bigint;
}): { matched: boolean; reason: string } {
  const from = input.fromAddress.toLowerCase();
  const to = input.toAddress.toLowerCase();
  const exact = input.transfers.some(
    (t) =>
      t.from.toLowerCase() === from &&
      t.to.toLowerCase() === to &&
      t.baseUnits === input.amountBaseUnits,
  );
  if (exact) return { matched: true, reason: "exact transfer found in receipt" };
  const sameParties = input.transfers.filter(
    (t) => t.from.toLowerCase() === from && t.to.toLowerCase() === to,
  );
  if (sameParties.length) {
    return {
      matched: false,
      reason: `transfer between the right addresses has amount ${sameParties[0].baseUnits} base units, expected ${input.amountBaseUnits}`,
    };
  }
  return {
    matched: false,
    reason: "no transfer between the expected addresses in this transaction",
  };
}
