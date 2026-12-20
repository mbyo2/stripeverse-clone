// Stablecoin custody/watcher hardening (2026-12-20, stream A):
// account-XPUB validation, reorg classification, Tron multi-transfer
// idempotency, sweep/gas-float planning, registry honesty (USDC
// gated (watcher built, flag off), Solana blocked, Tron USDC
// unsupported). Pure core only —
// no network, no secrets, custodial flags untouched.

import { describe, expect, it } from "vitest";
import {
  assignTronLogIndexes,
  base58CheckDecode,
  base58CheckEncode,
  classifyDepositObservation,
  effectiveRequiredConfirmations,
  gasFloatStatus,
  hotColdSplit,
  isUsableAccountXpub,
  normalizeTxHash,
  planSweeps,
  STABLECOIN_DEPLOYMENTS,
  usdtChain,
  validateAccountXpub,
} from "../../supabase/functions/_shared/usdt-core";

// BIP32 test vector 1 master xpub (public test data).
const TV1_XPUB =
  "xpub661MyMwAqRbcFtXgS5sYJABqqG9YLmC4Q1Rdap9gSE8NqtwybGhePY2gZ29ESFjqJoCu1Rupje8YtGqsefD265TMg7usUDFdp6W1EGMcet8";

// Synthetic account-level xpub: TV1 payload with depth/child-number
// rewritten to m/44'/60'/0' shape. (Real hardened derivation needs
// the private key — exactly why the server only ever sees the xpub.)
const synthXpub = (depth: number, childNumber: number, tweak = 0) => {
  const payload = base58CheckDecode(TV1_XPUB)!;
  const out = new Uint8Array(payload);
  out[4] = depth;
  new DataView(out.buffer).setUint32(9, childNumber);
  if (tweak) out[20] ^= tweak; // chain-code tweak = different account
  return base58CheckEncode(out);
};
const accountXpub = () => synthXpub(3, 0x80000000);

describe("account xpub validation", () => {
  it("accepts a depth-3 hardened account xpub", () => {
    const info = validateAccountXpub(accountXpub());
    expect(info.depth).toBe(3);
    expect(info.accountIndex).toBe(0);
    expect(info.fingerprintId).toMatch(/^[0-9a-f]{16}$/);
    expect(isUsableAccountXpub(accountXpub())).toBe(true);
  });

  it("refuses master (depth 0) and address-level keys", () => {
    expect(() => validateAccountXpub(TV1_XPUB)).toThrow(/depth 3/);
    const addressLevel = synthXpub(5, 0);
    expect(() => validateAccountXpub(addressLevel)).toThrow(/depth 3/);
    expect(isUsableAccountXpub(TV1_XPUB)).toBe(false);
  });

  it("refuses xprv, garbage, empty — configured means usable", () => {
    expect(isUsableAccountXpub("xprv" + "1".repeat(107))).toBe(false);
    expect(isUsableAccountXpub("not-a-key")).toBe(false);
    expect(isUsableAccountXpub("")).toBe(false);
    expect(isUsableAccountXpub(undefined)).toBe(false);
    expect(isUsableAccountXpub(null)).toBe(false);
  });

  it("fingerprint is stable per xpub and differs across accounts", () => {
    const a = validateAccountXpub(accountXpub()).fingerprintId;
    const b = validateAccountXpub(accountXpub()).fingerprintId;
    const other = synthXpub(3, 0x80000000, 0xff);
    expect(a).toBe(b);
    expect(validateAccountXpub(other).fingerprintId).not.toBe(a);
  });
});

describe("confirmation policy", () => {
  it("L2/Polygon thresholds are time-meaningful, not seconds", () => {
    expect(usdtChain("base")!.requiredConfirmations).toBe(150);
    expect(usdtChain("polygon")!.requiredConfirmations).toBe(128);
    expect(usdtChain("arbitrum")!.requiredConfirmations).toBe(400);
    expect(usdtChain("tron")!.requiredConfirmations).toBe(19);
    expect(usdtChain("ethereum")!.requiredConfirmations).toBe(12);
  });

  it("large deposits wait proportionally longer", () => {
    const eth = usdtChain("ethereum")!;
    expect(effectiveRequiredConfirmations(eth, 999_000_000n)).toBe(12);
    expect(effectiveRequiredConfirmations(eth, 10_000_000_000n)).toBe(24);
    expect(effectiveRequiredConfirmations(eth, 100_000_000_000n)).toBe(48);
  });
});

describe("reorg classification", () => {
  const base = { confirmations: 20, requiredConfirmations: 12 };
  it("credits only canonical + confirmed", () => {
    expect(classifyDepositObservation({ status: "detected", canonical: true, ...base })).toBe("credit");
    expect(classifyDepositObservation({
      status: "detected", canonical: true, confirmations: 3, requiredConfirmations: 12,
    })).toBe("wait");
  });
  it("uncredited + vanished = mark_reorged", () => {
    expect(classifyDepositObservation({ status: "detected", canonical: false, ...base })).toBe("mark_reorged");
  });
  it("credited + vanished = alert, never auto-debit", () => {
    expect(classifyDepositObservation({ status: "credited", canonical: false, ...base })).toBe("alert_credited_reorg");
    expect(classifyDepositObservation({ status: "credited", canonical: true, ...base })).toBe("ignore_terminal");
  });
  it("terminal rows do not resurrect via classifier", () => {
    expect(classifyDepositObservation({ status: "below_minimum", canonical: true, ...base })).toBe("ignore_terminal");
  });
});

