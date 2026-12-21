// SEO indexing pins (2026-12-21): the SPA shell used to serve the homepage
// canonical/title for every URL, www redirected with a temporary 307,
// trailing-slash twins returned 200, unknown URLs soft-200'd, and robots.txt
// disallowed nothing. These pins keep the fix from drifting:
//   1. Build-time prerendered shells per public route (scripts/prerender-seo.mjs)
//      with self-canonical/title/og, plus a noindex 404.html.
//   2. vercel.json: trailingSlash false, cleanUrls, permanent www + legal
//      alias redirects, route-scoped rewrites (no catch-all soft-404), and
//      X-Robots-Tag: noindex on every non-public route.
//   3. robots.txt disallows every non-public route and no public route.
//   4. Client meta resolution: public = indexable self-canonical,
//      app/auth/payment/unknown = noindex with no canonical.
// Adding a route to AnimatedRoutes without updating vercel.json/robots.txt
// (or a public route without pageMeta/sitemap) fails here on purpose.

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { PUBLIC_PAGE_META, SITEMAP_PATHS, SITE_URL, resolvePageMeta } from "../../src/lib/pageMeta";
// @ts-expect-error plain .mjs build script, no type declarations
import { parsePageMeta, renderShell } from "../../scripts/prerender-seo.mjs";

const read = (p: string) => readFileSync(resolve(process.cwd(), p), "utf8");

const routes = [
  ...new Set(
    [...read("src/components/AnimatedRoutes.tsx").matchAll(/<Route path="([^"]+)"/g)].map(
      (m) => m[1],
    ),
  ),
].filter((r) => r !== "*");
const ALIAS_REDIRECTS: Record<string, string> = {
  "/privacy": "/privacy-policy",
  "/terms": "/terms-of-service",
};
const privateRoutes = routes.filter(
  (r) => !(r in PUBLIC_PAGE_META) && !(r in ALIAS_REDIRECTS),
);
/** A concrete URL for a route pattern (dynamic segments filled in). */
const sample = (route: string) =>
  route.replace(/:[^/]+/g, "sample123").replace(/\/\*$/, "/sample123");

const vercel = JSON.parse(read("vercel.json"));

/** Does a vercel.json source pattern match this path? (exact, :param, /(.*)) */
function sourceMatches(source: string, path: string): boolean {
  const pattern = source
    .split("/")
    .map((seg) =>
      seg === "(.*)" ? ".*" : seg.startsWith(":") ? "[^/]+" : seg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
    )
    .join("/");
  return new RegExp(`^${pattern}$`).test(path);
}

describe("prerendered public shells", () => {
  it("build runs the prerender script after vite build", () => {
    const pkg = JSON.parse(read("package.json"));
    expect(pkg.scripts.build).toBe("vite build && node scripts/prerender-seo.mjs");
  });

  it("script parses exactly the pageMeta routes from source", () => {
    const parsed = parsePageMeta(read("src/lib/pageMeta.ts"));
    expect(Object.keys(parsed).sort()).toEqual([...SITEMAP_PATHS].sort());
    for (const [path, meta] of Object.entries(PUBLIC_PAGE_META)) {
      expect(parsed[path], path).toEqual(meta);
    }
  });

  it("each public shell carries its own canonical/title/og, never the homepage's", () => {
    const shell = read("index.html");
    for (const [path, meta] of Object.entries(PUBLIC_PAGE_META)) {
      if (path === "/") continue;
      const html = renderShell(shell, { ...meta, canonicalPath: path, robots: "index, follow" });
      expect(html, path).toContain(`<link rel="canonical" href="${SITE_URL}${path}" />`);
      expect(html, path).toContain(`<meta property="og:url" content="${SITE_URL}${path}" />`);
      expect(html, path).not.toContain(`<link rel="canonical" href="${SITE_URL}/" />`);
      expect(html, path).toContain('<meta name="robots" content="index, follow" />');
      // The SPA bundle reference survives, so the page still boots.
      expect(html, path).toContain('src="/src/main.tsx"');
    }
  });

  it("404 shell is noindex with no canonical", () => {
    const html = renderShell(read("index.html"), {
      title: "Page not found — BMaGlass Pay",
      description: "This page does not exist on BMaGlass Pay.",
      canonicalPath: null,
      robots: "noindex, nofollow",
    });
    expect(html).toContain('<meta name="robots" content="noindex, nofollow" />');
    expect(html).not.toContain('rel="canonical"');
    expect(html).not.toContain('property="og:url"');
  });
});

