// Per-route SEO / AI-search metadata for BMaGlass Pay's public pages.
//
// There is no head-management library in this stack, so this module is
// the single source of truth: AnimatedRoutes calls applyPageMeta() on
// every navigation, which updates document.title, the meta description,
// the canonical link and the Open Graph / Twitter tags to match the
// route. scripts/prerender-seo.mjs reads this same map at build time and
// writes a static shell per public route (dist/<route>.html) so crawlers
// that never run JS still see each page's own canonical/title/og tags
// instead of the homepage's. Keep every entry a plain string literal —
// the prerender parser depends on it, and the build fails on drift.
// Authenticated app routes are deliberately absent: they are noindex
// (here, in robots.txt and via the X-Robots-Tag header in vercel.json)
// and excluded from the sitemap. Copy rules (standing): wallet first,
// global audience, and no pricing claims of any kind in metadata.

export interface PageMeta {
  title: string;
  description: string;
}

export const SITE_NAME = "BMaGlass Pay";
export const SITE_URL = "https://bmaglasspay.online";
export const DEFAULT_TITLE = "BMaGlass Pay — Bitcoin Wallet & Payments for Everyone";
export const DEFAULT_DESCRIPTION =
  "BMaGlass Pay is a Bitcoin wallet and payments platform for everyone, everywhere. Sell, send and receive Bitcoin — in a custodial wallet or your own self-custody wallet — and pay or get paid by payment link, PayPal or Bitcoin.";

export const PUBLIC_PAGE_META: Record<string, PageMeta> = {
  "/": {
    title: DEFAULT_TITLE,
    description: DEFAULT_DESCRIPTION,
  },
  "/about": {
    title: "About BMaGlass Pay — Bitcoin Wallet & Payments, Built in Lusaka for the World",
    description:
      "BMaGlass Pay is a global Bitcoin wallet and payments platform founded by Mabvuto Banda in Lusaka, Zambia. Learn what BMaGlass Pay is, who it is for, and how its Bitcoin wallet, P2P marketplace and payment tools work.",
  },
  "/bank-of-zambia": {
    title: "A Proposal for the Bank of Zambia — Bitcoin Infrastructure & a Digital Kwacha | BMaGlass Pay",
    description:
      "BMaGlass Pay proposes to the Bank of Zambia: regulated routes for Zambia to access and hold Bitcoin assets, Zambian-built Bitcoin wallet infrastructure, and a ZMW digital coin issued and backed under Bank of Zambia authority. A proposal only — no licence, partnership or endorsement, and the proposed coin does not exist.",
  },
  "/pricing": {
    title: "Pricing — BMaGlass Pay",
    description:
      "How BMaGlass Pay pricing works: no subscription plans — you only pay in connection with transactions you actually make through the Bitcoin wallet and payments platform.",
  },
  "/markets": {
    title: "Markets — Live Crypto Prices & Charts | BMaGlass Pay",
    description:
      "Live Bitcoin and crypto prices, price charts, a watchlist and price alerts — free for everyone, everywhere, from BMaGlass Pay, the global Bitcoin wallet and payments platform.",
  },
  "/business": {
    title: "BMaGlass Pay for Business — Accept Bitcoin Payments",
    description:
      "Businesses and merchants use BMaGlass Pay to accept Bitcoin payments, share payment links and use Bitcoin POS, with a Bitcoin wallet at the centre. Mobile-money collection in Zambia runs through a merchant's own connected gateway account and is in sandbox testing today.",
  },
  "/compliance": {
    title: "Compliance — BMaGlass Pay",
    description:
      "BMaGlass Pay's regulatory status stated plainly: no Bank of Zambia licence or authorisation is held today, guidance from the Bank is awaited after we shared a service breakdown, balances are not insured deposits, and features that depend on approvals stay honestly disabled until they are real.",
  },
  "/developers": {
    title: "Developers — BMaGlass Pay API, SDKs & Connectors",
    description:
      "Build on BMaGlass Pay: API keys, SDKs, webhooks and ready-made connectors for accepting Bitcoin and wallet payments in your own product or online store.",
  },
  "/developers/connectors": {
    title: "Connectors — BMaGlass Pay for WooCommerce, Odoo, Magento & More",
    description:
      "Ready-made BMaGlass Pay connectors and plugins for popular platforms, so merchants can accept Bitcoin and wallet payments from their existing store or system.",
  },
  "/api": {
    title: "API — BMaGlass Pay",
    description:
      "The BMaGlass Pay API for Bitcoin wallet and payments integration: payment links, checkouts, webhooks and merchant collections, documented for developers.",
  },
  "/sdk-docs": {
    title: "SDK Documentation — BMaGlass Pay",
    description:
      "SDK documentation for integrating BMaGlass Pay Bitcoin wallet payments into websites and applications.",
  },
  "/blog": {
    title: "Blog — BMaGlass Pay",
    description:
      "Guides and explainers from BMaGlass Pay on Bitcoin, wallets and getting paid. No articles are published yet.",
  },
  "/transparency": {
    title: "Transparency — BMaGlass Pay",
    description:
      "How BMaGlass Pay holds Bitcoin, what is live today and what is not, and the risks of custodial and self-custody wallets — stated plainly.",
  },
  "/faq": {
    title: "FAQ — BMaGlass Pay Bitcoin Wallet & Payments",
    description:
      "Answers to common questions about BMaGlass Pay: the Bitcoin wallet, self-custody, the P2P Bitcoin marketplace, payment links, Bitcoin POS and PayPal payments.",
  },
  "/help": {
    title: "Help Centre — BMaGlass Pay",
    description:
      "Help and guidance for using BMaGlass Pay: setting up your Bitcoin wallet, sending and receiving Bitcoin, payment links, P2P trades and account security.",
  },
  "/support": {
    title: "Support — BMaGlass Pay",
    description:
      "Contact BMaGlass Pay support for help with your Bitcoin wallet, payments, P2P trades, merchant tools and account questions.",
  },
  "/contact": {
    title: "Contact — BMaGlass Pay",
    description:
      "Get in touch with BMaGlass Pay — the global Bitcoin wallet and payments platform headquartered in Lusaka, Zambia and serving users worldwide.",
  },
  "/privacy-policy": {
    title: "Privacy Policy — BMaGlass Pay",
    description:
      "How BMaGlass Pay collects, uses and protects personal data across its Bitcoin wallet and payments platform.",
  },
  "/terms-of-service": {
    title: "Terms of Service — BMaGlass Pay",
    description:
      "The terms that govern use of BMaGlass Pay, the Bitcoin wallet and payments platform for everyone, everywhere.",
  },
};

