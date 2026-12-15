// Scope registry pins (CEO order 2026-12-15): the Zambia-only vs
// Global classification is a user-facing honesty claim, so the
// load-bearing entries are pinned here. If a rail genuinely opens
// to another country, update the registry AND this test in the
// same change — never let the badge drift from the code.

import { describe, it, expect } from "vitest";
import {
  FEATURE_SCOPE,
  ROUTE_FEATURE_SCOPE,
  SCOPE_LABELS,
  scopeForRoute,
  scopeLabel,
} from "../../src/lib/featureScope";

describe("feature scope registry", () => {
  it("Bitcoin core is global — the wallet is for everyone in the world", () => {
    for (const key of [
      "bitcoinWallet",
      "selfCustodyWallet",
      "lightning",
      "externalWallet",
      "markets",
      "paymentLinks",
      "bitcoinPos",
      "developers",
      "connectors",
      "subAccounts",
    ] as const) {
      expect(FEATURE_SCOPE[key].scope, key).toBe("global");
    }
  });

  it("Zambian fiat rails are Zambia only", () => {
    for (const key of [
      "mobileMoney",
      "sellForZmw",
      "billPayments",
      "zmwWallet",
      "bankTransfers",
      "collectPayments",
    ] as const) {
      expect(FEATURE_SCOPE[key].scope, key).toBe("zambia-only");
    }
  });

  it("P2P is Zambia only today: ZMW-priced, Zambian mobile money/bank", () => {
    expect(FEATURE_SCOPE.p2p.scope).toBe("zambia-only");
    expect(scopeForRoute("/p2p")?.scope).toBe("zambia-only");
  });

  it("third-party coverage is select-countries, never claimed global", () => {
    expect(FEATURE_SCOPE.paypal.scope).toBe("select-countries");
    expect(FEATURE_SCOPE.moonpayBuy.scope).toBe("select-countries");
    // Cards have no country rule in code and are not public yet —
    // the badge must not imply availability anywhere.
    expect(FEATURE_SCOPE.virtualCards.label).toBe("Coming soon");
  });

  it("every entry carries a plain-language note and a resolvable label", () => {
    for (const [key, entry] of Object.entries(FEATURE_SCOPE)) {
      expect(entry.note.length, key).toBeGreaterThan(20);
      expect(scopeLabel(entry).length, key).toBeGreaterThan(0);
      expect(SCOPE_LABELS[entry.scope], key).toBeTruthy();
    }
  });

  it("route map only points at real registry entries", () => {
    for (const [route, key] of Object.entries(ROUTE_FEATURE_SCOPE)) {
      expect(FEATURE_SCOPE[key], route).toBeTruthy();
      expect(scopeForRoute(route)).toBe(FEATURE_SCOPE[key]);
    }
    expect(scopeForRoute("/dashboard")).toBeNull();
    expect(scopeForRoute("/admin/users")).toBeNull();
  });
});
