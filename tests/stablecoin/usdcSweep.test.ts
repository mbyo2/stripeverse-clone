// USDC EVM watcher/withdraw loop + unsigned sweep / offline-sign
// queue (2026-12-20, stream B). Pure core + static migration/edge
// pins. No network, no secrets, custodial flags stay off.

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  assessGas,
  buildUnsignedTransferTx,
  canSweepTransition,
  classifyStableDestination,
  erc20TransferCalldata,
  rlpEncode,
  stableChainView,
  stableSafetyDestination,
  unsignedTxCanonical,
  unsignedTxExpired,
  unsignedTxFingerprint,
  USDC_EVM_CHAIN_IDS,
  validateSweepRoute,
  verifyTransferMatch,
} from "../../supabase/functions/_shared/stablecoin-sweep-core";
import {
  baseUnitsToMicro,
  effectiveRequiredConfirmations,
  microToBaseUnits,
} from "../../supabase/functions/_shared/usdt-core";

const FROM = "0x1111111111111111111111111111111111111111";
const TO = "0x2222222222222222222222222222222222222222";
const HOT = "0x3333333333333333333333333333333333333333";
const COLD = "0x4444444444444444444444444444444444444444";
const TRON_ADDR = "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t"; // USDT contract shape

const mig = readFileSync(
  "supabase/migrations/20261299_usdc_watcher_sweep.sql",
  "utf8",
);
const watcher = readFileSync("supabase/functions/usdt-watcher/index.ts", "utf8");
const withdraw = readFileSync("supabase/functions/usdt-withdraw/index.ts", "utf8");
const admin = readFileSync("supabase/functions/usdt-admin/index.ts", "utf8");

describe("USDC registry view + decimals per deployment", () => {
  it("resolves the 5 EVM chains with registry contracts/decimals", () => {
    expect(USDC_EVM_CHAIN_IDS).toEqual([
      "ethereum", "base", "polygon", "arbitrum", "bsc",
    ]);
    const eth = stableChainView("USDC", "ethereum");
    expect(eth.ok).toBe(true);
    if (eth.ok) {
      expect(eth.chain.contract).toBe(
        "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
      );
      expect(eth.chain.decimals).toBe(6);
      expect(eth.chain.evmChainId).toBe(1);
    }
    const bsc = stableChainView("USDC", "bsc");
    expect(bsc.ok).toBe(true);
    if (bsc.ok) {
      expect(bsc.chain.decimals).toBe(18);
      expect(bsc.chain.deployment).toMatch(/Binance-Peg/);
    }
  });

  it("BSC 18dp normalises to micro exactly (no 10^12 mis-credit)", () => {
    // 1.5 USDC on BSC = 1.5e18 base units = 1_500_000 micro.
    expect(baseUnitsToMicro(1_500_000_000_000_000_000n, 18)).toBe(1_500_000n);
    expect(microToBaseUnits(1_500_000n, 18)).toBe(1_500_000_000_000_000_000n);
    expect(baseUnitsToMicro(1_500_000n, 6)).toBe(1_500_000n);
    // Dust below 1 micro floors, never rounds up into a credit.
    expect(baseUnitsToMicro(999_999_999_999n, 18)).toBe(0n);
  });

  it("USDC-Tron and Solana refuse by name, never map elsewhere", () => {
    const tron = stableChainView("USDC", "tron");
    expect(tron.ok).toBe(false);
    if (!tron.ok) {
      expect(tron.error).toMatch(/USDC on Tron.*not supported/);
      expect(tron.error).toMatch(/21 February 2024/);
    }
    const sol = stableChainView("USDC", "solana");
    expect(sol.ok).toBe(false);
    if (!sol.ok) expect(sol.error).toMatch(/no watch-only/);
    expect(stableChainView("USDT", "tron").ok).toBe(true);
    expect(stableChainView("DAI", "ethereum").ok).toBe(false);
  });

  it("confirmation floors carry over per chain and scale with size", () => {
    const base = stableChainView("USDC", "base");
    expect(base.ok).toBe(true);
    if (base.ok) {
      expect(effectiveRequiredConfirmations(base.chain, 1_000_000n)).toBe(150);
      expect(effectiveRequiredConfirmations(base.chain, 10_000_000_000n)).toBe(300);
      expect(effectiveRequiredConfirmations(base.chain, 100_000_000_000n)).toBe(600);
    }
  });
});