/** Public routes that belong in sitemap.xml — keep in step with PUBLIC_PAGE_META. */
export const SITEMAP_PATHS: string[] = Object.keys(PUBLIC_PAGE_META);

function upsertMeta(selector: string, attr: "name" | "property", key: string, content: string) {
  let el = document.head.querySelector<HTMLMetaElement>(selector);
  if (!el) {
    el = document.createElement("meta");
    el.setAttribute(attr, key);
    document.head.appendChild(el);
  }
  el.setAttribute("content", content);
}

export interface ResolvedPageMeta extends PageMeta {
  /** True only for the public sitemap routes; app/auth/payment/unknown are noindex. */
  indexable: boolean;
  /** Self-canonical URL for indexable routes, null otherwise. */
  canonicalUrl: string | null;
}

/** Resolve the meta for a pathname (trailing slashes normalise to the canonical form). */
export function resolvePageMeta(pathname: string): ResolvedPageMeta {
  const path = pathname.replace(/\/+$/, "") || "/";
  const meta = PUBLIC_PAGE_META[path];
  if (!meta) {
    return {
      title: DEFAULT_TITLE,
      description: DEFAULT_DESCRIPTION,
      indexable: false,
      canonicalUrl: null,
    };
  }
  return {
    ...meta,
    indexable: true,
    canonicalUrl: path === "/" ? `${SITE_URL}/` : `${SITE_URL}${path}`,
  };
}

/** Apply the meta for a pathname; non-public routes become noindex with no canonical. */
export function applyPageMeta(pathname: string): void {
  if (typeof document === "undefined") return;
  const meta = resolvePageMeta(pathname);

  document.title = meta.title;
  upsertMeta('meta[name="description"]', "name", "description", meta.description);
  upsertMeta(
    'meta[name="robots"]',
    "name",
    "robots",
    meta.indexable ? "index, follow" : "noindex, nofollow",
  );
  upsertMeta('meta[property="og:title"]', "property", "og:title", meta.title);
  upsertMeta('meta[property="og:description"]', "property", "og:description", meta.description);
  upsertMeta('meta[name="twitter:title"]', "name", "twitter:title", meta.title);
  upsertMeta('meta[name="twitter:description"]', "name", "twitter:description", meta.description);

  const canonical = document.head.querySelector<HTMLLinkElement>('link[rel="canonical"]');
  const ogUrl = document.head.querySelector<HTMLMetaElement>('meta[property="og:url"]');
  if (meta.canonicalUrl) {
    if (canonical) {
      canonical.setAttribute("href", meta.canonicalUrl);
    } else {
      const el = document.createElement("link");
      el.setAttribute("rel", "canonical");
      el.setAttribute("href", meta.canonicalUrl);
      document.head.appendChild(el);
    }
    upsertMeta('meta[property="og:url"]', "property", "og:url", meta.canonicalUrl);
  } else {
    // A private/unknown page must not declare any canonical — least of all
    // the homepage's, which is what the static shell used to claim.
    canonical?.remove();
    ogUrl?.remove();
  }
}
