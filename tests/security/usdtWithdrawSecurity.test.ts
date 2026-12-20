// USDT withdraw/security/QA attack pins (stablecoin stream C,
// 2026-12-20). Behavioural tests for the pure destination logic +
// static pins for the SQL/edge guards that only run live (no deploy
// in this stream; the migration is the proof surface until the
// integration window applies it and QA users attack it live).

import { describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  classifyDestination,
  isValidDestination,
  isValidTxHash,
  usdtChain,
  usdtSafetyDestination,
} from "../../supabase/functions/_shared/usdt-core";
import {
  usdtDestinationWarning,
  usdtSafetyDestination as clientSafetyDestination,
} from "../../src/lib/sendSafety";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../..");
const read = (p: string) => fs.readFileSync(path.join(repoRoot, p), "utf8");

const TRON_ADDR = "TGr79hzbPXVfUekprRXVEx7mkM1kyWPoyb";
const EVM_ADDR = "0x4B7115aD9623A528f1845eaf85D166dE1E869BFB";

describe("wrong-network destination classification", () => {
  it("accepts matching-family destinations on every chain", () => {
    expect(isValidDestination(usdtChain("tron")!, TRON_ADDR)).toBe(true);
    for (const id of ["ethereum", "base", "polygon", "arbitrum", "bsc"]) {
      expect(isValidDestination(usdtChain(id)!, EVM_ADDR)).toBe(true);
    }
  });

  it("names the wrong network instead of a generic invalid", () => {
    const tronOnEth = classifyDestination(usdtChain("ethereum")!, TRON_ADDR);
    expect(tronOnEth.ok).toBe(false);
    expect(tronOnEth.error).toMatch(/Tron \(TRC-20\) address.*Ethereum/);

    const evmOnTron = classifyDestination(usdtChain("tron")!, EVM_ADDR);
    expect(evmOnTron.ok).toBe(false);
    expect(evmOnTron.error).toMatch(/EVM \(0x…\) address.*Tron/);

    const btc = classifyDestination(
      usdtChain("tron")!,
      "bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq",
    );
    expect(btc.ok).toBe(false);
    expect(btc.error).toMatch(/Bitcoin address/);
  });

  it("refuses zero address and the USDT contract itself", () => {
    const zero = classifyDestination(
      usdtChain("ethereum")!,
      "0x0000000000000000000000000000000000000000",
    );
    expect(zero.ok).toBe(false);
    expect(zero.error).toMatch(/zero address.*burned/);

    for (const id of ["tron", "ethereum", "bsc"]) {
      const chain = usdtChain(id)!;
      const verdict = classifyDestination(chain, chain.contract);
      expect(verdict.ok).toBe(false);
      expect(verdict.error).toMatch(/contract address itself/);
    }
    // Contract check is case-insensitive on EVM.
    const eth = usdtChain("ethereum")!;
    expect(
      classifyDestination(eth, eth.contract.toLowerCase()).ok,
    ).toBe(false);
  });

  it("client warning mirror agrees on wrong-network cases", () => {
    expect(usdtDestinationWarning("ethereum", "Ethereum (ERC-20)", TRON_ADDR))
      .toMatch(/Tron \(TRC-20\)/);
    expect(usdtDestinationWarning("tron", "Tron (TRC-20)", EVM_ADDR))
      .toMatch(/EVM/);
    expect(usdtDestinationWarning("tron", "Tron (TRC-20)", TRON_ADDR)).toBeNull();
    expect(usdtDestinationWarning("bsc", "BNB Smart Chain (BEP-20)", EVM_ADDR))
      .toBeNull();
  });
});

describe("chain-scoped send-safety destination", () => {
  it("binds chain + normalized address; client and core agree", () => {
    expect(usdtSafetyDestination("ethereum", EVM_ADDR)).toBe(
      `usdt:ethereum:${EVM_ADDR.toLowerCase()}`,
    );
    expect(usdtSafetyDestination("tron", TRON_ADDR)).toBe(
      `usdt:tron:${TRON_ADDR}`,
    );
    // Same address, different EVM network = different destination:
    // an Ethereum allowlist entry/step-up can never cover BSC.
    expect(usdtSafetyDestination("ethereum", EVM_ADDR)).not.toBe(
      usdtSafetyDestination("bsc", EVM_ADDR),
    );
    expect(clientSafetyDestination("polygon", EVM_ADDR)).toBe(
      usdtSafetyDestination("polygon", EVM_ADDR),
    );
    expect(clientSafetyDestination("tron", TRON_ADDR)).toBe(
      usdtSafetyDestination("tron", TRON_ADDR),
    );
  });

  it("tx-hash format is per family", () => {
    expect(isValidTxHash(usdtChain("ethereum")!, "0x" + "ab".repeat(32))).toBe(true);
    expect(isValidTxHash(usdtChain("ethereum")!, "ab".repeat(32))).toBe(false);
    expect(isValidTxHash(usdtChain("tron")!, "ab".repeat(32))).toBe(true);
    expect(isValidTxHash(usdtChain("tron")!, "0x" + "ab".repeat(32))).toBe(false);
    expect(isValidTxHash(usdtChain("tron")!, "not-a-hash-123")).toBe(false);
  });
});