describe("destination classification (wrong-network named errors)", () => {
  it("Tron address for USDC EVM names Tron + the discontinuation", () => {
    const v = classifyStableDestination("USDC", "base", TRON_ADDR);
    expect(v.ok).toBe(false);
    expect(v.error).toMatch(/Tron \(TRC-20\) address/);
    expect(v.error).toMatch(/USDC on Tron is not supported/);
  });

  it("USDC on Tron chain refuses even with a Tron address", () => {
    const v = classifyStableDestination("USDC", "tron", TRON_ADDR);
    expect(v.ok).toBe(false);
    expect(v.error).toMatch(/not supported/);
  });

  it("refuses zero address, the USDC contract itself, BTC addresses", () => {
    expect(classifyStableDestination(
      "USDC", "ethereum", "0x0000000000000000000000000000000000000000",
    ).error).toMatch(/zero address/);
    expect(classifyStableDestination(
      "USDC", "ethereum", "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
    ).error).toMatch(/USDC contract address itself/);
    // USDT contract is not the USDC contract: still a valid-format
    // address for USDC (contract check is per asset).
    expect(classifyStableDestination(
      "USDC", "ethereum", "0xdAC17F958D2ee523a2206206994597C13D831ec7",
    ).ok).toBe(true);
    expect(classifyStableDestination(
      "USDC", "base", "bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq",
    ).error).toMatch(/Bitcoin address/);
    expect(classifyStableDestination("USDC", "base", TO).ok).toBe(true);
  });

  it("safety destination is asset+chain scoped", () => {
    expect(stableSafetyDestination("USDC", "base", TO)).toBe(
      `usdc:base:${TO}`,
    );
    expect(stableSafetyDestination("USDT", "base", TO)).not.toBe(
      stableSafetyDestination("USDC", "base", TO),
    );
    expect(stableSafetyDestination("USDT", "tron", TRON_ADDR)).toBe(
      `usdt:tron:${TRON_ADDR}`,
    );
  });
});

