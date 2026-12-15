// Non-custodial USDT multi-chain support (external wallet).
// The money-critical facts pinned here: per-chain contract + decimals
// (BSC is 18, everything else 6 — a wrong assumption is off by 10^12),
// amount parsing that never float-mangles, Tron address checksum
// validation, TronGrid response parsing, honest quote math, and CSP
// connect-src staying in sync with every RPC/API origin the code calls.

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  USDT_TOKENS,
  TRON_USDT_CONTRACT,
  formatTokenAmount,
  isValidTronAddress,
  parseTokenAmount,
  parseTronGridAccount,
  quoteBtcUsdt,
  usdtTokenForChain,
} from "../../src/lib/web3/usdt";

describe("USDT registry", () => {
  it("covers Ethereum, Base, Polygon, Arbitrum and BSC with verified contracts", () => {
    const byChain = Object.fromEntries(USDT_TOKENS.map((t) => [t.chainId, t]));
    expect(byChain[1].contract).toBe("0xdAC17F958D2ee523a2206206994597C13D831ec7");
    expect(byChain[8453].contract).toBe("0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2");
    expect(byChain[137].contract).toBe("0xc2132D05D31c914a87C6611C10748AEb04B58e8F");
    expect(byChain[42161].contract).toBe("0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9");
    expect(byChain[56].contract).toBe("0x55d398326f99059fF775485246999027B3197955");
    expect(USDT_TOKENS).toHaveLength(5);
  });

  it("decimals are 6 everywhere except BSC (18)", () => {
    for (const t of USDT_TOKENS) {
      expect(t.decimals, t.chainLabel).toBe(t.chainId === 56 ? 18 : 6);
    }
  });

  it("labels non-Tether deployments honestly", () => {
    expect(usdtTokenForChain(56)?.deployment).toContain("not Tether");
    expect(usdtTokenForChain(137)?.deployment).toContain("USDT0");
    expect(usdtTokenForChain(42161)?.deployment).toContain("USDT0");
    expect(usdtTokenForChain(1)?.deployment).toContain("Tether-issued");
  });
});

describe("parseTokenAmount", () => {
  it("parses 6-decimal amounts exactly", () => {
    expect(parseTokenAmount("1", 6)).toEqual({ ok: true, baseUnits: 1_000_000n });
    expect(parseTokenAmount("0.000001", 6)).toEqual({ ok: true, baseUnits: 1n });
    expect(parseTokenAmount("1234.56", 6)).toEqual({ ok: true, baseUnits: 1_234_560_000n });
  });

  it("parses 18-decimal BSC amounts exactly (no 10^12 error)", () => {
    expect(parseTokenAmount("1", 18)).toEqual({ ok: true, baseUnits: 10n ** 18n });
    expect(parseTokenAmount("0.5", 18)).toEqual({ ok: true, baseUnits: 5n * 10n ** 17n });
  });

  it("rejects excess precision instead of truncating silently", () => {
    expect(parseTokenAmount("0.0000001", 6).ok).toBe(false);
    expect(parseTokenAmount("1.1234567", 6).ok).toBe(false);
  });

  it("rejects zero, signs, exponents, commas and junk", () => {
    for (const bad of ["0", "0.00", "-5", "+5", "1e3", "1,000", "abc", "", "1.2.3", ".5"]) {
      expect(parseTokenAmount(bad, 6).ok, bad).toBe(false);
    }
  });
});

describe("formatTokenAmount", () => {
  it("formats grouped without float math", () => {
    expect(formatTokenAmount(1_234_560_000n, 6)).toBe("1,234.56");
    expect(formatTokenAmount(10n ** 18n, 18)).toBe("1");
    expect(formatTokenAmount(0n, 6)).toBe("0");
    expect(formatTokenAmount(1n, 6)).toBe("0.000001");
  });
});

