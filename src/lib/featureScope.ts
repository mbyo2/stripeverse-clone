/**
 * Feature scope registry — where each BMaGlass Pay feature actually
 * works, classified from the code (CEO order 2026-12-15: show if a
 * feature is just for Zambians so other countries know).
 *
 * BMaGlass Pay is global: the Bitcoin wallet is for everyone in the
 * world, and Zambia is the home base / first fiat-rail market, never
 * the audience limit. The fiat rails that touch Zambian mobile
 * money, Zambian billers, Zambian banks or a ZMW cash-out are
 * Zambia-only today, and the badge must say so plainly instead of
 * letting a user abroad discover it at a dead end.
 *
 * Classification rule used for every entry below (verified in code,
 * 2026-12-15, not assumed):
 * - "global": no country, currency-of-residence or local-rail
 *   restriction in the client or the edge function; a user anywhere
 *   can use it. A ZMW *display/denomination* alone does not make a
 *   Bitcoin feature Zambia-only (POS, payment links), but the note
 *   says so where that is the case.
 * - "zambia-only": the feature settles in ZMW through Zambian rails
 *   (MTN/Airtel/Zamtel mobile money, Lenco, Zambian billers/banks)
 *   or is priced and paid out only in ZMW (P2P, sell-for-ZMW), so in
 *   practice only someone with Zambian rails can complete it.
 * - "select-countries": availability depends on a third party's
 *   country coverage (PayPal, MoonPay) or the feature is not public
 *   yet and no country rule exists in code (virtual cards). The
 *   label override states which, honestly.
 *
 * This registry is presentation only. It never gates a route or a
 * money path; the server-side rules underneath are unchanged.
 */

export type FeatureScope = "global" | "zambia-only" | "select-countries";

export interface FeatureScopeEntry {
  scope: FeatureScope;
  /** Short pill text. Defaults to the scope's standard label. */
  label?: string;
  /**
   * Plain-language reason, shown as the badge's accessible
   * description / tooltip and available to explainer copy.
   */
  note: string;
}

export const SCOPE_LABELS: Record<FeatureScope, string> = {
  global: "Global",
  "zambia-only": "Zambia only",
  "select-countries": "Select countries",
};