describe("RLP + unsigned transaction builder", () => {
  const hex = (b: Uint8Array) =>
    [...b].map((x) => x.toString(16).padStart(2, "0")).join("");

  it("RLP matches the canonical vectors", () => {
    expect(hex(rlpEncode(new TextEncoder().encode("dog")))).toBe("83646f67");
    expect(hex(rlpEncode(1024n))).toBe("820400");
    expect(hex(rlpEncode(0n))).toBe("80");
    expect(hex(rlpEncode([]))).toBe("c0");
    expect(hex(rlpEncode([[], [[]], [[], [[]]]]))).toBe("c7c0c1c0c3c0c1c0");
  });

  it("ERC-20 transfer calldata is exact", () => {
    expect(erc20TransferCalldata(TO, 1_500_000n)).toBe(
      "0xa9059cbb" +
        "0000000000000000000000002222222222222222222222222222222222222222" +
        "000000000000000000000000000000000000000000000000000000000016e360",
    );
  });

  it("builds a deterministic EIP-1559 unsigned tx (Base USDC)", () => {
    const input = {
      asset: "USDC" as const,
      chainId: "base",
      fromAddress: FROM,
      toAddress: TO,
      amountMicro: 25_000_000n,
      nonce: 7,
      gasLimit: 65_000n,
      maxFeePerGasWei: 2_000_000_000n,
      maxPriorityFeePerGasWei: 1_000_000n,
    };
    const tx = buildUnsignedTransferTx(input);
    expect(tx.txType).toBe("eip1559");
    expect(tx.evmChainId).toBe(8453);
    expect(tx.contract).toBe("0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913");
    expect(tx.amountBaseUnits).toBe("25000000");
    expect(tx.unsignedTxHex.startsWith("0x02")).toBe(true);
    expect(tx.signingHash).toMatch(/^0x[0-9a-f]{64}$/);
    expect(tx.maxGasCostWei).toBe((65_000n * 2_000_000_000n).toString());
    // Deterministic + fingerprint binds every field.
    const again = buildUnsignedTransferTx(input);
    expect(again).toEqual(tx);
    expect(unsignedTxFingerprint(tx)).toBe(tx.fingerprint);
    const tampered = { ...tx, amountMicro: "25000001" };
    expect(unsignedTxFingerprint(tampered)).not.toBe(tx.fingerprint);
    expect(unsignedTxCanonical(tx)).toContain("bmaglass-unsigned-v1|USDC|base|8453|");
  });

  it("BSC builds legacy EIP-155 with 18dp base units", () => {
    const tx = buildUnsignedTransferTx({
      asset: "USDC",
      chainId: "bsc",
      fromAddress: FROM,
      toAddress: TO,
      amountMicro: 1_500_000n,
      nonce: 0,
      gasLimit: 65_000n,
      gasPriceWei: 3_000_000_000n,
    });
    expect(tx.txType).toBe("legacy");
    expect(tx.amountBaseUnits).toBe("1500000000000000000");
    expect(tx.unsignedTxHex.startsWith("0x02")).toBe(false);
    expect(tx.gasPriceWei).toBe("3000000000");
  });

  it("refuses Tron, same-address, contract destination, bad fees", () => {
    expect(() => buildUnsignedTransferTx({
      asset: "USDT", chainId: "tron", fromAddress: FROM, toAddress: TO,
      amountMicro: 1n, nonce: 0, gasLimit: 65_000n,
      maxFeePerGasWei: 1n, maxPriorityFeePerGasWei: 0n,
    })).toThrow(/EVM-only/);
    expect(() => buildUnsignedTransferTx({
      asset: "USDC", chainId: "tron", fromAddress: FROM, toAddress: TO,
      amountMicro: 1n, nonce: 0, gasLimit: 65_000n,
      maxFeePerGasWei: 1n, maxPriorityFeePerGasWei: 0n,
    })).toThrow(/USDC on Tron.*not supported/);
    expect(() => buildUnsignedTransferTx({
      asset: "USDC", chainId: "base", fromAddress: FROM, toAddress: FROM,
      amountMicro: 1n, nonce: 0, gasLimit: 65_000n,
      maxFeePerGasWei: 1n, maxPriorityFeePerGasWei: 0n,
    })).toThrow(/same address/);
    expect(() => buildUnsignedTransferTx({
      asset: "USDC", chainId: "base", fromAddress: FROM, toAddress: TO,
      amountMicro: 1n, nonce: 0, gasLimit: 65_000n,
      maxFeePerGasWei: 1n, maxPriorityFeePerGasWei: 2n,
    })).toThrow(/cannot exceed/);
  });
});

describe("gas estimation / refusal", () => {
  const base = {
    estimateGas: 50_000n,
    feeCapWei: 2_000_000_000n,
    nativeBalanceWei: 10n ** 18n,
    amountMicro: 100_000_000n,
  };
  it("buffers the estimate and prices worst-case cost", () => {
    const a = assessGas(base);
    expect(a.ok).toBe(true);
    expect(a.gasLimit).toBe(60_000n);
    expect(a.maxGasCostWei).toBe(60_000n * 2_000_000_000n);
  });
  it("refuses zero/absurd estimates, zero fee cap, unknown balance", () => {
    expect(assessGas({ ...base, estimateGas: 0n }).ok).toBe(false);
    expect(assessGas({ ...base, estimateGas: 500_000n }).refusals.join())
      .toMatch(/ceiling/);
    expect(assessGas({ ...base, feeCapWei: 0n }).ok).toBe(false);
    expect(assessGas({ ...base, nativeBalanceWei: null }).refusals.join())
      .toMatch(/could not be read/);
  });
  it("refuses when source cannot pay worst-case gas (fund gas first)", () => {
    const a = assessGas({ ...base, nativeBalanceWei: 1n });
    expect(a.ok).toBe(false);
    expect(a.refusals.join()).toMatch(/fund gas first/);
  });
  it("refuses when gas eats more than 1/20 of the amount", () => {
    const a = assessGas({
      ...base,
      amountMicro: 1_000_000n, // $1 sweep
      nativeUsdPrice: 3000,
      feeCapWei: 50_000_000_000n,
    });
    expect(a.ok).toBe(false);
    expect(a.refusals.join()).toMatch(/defer this sweep/);
  });
});