describe("migration 20261296 guards (static pins)", () => {
  const mig = read("supabase/migrations/20261296_usdt_withdraw_security.sql");

  it("trigger binds the chain-scoped destination", () => {
    expect(mig).toContain("'usdt:' || NEW.chain || ':'");
    expect(mig).toContain("lower(btrim(NEW.to_address))");
    expect(mig).toContain("trg_enforce_send_safety_usdt");
  });

  it("velocity caps exist with conservative defaults", () => {
    expect(mig).toContain("daily_withdraw_limit_micro");
    expect(mig).toContain("DEFAULT 10000000000");
    expect(mig).toContain("daily_withdraw_count_limit");
    expect(mig).toContain("interval '24 hours'");
    expect(mig).toContain("pg_advisory_xact_lock");
  });

  it("freeze + KYC re-checked in reserve and on admin release", () => {
    expect(mig).toContain("pr.is_frozen");
    expect(mig).toContain("p2p_kyc_tier(p_user_id)");
    expect(mig).toMatch(
      /p_action IN \('approve', 'broadcast', 'confirm'\)/,
    );
  });

  it("pool approve locks the pool row; tx hash is single-use", () => {
    expect(mig).toMatch(/FROM public\.usdt_pools p WHERE p\.chain = v_row\.chain FOR UPDATE/);
    expect(mig).toContain("idx_usdt_withdrawals_chain_tx_hash");
    expect(mig).toContain("already recorded for another withdrawal");
  });

  it("idempotent replay mismatch raises; self/hot destinations refused", () => {
    expect(mig).toContain("already used for a different withdrawal");
    expect(mig).toContain("own BMaGlass deposit address");
    expect(mig).toContain("platform hot wallet address");
  });

  it("fake-deposit guards: assignment, amount match, confirmation floor", () => {
    expect(mig).toContain("not assigned to this user on this chain");
    expect(mig).toContain("amount_micro does not match base units");
    expect(mig).toContain("required confirmations below chain minimum");
    expect(mig).toContain("replay conflicts with the recorded deposit");
  });

  it("admin transitions audit-log; ACLs re-asserted service_role only", () => {
    expect(mig).toContain("INSERT INTO public.audit_logs");
    expect(mig).toContain("'usdt_withdrawal_' || p_action");
    for (const fn of [
      "usdt_reserve_withdrawal",
      "usdt_admin_withdrawal",
      "usdt_record_deposit",
      "usdt_update_config",
    ]) {
      expect(mig).toContain(`REVOKE EXECUTE ON FUNCTION public.${fn}`);
    }
    // Custodial gate preserved: this migration enables nothing.
    expect(mig).not.toMatch(/withdrawals_enabled\s*=\s*true/);
    expect(mig).not.toMatch(/deposits_enabled\s*=\s*true/);
    expect(mig).not.toMatch(/convert_enabled\s*=\s*true/);
  });
});

describe("edge/client wiring pins", () => {
  it("withdraw form gates on the chain-scoped destination + warns", () => {
    const card = read("src/components/wallet/CustodialUsdtCard.tsx");
    expect(card).toContain("usdtSafetyDestination(wdChain, wdAddress)");
    expect(card).toContain("usdtDestinationWarning");
    expect(card).toMatch(/wrong\s+network may be unrecoverable/);
  });

  it("allowlist card documents per-network USDT entries", () => {
    const card = read("src/components/security/WithdrawalAllowlistCard.tsx");
    expect(card).toContain("usdt:tron:T…");
    expect(card).toContain("usdt:ethereum:0x…");
  });

  it("usdt-withdraw classifies destination and caps idempotency key", () => {
    const fn = read("supabase/functions/usdt-withdraw/index.ts");
    expect(fn).toContain("classifyStableDestination(asset, chainId, toAddress)");
    expect(fn).toContain("idempotency_key.length > 128");
    expect(fn).toContain("Maximum withdrawal is");
    // KYC + freeze stay in the edge path too (defense in depth).
    expect(fn).toContain("assertAccountNotFrozen");
    expect(fn).toContain("assertKycVerified");
  });

  it("usdt-admin validates transition, fee and config numerics", () => {
    const fn = read("supabase/functions/usdt-admin/index.ts");
    expect(fn).toContain("Unknown withdrawal transition.");
    expect(fn).toContain("Number.isSafeInteger(feeMicro)");
    expect(fn).toContain("daily_withdraw_limit_micro");
    expect(fn).toContain("requireSuperAdmin");
  });

  it("watcher pages addresses, throttles user scans, verifies Tron token", () => {
    const watcher = read("supabase/functions/usdt-watcher/index.ts");
    // Integration: stream A pagination (allDepositAddresses, 500/page)
    // superseded stream C fetchDepositAddresses — same guarantee.
    expect(watcher).toContain("allDepositAddresses");
    expect(watcher).toContain(".range(from,");
    expect(watcher).toContain("USER_SCAN_COOLDOWN_MS");
    const server = read("supabase/functions/_shared/usdt-server.ts");
    expect(server).toContain("token_info?.address");
    expect(server).toContain("fingerprint");
    expect(server).toContain("log.removed === true");
  });

  it("RLS posture from 20261284 is unchanged by this stream", () => {
    const base = read("supabase/migrations/20261284_custodial_usdt.sql");
    expect(base).toContain("GRANT SELECT ON TABLE public.%I TO authenticated");
    expect(base).toContain("withdrawals_enabled boolean NOT NULL DEFAULT false");
    expect(base).toContain("deposits_enabled boolean NOT NULL DEFAULT false");
  });
});
