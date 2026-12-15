// Custodial USDT core tests (workstream K): watch-only derivation
// cross-checked against @scure/bip32, ledger journal invariants,
// convert math, amount parsing, chain registry honesty.

import { describe, expect, it } from "vitest";
import { HDKey } from "@scure/bip32";
import {
  assertJournalBalanced,
  baseUnitsToMicro,
  convertMinor,
  deriveEvmDepositAddress,
  deriveTronDepositAddress,
  evmAddressFromNode,
  formatMicroUsdt,
  isValidEvmAddress,
  isValidTronAddress,
  journalDepositCredit,
  journalWithdrawRefund,
  journalWithdrawReserve,
  journalWithdrawSettle,
  keccak256,
  microToBaseUnits,
  parseAssetAmount,
  parseUsdtAmount,
  parseXpub,
  sha256,
  tronAddressFromNode,
  USDT_CHAINS,
  usdtChain,
} from "../../supabase/functions/_shared/usdt-core";

// BIP32 test vector 1 master extended public key (public test data).
const TV1_XPUB =
  "xpub661MyMwAqRbcFtXgS5sYJABqqG9YLmC4Q1Rdap9gSE8NqtwybGhePY2gZ29ESFjqJoCu1Rupje8YtGqsefD265TMg7usUDFdp6W1EGMcet8";

const hex = (b: Uint8Array) =>
  [...b].map((x) => x.toString(16).padStart(2, "0")).join("");

describe("hash primitives (known vectors)", () => {
  it("sha256('abc')", () => {
    expect(hex(sha256(new TextEncoder().encode("abc")))).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });
  it("keccak256('') and keccak256('abc')", () => {
    expect(hex(keccak256(new Uint8Array()))).toBe(
      "c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470",
    );
    expect(hex(keccak256(new TextEncoder().encode("abc")))).toBe(
      "4e03657aea45a94fc7d47ba826c8d667c0d1e6e33a64a036ec44f58fa12d6c45",
    );
  });
});

describe("watch-only derivation", () => {
  it("matches @scure/bip32 CKDpub at 0/<index> for EVM and Tron", () => {
    const root = HDKey.fromExtendedKey(TV1_XPUB);
    for (const index of [0, 1, 2, 17, 1000]) {
      const child = root.deriveChild(0).deriveChild(index);
      const node = {
        chainCode: child.chainCode!,
        publicKey: child.publicKey!,
        depth: 2,
      };
      expect(deriveEvmDepositAddress(TV1_XPUB, index)).toBe(
        evmAddressFromNode(node),
      );
      expect(deriveTronDepositAddress(TV1_XPUB, index)).toBe(
        tronAddressFromNode(node),
      );
    }
  });

  it("pins regression addresses for the TV1 xpub", () => {
    expect(deriveEvmDepositAddress(TV1_XPUB, 0)).toBe(
      "0x4B7115aD9623A528f1845eaf85D166dE1E869BFB",
    );
    expect(deriveEvmDepositAddress(TV1_XPUB, 1)).toBe(
      "0xEb5A8aE75e395Ef05c96839a3FB088B2f65E7662",
    );
    expect(deriveTronDepositAddress(TV1_XPUB, 0)).toBe(
      "TGr79hzbPXVfUekprRXVEx7mkM1kyWPoyb",
    );
  });

  it("refuses extended private keys and garbage", () => {
    expect(() => parseXpub("xprv" + "1".repeat(107))).toThrow(/PRIVATE/);
    expect(() => parseXpub("not-a-key")).toThrow();
    expect(() => deriveEvmDepositAddress(TV1_XPUB, -1)).toThrow();
    expect(() => deriveEvmDepositAddress(TV1_XPUB, 0x80000000)).toThrow();
  });

  it("derived addresses validate; Tron USDT contract validates", () => {
    expect(isValidEvmAddress(deriveEvmDepositAddress(TV1_XPUB, 3))).toBe(true);
    expect(isValidTronAddress(deriveTronDepositAddress(TV1_XPUB, 3))).toBe(true);
    expect(isValidTronAddress("TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t")).toBe(true);
    expect(isValidTronAddress("TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6u")).toBe(false);
    expect(isValidEvmAddress("0x123")).toBe(false);
    // Corrupted EIP-55 checksum case must fail.
    const addr = deriveEvmDepositAddress(TV1_XPUB, 0);
    const flipped = addr.replace(/[a-f]/, (c) => c.toUpperCase());
    if (flipped !== addr) expect(isValidEvmAddress(flipped)).toBe(false);
  });
});