describe("hot/cold route discipline + queue state machine", () => {
  it("deposit sweeps land in hot only; cold moves are exact", () => {
    expect(validateSweepRoute({
      kind: "deposit_to_hot", fromAddress: FROM, toAddress: HOT,
      hotAddress: HOT, coldAddress: COLD,
    }).ok).toBe(true);
    expect(validateSweepRoute({
      kind: "deposit_to_hot", fromAddress: FROM, toAddress: COLD,
      hotAddress: HOT, coldAddress: COLD,
    }).error).toMatch(/hot wallet, nowhere else/);
    expect(validateSweepRoute({
      kind: "hot_to_cold", fromAddress: HOT, toAddress: COLD,
      hotAddress: HOT, coldAddress: COLD,
    }).ok).toBe(true);
    expect(validateSweepRoute({
      kind: "hot_to_cold", fromAddress: FROM, toAddress: COLD,
      hotAddress: HOT, coldAddress: COLD,
    }).ok).toBe(false);
    expect(validateSweepRoute({
      kind: "withdrawal", fromAddress: HOT, toAddress: TO,
      hotAddress: HOT, coldAddress: COLD,
    }).ok).toBe(true);
    expect(validateSweepRoute({
      kind: "withdrawal", fromAddress: HOT, toAddress: COLD,
      hotAddress: HOT, coldAddress: COLD,
    }).ok).toBe(false);
    expect(validateSweepRoute({
      kind: "cold_to_hot", fromAddress: COLD, toAddress: HOT,
      hotAddress: null, coldAddress: COLD,
    }).error).toMatch(/both be configured/);
  });

  it("transitions enforce approve -> unsigned -> broadcast -> settle", () => {
    expect(canSweepTransition("planned", "approve")).toBe(true);
    expect(canSweepTransition("planned", "attach_unsigned")).toBe(false);
    expect(canSweepTransition("approved", "attach_unsigned")).toBe(true);
    expect(canSweepTransition("approved", "record_broadcast")).toBe(false);
    expect(canSweepTransition("awaiting_signature", "record_broadcast")).toBe(true);
    expect(canSweepTransition("awaiting_signature", "settle")).toBe(false);
    expect(canSweepTransition("broadcast", "settle")).toBe(true);
    expect(canSweepTransition("broadcast", "cancel")).toBe(false);
    expect(canSweepTransition("confirmed", "fail")).toBe(false);
    expect(unsignedTxExpired(0, 25 * 60 * 60 * 1000)).toBe(true);
    expect(unsignedTxExpired(0, 60 * 60 * 1000)).toBe(false);
  });

  it("settle verification demands the exact base-unit transfer", () => {
    const transfers = [{ from: FROM, to: TO, baseUnits: 25_000_000n }];
    expect(verifyTransferMatch({
      transfers, fromAddress: FROM, toAddress: TO,
      amountBaseUnits: 25_000_000n,
    }).matched).toBe(true);
    // BSC dust difference must not settle an exact-amount row.
    expect(verifyTransferMatch({
      transfers: [{ from: FROM, to: TO, baseUnits: 25_000_000_000_000_001n }],
      fromAddress: FROM, toAddress: TO,
      amountBaseUnits: 25_000_000_000_000_000n,
    }).matched).toBe(false);
    expect(verifyTransferMatch({
      transfers, fromAddress: HOT, toAddress: TO,
      amountBaseUnits: 25_000_000n,
    }).matched).toBe(false);
  });
});

