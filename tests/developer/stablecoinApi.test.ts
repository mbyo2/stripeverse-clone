// Stream F (2026-12-20): developer-API stablecoins, webhook events,
// admin PoR/hot-cold/gas data. Behavioural tests for the pure shared
// modules; source pins for the Deno/UI surfaces vitest cannot run.
import { describe, it, expect, vi, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import {
  gasStatus,
  proofOfReserves,
  stablecoinGate,
  stablecoinsFeature,
  STABLECOIN_EVENTS,
  type StablecoinGateFacts,
} from "../../supabase/functions/_shared/stablecoin-api";
import {
  ALLOWED_KEY_SCOPES,
  buildConnectorConfig,
  DEFAULT_KEY_SCOPES,
  sanitizeScopes,
} from "../../supabase/functions/_shared/connector-config";
import {
  claimEventDispatch,
  dispatchStablecoinEvent,
  KNOWN_DEVELOPER_EVENTS,
  webhookSignatureHeader,
} from "../../supabase/functions/_shared/developer-webhooks";

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");
afterEach(() => vi.unstubAllGlobals());

const OFF: StablecoinGateFacts = {
  depositsEnabled: false, withdrawalsEnabled: false, convertEnabled: false,
  evmConfigured: false, tronConfigured: false,
};
const ON: StablecoinGateFacts = {
  depositsEnabled: true, withdrawalsEnabled: true, convertEnabled: true,
  evmConfigured: true, tronConfigured: true,
};

describe("stablecoin gate truth", () => {
  it("sandbox never enables, whatever the flags say", () => {
    for (const op of ["deposit", "withdraw", "convert"] as const) {
      const g = stablecoinGate(op, "sandbox", ON);
      expect(g.state).toBe("sandbox_simulated");
      expect(g.reasonCode).toBe("sandbox_simulation_only");
    }
  });
  it("production deposit: not_configured before not_enabled", () => {
    expect(stablecoinGate("deposit", "production", OFF).state).toBe("not_configured");
    expect(stablecoinGate("deposit", "production", { ...ON, depositsEnabled: false }).state)
      .toBe("not_enabled");
    expect(stablecoinGate("deposit", "production", ON).state).toBe("enabled");
  });
  it("withdraw/convert follow their own flags", () => {
    expect(stablecoinGate("withdraw", "production", { ...ON, withdrawalsEnabled: false }).reasonCode)
      .toBe("stablecoin_withdraw_not_enabled");
    expect(stablecoinGate("convert", "production", { ...ON, convertEnabled: false }).state)
      .toBe("not_enabled");
  });
  it("connector feature mirrors the gate", () => {
    expect(stablecoinsFeature("sandbox", ON).status).toBe("disabled");
    expect(stablecoinsFeature("production", null).reason_code).toBe("stablecoins_not_configured");
    expect(stablecoinsFeature("production", { ...ON, depositsEnabled: false, withdrawalsEnabled: false, convertEnabled: false }).reason_code)
      .toBe("stablecoins_not_enabled");
    expect(stablecoinsFeature("production", ON).status).toBe("enabled");
    const cfg = buildConnectorConfig({
      environment: "production", keyId: "k", keyScopes: [],
      facts: {
        hasBusinessRecord: true, displayName: "B", countryIso: "ZM",
        businessStatus: "active", frozen: false, mobileMoneyToggleOn: false,
        stablecoins: OFF,
      },
    });
    expect(cfg.features.stablecoins).toEqual({
      status: "disabled", reason_code: "stablecoins_not_configured",
    });
  });
});

describe("stablecoin scopes", () => {
  it("issuable but never default; money scopes deliberate", () => {
    for (const sc of ["stablecoins:read", "stablecoins:deposit", "stablecoins:convert", "stablecoins:withdraw"]) {
      expect(ALLOWED_KEY_SCOPES).toContain(sc);
      expect(DEFAULT_KEY_SCOPES).not.toContain(sc);
      expect(sanitizeScopes([sc]).scopes).toEqual([sc]);
    }
    expect(sanitizeScopes(undefined).scopes).not.toContain("stablecoins:withdraw");
    expect(sanitizeScopes(["stablecoins:admin"]).rejected).toEqual(["stablecoins:admin"]);
  });
});

describe("proof of reserves", () => {
  const pool = (over: Record<string, unknown>) => ({
    chain: "tron", observedMicro: 1_000_000, hotMicro: 400_000,
    unsweptMicro: 100_000, coldMicro: 500_000, coldAddress: "Tcold",
    hotAddress: "Thot", observedAt: new Date(1_000_000).toISOString(),
    gasNative: 500, gasObservedAt: null, ...over,
  });
  it("coverage, shortfall, hot share from observed data", () => {
    const por = proofOfReserves({
      pools: [pool({})], liabilitiesMicro: 2_000_000, reservedMicro: 0, nowMs: 1_000_000,
    });
    expect(por.coverageBps).toBe(5000);
    expect(por.shortfallMicro).toBe(1_000_000);
    expect(por.hotShareBps).toBe(4000);
    expect(por.complete).toBe(true);
  });
  it("unobserved chain: coverage unknown, never zero-backed", () => {
    const por = proofOfReserves({
      pools: [pool({ observedMicro: null, hotMicro: null })],
      liabilitiesMicro: 10, reservedMicro: 0, nowMs: 1_000_000,
    });
    expect(por.complete).toBe(false);
    expect(por.coverageBps).toBeNull();
    expect(por.hotMicro).toBeNull();
  });
  it("zero liabilities: coverage undefined, not infinite", () => {
    const por = proofOfReserves({
      pools: [pool({})], liabilitiesMicro: 0, reservedMicro: 0, nowMs: 1_000_000,
    });
    expect(por.coverageBps).toBeNull();
    expect(por.shortfallMicro).toBe(0);
  });
  it("stale observations are named", () => {
    const por = proofOfReserves({
      pools: [pool({ observedAt: new Date(0).toISOString() })],
      liabilitiesMicro: 1, reservedMicro: 0, nowMs: 10_000_000,
    });
    expect(por.staleChains).toEqual(["tron"]);
  });
});

describe("gas status", () => {
  it("unknown stays unknown; floors are per-chain", () => {
    expect(gasStatus("tron", null, true)).toBe("unknown");
    expect(gasStatus("tron", 500, false)).toBe("no_hot_wallet");
    expect(gasStatus("tron", 0, true)).toBe("empty");
    expect(gasStatus("tron", 50, true)).toBe("low");
    expect(gasStatus("ethereum", 0.5, true)).toBe("ok");
  });
});

describe("stablecoin webhook events", () => {
  it("all five events are known/subscribable", () => {
    for (const ev of STABLECOIN_EVENTS) expect(KNOWN_DEVELOPER_EVENTS).toContain(ev);
  });
  it("claim is exactly-once and fail-closed", async () => {
    const seen = new Set<string>();
    const db = {
      from: () => ({
        insert: (row: { event_key: string }) => {
          if (seen.has(row.event_key)) return Promise.resolve({ error: { code: "23505" } });
          seen.add(row.event_key);
          return Promise.resolve({ error: null });
        },
      }),
    };
    expect(await claimEventDispatch(db, "stablecoin.deposit.credited:d1", "u")).toBe(true);
    expect(await claimEventDispatch(db, "stablecoin.deposit.credited:d1", "u")).toBe(false);
    const broken = { from: () => ({ insert: () => Promise.resolve({ error: { code: "500", message: "x" } }) }) };
    expect(await claimEventDispatch(broken, "k", "u")).toBe(false);
  });
  it("dispatch signs t/v1 and only to live subscribed endpoints", async () => {
    const calls: Array<{ url: string; init: { headers: Record<string, string>; body: string } }> = [];
    vi.stubGlobal("fetch", async (url: string, init: never) => {
      calls.push({ url, init });
      return { ok: true, status: 200, text: async () => "" };
    });
    const deliveries: Array<Record<string, unknown>> = [];
    const hooks = [
      { id: "h1", user_id: "u", url: "https://a.example/h", secret: "s1", events: ["stablecoin.withdrawal.queued"], is_active: true, environment: "live" },
      { id: "h2", user_id: "u", url: "https://b.example/h", secret: "s2", events: ["stablecoin.withdrawal.queued"], is_active: true, environment: "test" },
    ];
    const builder = (table: string) => {
      let op = ""; let payload: Record<string, unknown> | null = null;
      const b: Record<string, unknown> = {
        select: () => b, eq: () => b, single: () => b,
        insert: (r: Record<string, unknown>) => { op = "insert"; payload = r; return b; },
        update: (r: Record<string, unknown>) => { op = "update"; payload = r; return b; },
        then: (resolve: (v: unknown) => void) => {
          if (table === "developer_webhooks") return resolve({ data: hooks, error: null });
          if (table === "developer_event_dispatches") return resolve({ error: null });
          if (op === "insert") {
            const row = { id: `del_${deliveries.length + 1}`, ...payload };
            deliveries.push(row);
            return resolve({ data: { id: row.id }, error: null });
          }
          return resolve({ data: null, error: null });
        },
      };
      return b;
    };
    const sent = await dispatchStablecoinEvent(
      { from: builder }, "u", "stablecoin.withdrawal.queued", { withdrawal_id: "w1" }, "w1",
    );
    expect(sent).toBe(true);
    expect(calls.map((c) => c.url)).toEqual(["https://a.example/h"]);
    const sig = calls[0].init.headers["X-BMaGlass-Signature"];
    expect(sig).toMatch(/^t=\d+,v1=[0-9a-f]{64}$/);
    const t = Number(sig.split(",")[0].slice(2));
    expect(await webhookSignatureHeader("s1", calls[0].init.body, t)).toBe(sig);
    expect(deliveries).toHaveLength(1);
  });
});

describe("source pins: API surface + segregation + docs", () => {
  const api = read("../../supabase/functions/developer-api/index.ts");
  it("routes exist with scopes, live-only money, required idempotency", () => {
    for (const needle of [
      'resource === "stablecoins"',
      '"stablecoins:read"', '"stablecoins:deposit"',
      '"stablecoins:withdraw"', '"stablecoins:convert"',
      "idempotency_key_required", "usdt_reserve_withdrawal",
      "usdt_execute_convert", "ensureUsdtDepositAddresses",
      "test_mode_read_only", "kyc_required",
    ]) expect(api, needle).toContain(needle);
  });
  it("emitters wired in watcher/admin/app paths", () => {
    expect(read("../../supabase/functions/usdt-watcher/index.ts"))
      .toContain("stablecoin.deposit.credited");
    expect(read("../../supabase/functions/usdt-admin/index.ts"))
      .toContain("stablecoin.withdrawal.confirmed");
    expect(read("../../supabase/functions/usdt-withdraw/index.ts"))
      .toContain("stablecoin.withdrawal.queued");
    expect(read("../../supabase/functions/usdt-convert/index.ts"))
      .toContain("stablecoin.convert.completed");
  });
  it("docs + openapi tell the gated truth, no USDC claim", () => {
    const openapi = JSON.parse(read("../../public/openapi.json"));
    for (const path of ["/stablecoins", "/stablecoins/deposit-address",
      "/stablecoins/withdrawals", "/stablecoins/convert", "/stablecoins/convert/quote"]) {
      expect(openapi.paths[path], path).toBeTruthy();
    }
    expect(openapi.info.description).toContain("no USDC");
    const ref = read("../../src/components/business/docs/ApiReference.tsx");
    expect(ref).toContain("not_configured/not_enabled");
    expect(ref).not.toMatch(/USDC (is|are) (available|supported|live)/);
  });
  it("migration adds nullable split columns + service-role v2 RPC", () => {
    const sql = read("../../supabase/migrations/20261294_usdt_pool_hot_cold_gas.sql");
    for (const needle of ["hot_balance_micro", "cold_wallet_address",
      "gas_balance_native", "usdt_set_pool_observation_v2",
      "REVOKE EXECUTE", "TO service_role"]) {
      expect(sql, needle).toContain(needle);
    }
    expect(sql).not.toMatch(/hot_balance_micro bigint NOT NULL/);
  });
  it("key UI never pre-checks money scopes", () => {
    const ui = read("../../src/pages/API.tsx");
    expect(ui).toContain("DEFAULT_GEN_SCOPES");
    expect(ui).not.toContain("useState<string[]>(AVAILABLE_SCOPES)");
  });
});