export const FEATURE_SCOPE = {
  // ---- Global: the Bitcoin wallet and everything built on it ----
  bitcoinWallet: {
    scope: "global",
    note: "Custodial Bitcoin wallet — send and receive Bitcoin anywhere in the world.",
  },
  selfCustodyWallet: {
    scope: "global",
    note: "Self-custody Bitcoin wallet — your keys, usable anywhere in the world.",
  },
  lightning: {
    scope: "global",
    note: "Lightning send and receive works anywhere in the world.",
  },
  externalWallet: {
    scope: "global",
    note: "Connect an external crypto wallet (including USDT) from anywhere in the world.",
  },
  markets: {
    scope: "global",
    note: "Bitcoin price charts and market data are the same everywhere in the world.",
  },
  paymentLinks: {
    scope: "global",
    note: "Anyone in the world can pay your link with Bitcoin. Link amounts are set in ZMW or USD.",
  },
  bitcoinPos: {
    scope: "global",
    note: "Take Bitcoin payments from customers anywhere. Prices are entered in ZMW and settled in Bitcoin.",
  },
  developers: {
    scope: "global",
    note: "The developer API works anywhere. Mobile-money collection through it is Zambia only.",
  },
  connectors: {
    scope: "global",
    note: "Connectors and SDKs work anywhere. Mobile money appears for businesses registered in Zambia.",
  },
  subAccounts: {
    scope: "global",
    note: "Sub-accounts work anywhere; each holds its own currency wallets.",
  },
  multiCurrency: {
    scope: "global",
    note: "Hold ZMW, USD, EUR, GBP and other currency wallets from anywhere. Cashing ZMW out needs Zambian rails.",
  },
  invoices: {
    scope: "global",
    note: "Invoices are composed in ZMW and can be paid with Bitcoin from anywhere.",
  },
  splitPayments: {
    scope: "global",
    note: "Splits move money between BMaGlass wallets in the payment's own currency, anywhere.",
  },
  settings: {
    scope: "global",
    note: "Your account settings apply wherever you are.",
  },

  // ---- Zambia only: ZMW through Zambian rails ----
  mobileMoney: {
    scope: "zambia-only",
    note: "Mobile money runs on Zambian networks (MTN, Airtel, Zamtel) in ZMW.",
  },
  sellForZmw: {
    scope: "zambia-only",
    note: "Selling Bitcoin pays out in Zambian kwacha (ZMW) to your ZMW wallet.",
  },
  billPayments: {
    scope: "zambia-only",
    note: "Bill pay covers Zambian billers (ZESCO, Lusaka Water, local airtime and TV) in ZMW.",
  },
  zmwWallet: {
    scope: "zambia-only",
    note: "Everyday ZMW money cashes in and out through Zambian mobile money and banks.",
  },
  sendMoney: {
    scope: "zambia-only",
    note: "Send Money moves ZMW between wallets; mobile-money sending is Zambian networks only.",
  },
  transfer: {
    scope: "zambia-only",
    note: "Transfers move ZMW between BMaGlass wallets; cashing out needs Zambian rails.",
  },
  requestMoney: {
    scope: "zambia-only",
    note: "Requests are made and settled in Zambian kwacha (ZMW).",
  },
  qrPayments: {
    scope: "zambia-only",
    note: "In-app QR payments settle in Zambian kwacha (ZMW) only.",
  },
  p2p: {
    scope: "zambia-only",
    note: "P2P trades are priced in ZMW and paid by Zambian mobile money or bank transfer.",
  },
  bankTransfers: {
    scope: "zambia-only",
    note: "Saved banks are Zambian banks, and transfers are in ZMW. Bank transfers are not live yet.",
  },
  collectPayments: {
    scope: "zambia-only",
    note: "Collecting by mobile money runs on Zambian networks in ZMW.",
  },
  escrow: {
    scope: "zambia-only",
    note: "Escrow amounts are held and released in Zambian kwacha (ZMW).",
  },
  savings: {
    scope: "zambia-only",
    note: "Savings goals hold Zambian kwacha (ZMW).",
  },
  bulkPayments: {
    scope: "zambia-only",
    note: "Bulk payments pay ZMW to Zambian phone numbers and wallets.",
  },
  agentNetwork: {
    scope: "zambia-only",
    note: "Agents are in Zambia and handle Zambian kwacha (ZMW).",
  },
  ussdAccess: {
    scope: "zambia-only",
    note: "USSD runs on Zambian mobile networks. It is not live yet.",
  },

  // ---- Select countries: third-party coverage or not public yet ----
  fiatWallet: {
    scope: "select-countries",
    label: "Zambia + PayPal countries",
    note: "Everyday ZMW money is Zambia only. PayPal funding and USD withdrawals work where PayPal operates.",
  },
  paypal: {
    scope: "select-countries",
    label: "PayPal countries",
    note: "PayPal works where PayPal operates, and pays out in USD — never in ZMW.",
  },
  moonpayBuy: {
    scope: "select-countries",
    label: "Select countries",
    note: "Buying Bitcoin by card through MoonPay depends on MoonPay's country coverage. Purchases are in USD.",
  },
  virtualCards: {
    scope: "select-countries",
    label: "Coming soon",
    note: "Virtual cards are not available to the public yet, in any country.",
  },
  receivingAccounts: {
    scope: "select-countries",
    label: "Select countries",
    note: "Receiving accounts depend on the currency and the country coverage behind it.",
  },
} as const satisfies Record<string, FeatureScopeEntry>;

export type FeatureScopeKey = keyof typeof FEATURE_SCOPE;

/**
 * Route → feature, for nav/menu badges. Only routes whose scope a
 * user needs to know before tapping are listed; neutral account
 * surfaces (dashboard, transactions, analytics, admin) carry no
 * badge rather than a meaningless "Global" on everything.
 */
export const ROUTE_FEATURE_SCOPE: Record<string, FeatureScopeKey> = {
  "/bitcoin-wallet": "bitcoinWallet",
  "/bitcoin-wallet/self-custody": "selfCustodyWallet",
  "/wallet/crypto": "externalWallet",
  "/markets": "markets",
  "/p2p": "p2p",
  "/wallet": "fiatWallet",
  "/multi-currency": "multiCurrency",
  "/sub-accounts": "subAccounts",
  "/transfer": "transfer",
  "/send-money": "sendMoney",
  "/request-money": "requestMoney",
  "/bank-transfers": "bankTransfers",
  "/bulk-payments": "bulkPayments",
  "/qr-payments": "qrPayments",
  "/card/new": "virtualCards",
  "/savings": "savings",
  "/collect-payments": "collectPayments",
  "/payment-links": "paymentLinks",
  "/pos": "bitcoinPos",
  "/split-payments": "splitPayments",
  "/invoices": "invoices",
  "/escrow": "escrow",
  "/bill-payments": "billPayments",
  "/agent-network": "agentNetwork",
  "/ussd-access": "ussdAccess",
  "/receiving-accounts": "receivingAccounts",
  "/developers": "developers",
  "/developers/connectors": "connectors",
};

export function scopeForFeature(feature: FeatureScopeKey): FeatureScopeEntry {
  return FEATURE_SCOPE[feature];
}

export function scopeForRoute(path: string): FeatureScopeEntry | null {
  const key = ROUTE_FEATURE_SCOPE[path];
  return key ? FEATURE_SCOPE[key] : null;
}

export function scopeLabel(entry: FeatureScopeEntry): string {
  return entry.label ?? SCOPE_LABELS[entry.scope];
}