describe("migration 20261299 pins", () => {
  it("USDC flags default OFF and enabling needs the ack", () => {
    expect(mig).toContain("usdc_deposits_enabled boolean\n    NOT NULL DEFAULT false");
    expect(mig).toContain("usdc_withdrawals_enabled boolean\n    NOT NULL DEFAULT false");
    expect(mig).toContain("ack_xpub_and_float");
    expect(mig).not.toMatch(/UPDATE public\.stable_config SET[^;]*usdc_\w+_enabled = true/);
  });

  it("record/credit branch per asset; USDC-Tron never credits", () => {
    expect(mig).toContain("USDC on Tron is not supported and is never credited");
    expect(mig).toContain("'usdc-deposit:' || v_dep.id::text");
    expect(mig).toContain("INSERT INTO public.stable_accounts (user_id, asset, balance_minor)");
    // BSC 18dp both assets.
    expect(mig).toContain("floor(p_amount_base_units / 1000000000000)::bigint");
    expect(mig).toContain("CHECK (asset <> 'USDC' OR chain <> 'tron')");
  });

  it("withdrawals: asset-scoped safety, velocity, pool, journals", () => {
    expect(mig).toContain("lower(NEW.asset) || ':' || NEW.chain");
    expect(mig).toContain("WHEN 'usdc' THEN sp.step_up_threshold_usdt_micro");
    expect(mig).toContain("'usdc-withdraw-reserve:'");
    expect(mig).toContain("'usdc-withdraw-settle:'");
    expect(mig).toContain("'usdc-withdraw-refund:'");
    expect(mig).toContain("idx_usdt_withdrawals_chain_asset_tx_hash");
    expect(mig).toContain("p_asset text DEFAULT 'USDT'");
  });

  it("queue: fingerprint via extensions.digest, route + gas gates", () => {
    expect(mig).toContain("extensions.digest(convert_to(p_unsigned_canonical, 'UTF8'), 'sha256')");
    expect(mig).not.toMatch(/[^.]digest\(/);
    expect(mig).toContain("array_append(v_warnings");
    expect(mig).toContain("Deposit sweeps must land in the configured hot wallet");
    expect(mig).toContain("gas float observation on % is stale");
    expect(mig).toContain("uq_stablecoin_sweeps_live_withdrawal");
    expect(mig).toContain("stablecoin_plan_sweep is retired");
    expect(mig).toContain("on-chain verification did not match");
  });

  it("grants are explicit and scoped, never TO public", () => {
    expect(mig).not.toMatch(/^\s*GRANT[^;]*\bTO (public|PUBLIC)\s*;/m);
    expect(mig).toContain("GRANT EXECUTE ON FUNCTION %s TO service_role");
    expect(mig).toContain("REVOKE ALL ON TABLE public.usdt_watcher_state");
    for (const fn of [
      "stable_sweep_create", "stable_sweep_approve",
      "stable_sweep_attach_unsigned", "stable_sweep_record_broadcast",
      "stable_sweep_settle", "stable_sweep_abandon",
      "stable_set_pool_observation_v2", "stable_admin_set_pool",
      "stable_usdc_overview", "stable_set_watcher_cursor",
    ]) {
      expect(mig).toContain(`public.${fn}(`);
    }
  });

  it("watcher cursor is per (chain, asset)", () => {
    expect(mig).toContain("PRIMARY KEY (chain, asset)");
  });
});

describe("edge wiring pins", () => {
  it("watcher scans USDC only when the flag is on, own cursor", () => {
    expect(watcher).toContain("stableConfig.usdc_deposits_enabled");
    expect(watcher).toContain('scanEvmChain(admin, view.chain, userId, "USDC")');
    expect(watcher).toContain('.eq("asset", asset)');
    expect(watcher).toContain("stable_set_pool_observation_v2");
    // Tron scan stays USDT-only.
    expect(watcher).toContain('asset: "USDT",\n        chain,');
  });

  it("withdraw edge is asset-aware with named USDC-Tron refusal", () => {
    expect(withdraw).toContain("classifyStableDestination(asset, chainId, toAddress)");
    expect(withdraw).toContain("p_asset: asset");
    expect(withdraw).toContain("usdc_withdrawals_enabled");
  });

  it("admin builds unsigned, verifies before settle, never signs", () => {
    expect(admin).toContain("buildUnsignedTransferTx");
    expect(admin).toContain("stable_sweep_attach_unsigned");
    expect(admin).toContain("verifyTransferMatch");
    expect(admin).toContain("stable_sweep_settle");
    expect(admin).toMatch(/Sign signing_hash offline/);
    expect(admin).not.toMatch(/privateKey|seedPhrase|signTransaction/);
  });
});