describe("quoteBtcUsdt (quote only, no settlement)", () => {
  it("quotes both directions from spot", () => {
    expect(quoteBtcUsdt("0.5", "BTC_TO_USDT", 100_000)).toEqual({
      fromAmount: 0.5,
      toAmount: 50_000,
      btcUsd: 100_000,
    });
    const back = quoteBtcUsdt("50000", "USDT_TO_BTC", 100_000);
    expect("toAmount" in back && back.toAmount).toBe(0.5);
  });

  it("refuses to quote without a live price or a valid amount", () => {
    expect("error" in quoteBtcUsdt("1", "BTC_TO_USDT", 0)).toBe(true);
    expect("error" in quoteBtcUsdt("1", "BTC_TO_USDT", Number.NaN)).toBe(true);
    expect("error" in quoteBtcUsdt("-1", "BTC_TO_USDT", 100_000)).toBe(true);
    expect("error" in quoteBtcUsdt("", "USDT_TO_BTC", 100_000)).toBe(true);
  });
});

describe("Tron address validation (base58check)", () => {
  it("accepts the real USDT contract address", () => {
    expect(isValidTronAddress(TRON_USDT_CONTRACT)).toBe(true);
  });

  it("rejects a one-character typo (checksum failure)", () => {
    const typo = TRON_USDT_CONTRACT.slice(0, -1) + "x";
    expect(isValidTronAddress(typo)).toBe(false);
  });

  it("rejects EVM addresses and junk", () => {
    expect(isValidTronAddress("0xdAC17F958D2ee523a2206206994597C13D831ec7")).toBe(false);
    expect(isValidTronAddress("T123")).toBe(false);
    expect(isValidTronAddress("")).toBe(false);
  });
});

describe("parseTronGridAccount", () => {
  it("extracts the USDT TRC-20 balance and TRX sun", () => {
    const parsed = parseTronGridAccount({
      data: [
        {
          balance: 12_500_000,
          trc20: [{ TSomeOtherTokenXXXXXXXXXXXXXXXXXXXXXX: "999" }, { [TRON_USDT_CONTRACT]: "250000000" }],
        },
      ],
    });
    expect(parsed).toEqual({ usdtBaseUnits: 250_000_000n, trxSun: 12_500_000n });
  });

  it("account with no USDT entry is a real zero, not null", () => {
    expect(parseTronGridAccount({ data: [{ balance: 0, trc20: [] }] })).toEqual({
      usdtBaseUnits: 0n,
      trxSun: 0n,
    });
  });

  it("empty/malformed responses are null (unavailable, never a fake zero)", () => {
    expect(parseTronGridAccount({ data: [] })).toBeNull();
    expect(parseTronGridAccount({})).toBeNull();
    expect(parseTronGridAccount(null)).toBeNull();
  });
});

describe("CSP connect-src sync", () => {
  const root = resolve(__dirname, "../..");
  const vercel = JSON.parse(readFileSync(resolve(root, "vercel.json"), "utf8"));
  const csp: string = vercel.headers
    .flatMap((h: { headers: Array<{ key: string; value: string }> }) => h.headers)
    .find((h: { key: string }) => h.key === "Content-Security-Policy").value;
  const connectSrc = csp
    .split(";")
    .map((d) => d.trim())
    .find((d) => d.startsWith("connect-src"))!;

  it("allows every RPC origin declared in wagmiConfig", () => {
    const config = readFileSync(resolve(root, "src/lib/web3/wagmiConfig.ts"), "utf8");
    const rpcBlock = config.slice(config.indexOf("CHAIN_RPCS"));
    const urls = [...rpcBlock.matchAll(/"(https:\/\/[^"]+)"/g)].map((m) => m[1]);
    expect(urls.length).toBeGreaterThanOrEqual(6);
    for (const url of urls) {
      expect(connectSrc, url).toContain(new URL(url).origin);
    }
  });

  it("allows TronGrid and the Coinbase price feed", () => {
    expect(connectSrc).toContain("https://api.trongrid.io");
    expect(connectSrc).toContain("https://api.coinbase.com");
    expect(connectSrc).toContain("https://bsc-dataseed.binance.org");
  });
});