describe("vercel.json routing", () => {
  it("one canonical URL form: no trailing slash, clean URLs for the shells", () => {
    expect(vercel.trailingSlash).toBe(false);
    expect(vercel.cleanUrls).toBe(true);
  });

  it("www and legal aliases redirect permanently (308), never temporary", () => {
    const www = vercel.redirects.find((r: any) =>
      r.has?.some((h: any) => h.type === "host" && h.value === "www.bmaglasspay.online"),
    );
    expect(www).toBeTruthy();
    expect(www.permanent).toBe(true);
    expect(www.destination).toBe("https://bmaglasspay.online/:path*");
    for (const [from, to] of Object.entries(ALIAS_REDIRECTS)) {
      const r = vercel.redirects.find((x: any) => x.source === from);
      expect(r, from).toMatchObject({ destination: to, permanent: true });
    }
  });

  it("no catch-all rewrite: unknown paths get a real 404", () => {
    const sources = vercel.rewrites.map((r: any) => r.source);
    expect(sources).not.toContain("/(.*)");
    expect(sources).not.toContain("/:path*");
    for (const unknown of ["/this-page-does-not-exist", "/blog/some-post", "/auth", "/signup"]) {
      expect(
        sources.some((s: string) => sourceMatches(s, unknown)),
        unknown,
      ).toBe(false);
    }
  });

  it("every non-public route still rewrites to the SPA (deep links keep working)", () => {
    const sources = vercel.rewrites.map((r: any) => r.source);
    for (const route of privateRoutes) {
      expect(
        sources.some((s: string) => sourceMatches(s, sample(route))),
        route,
      ).toBe(true);
    }
    // Payment links specifically — the money path must never 404.
    for (const link of ["/pay/abc123", "/invoice/abc123", "/request/abc123", "/checkout", "/checkout/abc123"]) {
      expect(sources.some((s: string) => sourceMatches(s, link)), link).toBe(true);
    }
    for (const r of vercel.rewrites) expect(r.destination).toBe("/index.html");
  });

  it("every non-public route carries X-Robots-Tag noindex; no public route does", () => {
    const noindexSources = vercel.headers
      .filter((h: any) =>
        h.headers.some((x: any) => x.key === "X-Robots-Tag" && x.value.includes("noindex")),
      )
      .map((h: any) => h.source);
    expect(noindexSources.length).toBeGreaterThan(0);
    for (const route of privateRoutes) {
      expect(
        noindexSources.some((s: string) => sourceMatches(s, sample(route))),
        route,
      ).toBe(true);
    }
    for (const pub of SITEMAP_PATHS) {
      expect(
        noindexSources.some((s: string) => sourceMatches(s, pub)),
        pub,
      ).toBe(false);
    }
  });
});

describe("robots.txt coverage", () => {
  const disallows = [...read("public/robots.txt").matchAll(/^Disallow: (\S+)$/gm)].map((m) => m[1]);
  const blocked = (path: string) =>
    disallows.some((d) => (d.endsWith("$") ? path === d.slice(0, -1) : path.startsWith(d)));

  it("blocks every non-public route", () => {
    for (const route of privateRoutes) {
      expect(blocked(sample(route)), route).toBe(true);
    }
  });

  it("blocks no public route (incl. /business, /api, /privacy-policy)", () => {
    for (const pub of SITEMAP_PATHS) expect(blocked(pub), pub).toBe(false);
    // Redirect aliases stay crawlable so engines can follow the 308.
    for (const alias of Object.keys(ALIAS_REDIRECTS)) expect(blocked(alias), alias).toBe(false);
  });
});

describe("client meta resolution", () => {
  it("public routes are indexable with self-canonical (trailing slash normalised)", () => {
    for (const path of SITEMAP_PATHS) {
      const meta = resolvePageMeta(path);
      expect(meta.indexable, path).toBe(true);
      expect(meta.canonicalUrl, path).toBe(path === "/" ? `${SITE_URL}/` : `${SITE_URL}${path}`);
      expect(resolvePageMeta(`${path}/`).canonicalUrl, path).toBe(meta.canonicalUrl);
    }
  });

  it("app, auth, payment and unknown routes are noindex with no canonical", () => {
    for (const path of ["/login", "/dashboard", "/admin/users", "/pay/abc123", "/nope"]) {
      const meta = resolvePageMeta(path);
      expect(meta.indexable, path).toBe(false);
      expect(meta.canonicalUrl, path).toBeNull();
    }
  });
});