describe("tx hash normalisation + Tron log indexes", () => {
  it("normalises case/prefix per family", () => {
    expect(normalizeTxHash("evm", "ABC123")).toBe("0xabc123");
    expect(normalizeTxHash("evm", "0xABC123")).toBe("0xabc123");
    expect(normalizeTxHash("tron", "0xABC123")).toBe("abc123");
    expect(normalizeTxHash("tron", "ABC123")).toBe("abc123");
  });

  it("multi-transfer Tron tx keeps every transfer, deterministically", () => {
    const rows = [
      { txHash: "AA", from: "T2", baseUnits: 5n },
      { txHash: "AA", from: "T1", baseUnits: 7n },
      { txHash: "AA", from: "T1", baseUnits: 7n },
      { txHash: "BB", from: "T1", baseUnits: 1n },
    ];
    const a = assignTronLogIndexes(rows);
    const b = assignTronLogIndexes([...rows].reverse());
    const key = (r: typeof a) =>
      r.map((x) => `${x.txHash}:${x.from}:${x.baseUnits}:${x.logIndex}`).sort();
    expect(key(a)).toEqual(key(b));
    expect(a.filter((x) => x.txHash === "AA")).toHaveLength(3);
    expect(new Set(a.map((x) => `${x.txHash}/${x.logIndex}`)).size).toBe(4);
  });
});

describe("sweep + gas float planning", () => {
  it("defers dust below min/gas-share threshold, sweeps the rest largest-first", () => {
    const plan = planSweeps({
      candidates: [
        { address: "a", balanceMicro: 10_000_000n }, // $10
        { address: "b", balanceMicro: 500_000_000n }, // $500
        { address: "c", balanceMicro: 0n },
      ],
      minSweepMicro: 50_000_000n, // $50
      gasCostMicroEquiv: 1_000_000n, // $1 gas -> gas floor $20
    });
    expect(plan.sweep.map((s) => s.address)).toEqual(["b"]);
    expect(plan.defer.map((s) => s.address)).toEqual(["a"]);
    expect(plan.totalSweepMicro).toBe(500_000_000n);
  });

  it("expensive gas raises the threshold (ETH mainnet case)", () => {
    const plan = planSweeps({
      candidates: [{ address: "a", balanceMicro: 100_000_000n }],
      minSweepMicro: 50_000_000n,
      gasCostMicroEquiv: 10_000_000n, // $10 gas, 5% cap -> $200 floor
    });
    expect(plan.sweep).toHaveLength(0);
    expect(plan.defer[0].reason).toMatch(/threshold/);
  });

  it("gas float status: reservations, low water, top-up", () => {
    const s = gasFloatStatus({
      observedNative: 100n,
      reservedNative: 30n,
      lowWaterNative: 50n,
      perSweepGasNative: 10n,
      plannedSweeps: 4,
    });
    expect(s.availableNative).toBe(70n);
    expect(s.sweepsAffordable).toBe(7);
    expect(s.lowWater).toBe(false);
    expect(s.topUpNative).toBe(20n); // 50 + 40 - 70
    const dry = gasFloatStatus({
      observedNative: 10n, reservedNative: 10n, lowWaterNative: 50n,
      perSweepGasNative: 10n, plannedSweeps: 1,
    });
    expect(dry.sweepsAffordable).toBe(0);
    expect(dry.lowWater).toBe(true);
  });

  it("hot/cold split respects target + pending withdrawals", () => {
    expect(hotColdSplit({
      hotMicro: 1_000n, hotTargetMicro: 400n, pendingWithdrawMicro: 100n,
    })).toEqual({ moveToColdMicro: 500n, refillFromColdMicro: 0n });
    expect(hotColdSplit({
      hotMicro: 100n, hotTargetMicro: 400n, pendingWithdrawMicro: 100n,
    })).toEqual({ moveToColdMicro: 0n, refillFromColdMicro: 400n });
  });
});

describe("stablecoin registry honesty", () => {
  const find = (asset: string, chain: string) =>
    STABLECOIN_DEPLOYMENTS.find((d) => d.asset === asset && d.chain === chain)!;

  it("only USDT on the 6 chains is live_watch", () => {
    const live = STABLECOIN_DEPLOYMENTS.filter((d) => d.status === "live_watch");
    expect(live).toHaveLength(6);
    expect(live.every((d) => d.asset === "USDT")).toBe(true);
  });

  it("USDC EVM gated (BSC 18dp Binance-Peg), Tron USDC unsupported", () => {
    for (const chain of ["ethereum", "base", "polygon", "arbitrum", "bsc"]) {
      expect(find("USDC", chain).status).toBe("gated");
    }
    expect(find("USDC", "bsc").decimals).toBe(18);
    expect(find("USDC", "bsc").deployment).toMatch(/Binance-Peg/);
    expect(find("USDC", "tron").status).toBe("unsupported");
    expect(find("USDC", "tron").contract).toBeNull();
  });

  it("Solana blocked: no watch-only derivation, mints pinned", () => {
    expect(find("USDT", "solana").status).toBe("blocked");
    expect(find("USDC", "solana").status).toBe("blocked");
    expect(find("USDT", "solana").contract).toBe(
      "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB",
    );
    expect(find("USDC", "solana").contract).toBe(
      "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    );
  });

  it("every chain names its gas asset", () => {
    expect(usdtChain("tron")!.gasAsset).toBe("TRX");
    expect(usdtChain("polygon")!.gasAsset).toBe("POL");
    expect(usdtChain("bsc")!.gasAsset).toBe("BNB");
    expect(usdtChain("base")!.gasAsset).toBe("ETH");
  });
});