describe("amounts", () => {
  it("parses and formats micro-USDT exactly", () => {
    expect(parseUsdtAmount("1")).toEqual({ ok: true, micro: 1_000_000n });
    expect(parseUsdtAmount("0.000001")).toEqual({ ok: true, micro: 1n });
    expect(parseUsdtAmount("12.34")).toEqual({ ok: true, micro: 12_340_000n });
    expect(parseUsdtAmount("1.0000001").ok).toBe(false);
    expect(parseUsdtAmount("-5").ok).toBe(false);
    expect(parseUsdtAmount("1e3").ok).toBe(false);
    expect(formatMicroUsdt(12_340_000n)).toBe("12.34");
    expect(formatMicroUsdt(1_000_000_000n)).toBe("1,000");
  });

  it("normalises BSC 18-decimal base units to micro (floor dust)", () => {
    expect(baseUnitsToMicro(10n ** 18n, 18)).toBe(1_000_000n);
    expect(baseUnitsToMicro(10n ** 18n + 999n, 18)).toBe(1_000_000n);
    expect(microToBaseUnits(1_500_000n, 18)).toBe(15n * 10n ** 17n);
    expect(baseUnitsToMicro(5_000_000n, 6)).toBe(5_000_000n);
  });
});

describe("ledger journals balance to zero", () => {
  const user = "00000000-0000-0000-0000-000000000001";
  it("deposit credit / reserve / settle / refund", () => {
    for (const lines of [
      journalDepositCredit(user, 5_000_000n),
      journalWithdrawReserve(user, 5_000_000n),
      journalWithdrawSettle(user, 5_000_000n, 100_000n),
      journalWithdrawSettle(user, 5_000_000n, 0n),
      journalWithdrawRefund(user, 5_100_000n),
    ]) {
      expect(() => assertJournalBalanced(lines)).not.toThrow();
    }
    expect(() =>
      assertJournalBalanced([
        { account: "user_available", userId: user, amountMicro: 1n },
        { account: "platform_contra", userId: null, amountMicro: 0n },
      ])
    ).toThrow();
  });
});

describe("convert math", () => {
  const rates = { btcUsd: 100_000, usdtUsd: 1, usdZmw: 25 };

  it("BTC -> USDT at $100k: 0.01 BTC = 1,000 USDT", () => {
    const { toMinor, rate } = convertMinor("BTC", "USDT", 1_000_000n, rates);
    expect(toMinor).toBe(1_000_000_000n);
    expect(rate).toBe(100_000);
  });

  it("USDT -> ZMW: 10 USDT = 250 ZMW = 25,000 ngwee", () => {
    const { toMinor } = convertMinor("USDT", "ZMW", 10_000_000n, rates);
    expect(toMinor).toBe(25_000n);
  });

  it("ZMW -> USDT: 250 ZMW = 10 USDT", () => {
    const { toMinor } = convertMinor("ZMW", "USDT", 25_000n, rates);
    expect(toMinor).toBe(10_000_000n);
  });

  it("USD <-> USDT is 1:1 at par, spread reduces received amount", () => {
    expect(convertMinor("USD", "USDT", 500n, rates).toMinor).toBe(5_000_000n);
    // 1% spread on 100 USDT -> BTC
    const { toMinor } = convertMinor("USDT", "BTC", 100_000_000n, rates, 100);
    expect(toMinor).toBe(99_000n); // 0.00099 BTC
  });

  it("refuses missing rates instead of guessing", () => {
    expect(() =>
      convertMinor("BTC", "USDT", 1000n, { ...rates, btcUsd: 0 })
    ).toThrow(/refusing/);
    expect(() =>
      convertMinor("USDT", "ZMW", 1000n, { ...rates, usdZmw: NaN })
    ).toThrow(/refusing/);
  });

  it("parses asset amounts in minor units", () => {
    expect(parseAssetAmount("BTC", "0.00000001")).toEqual({
      ok: true,
      minor: 1n,
    });
    expect(parseAssetAmount("ZMW", "1.234").ok).toBe(false);
  });
});

describe("chain registry honesty", () => {
  it("BSC is 18 decimals and labelled Binance-issued", () => {
    const bsc = usdtChain("bsc")!;
    expect(bsc.decimals).toBe(18);
    expect(bsc.deployment).toMatch(/Binance/);
    expect(bsc.contract).toBe("0x55d398326f99059fF775485246999027B3197955");
  });
  it("Tron + Ethereum are Tether deployments with confirmations", () => {
    expect(usdtChain("tron")!.contract).toBe(
      "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t",
    );
    expect(usdtChain("ethereum")!.requiredConfirmations).toBe(12);
    expect(USDT_CHAINS).toHaveLength(6);
    for (const chain of USDT_CHAINS) {
      expect(chain.requiredConfirmations).toBeGreaterThan(0);
    }
  });
});
