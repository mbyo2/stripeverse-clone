// Build-time SEO shells for BMaGlass Pay's public routes (2026-12-21).
//
// The SPA shell (dist/index.html) carries the homepage canonical/title/og
// tags. Serving that identical shell for every route made each public page
// declare the homepage as its canonical, so search engines treated them as
// duplicates of "/" and would not index them as themselves. Client-side
// applyPageMeta() fixes the head after JS runs, but a crawler's first wave
// (and most AI crawlers) never runs the JS.
//
// This script runs after `vite build` (see package.json "build") and writes
// one static shell per public route — dist/<route>.html, served at the
// extensionless URL via vercel.json "cleanUrls" — with that route's own
// canonical, title, description and og/twitter tags, taken from the single
// source of truth in src/lib/pageMeta.ts. It also writes dist/404.html
// (noindex, no canonical): with route-scoped rewrites in vercel.json,
// unknown paths fall through to it and return a real HTTP 404 while still
// booting the SPA, which renders the NotFound page.
//
// It fails the build (exit 1) if pageMeta, the sitemap and the shell drift
// apart, so a new public route cannot silently ship with homepage meta.

import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const SITE_URL = "https://bmaglasspay.online";

/** Parse PUBLIC_PAGE_META out of src/lib/pageMeta.ts (plain string literals). */
export function parsePageMeta(source) {
  const defaults = {};
  for (const name of ["DEFAULT_TITLE", "DEFAULT_DESCRIPTION"]) {
    const m = source.match(new RegExp(`${name} =\\s*("(?:[^"\\\\]|\\\\.)*")`));
    if (!m) throw new Error(`prerender-seo: ${name} not found in pageMeta.ts`);
    defaults[name] = JSON.parse(m[1]);
  }
  const meta = {};
  const entry =
    /"(\/[^"]*)":\s*\{\s*title:\s*("(?:[^"\\]|\\.)*"|DEFAULT_TITLE),\s*description:\s*("(?:[^"\\]|\\.)*"|DEFAULT_DESCRIPTION),?\s*\}/g;
  for (const m of source.matchAll(entry)) {
    meta[m[1]] = {
      title: m[2].startsWith('"') ? JSON.parse(m[2]) : defaults[m[2]],
      description: m[3].startsWith('"') ? JSON.parse(m[3]) : defaults[m[3]],
    };
  }
  if (Object.keys(meta).length === 0) {
    throw new Error("prerender-seo: no PUBLIC_PAGE_META entries parsed from pageMeta.ts");
  }
  return meta;
}

const escapeHtml = (s) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function replaceOnce(html, pattern, replacement, what) {
  if (!pattern.test(html)) throw new Error(`prerender-seo: shell is missing ${what}`);
  return html.replace(pattern, replacement);
}

/**
 * Rewrite the homepage shell's head for one route.
 * `canonicalPath` null => drop the canonical + og:url (404 shell).
 */
export function renderShell(shell, { title, description, canonicalPath, robots }) {
  const url = canonicalPath === null ? null : canonicalPath === "/" ? `${SITE_URL}/` : `${SITE_URL}${canonicalPath}`;
  let html = shell;
  html = replaceOnce(html, /<title>[^<]*<\/title>/, `<title>${escapeHtml(title)}</title>`, "<title>");
  html = replaceOnce(
    html,
    /<meta name="description" content="[^"]*" \/>/,
    `<meta name="description" content="${escapeHtml(description)}" />`,
    "meta description",
  );
  html = replaceOnce(
    html,
    /<meta name="robots" content="[^"]*" \/>/,
    `<meta name="robots" content="${robots}" />`,
    "meta robots",
  );
  if (url === null) {
    html = replaceOnce(html, /\s*<link rel="canonical" href="[^"]*" \/>/, "", "canonical link");
    html = replaceOnce(html, /\s*<meta property="og:url" content="[^"]*" \/>/, "", "og:url");
  } else {
    html = replaceOnce(
      html,
      /<link rel="canonical" href="[^"]*" \/>/,
      `<link rel="canonical" href="${url}" />`,
      "canonical link",
    );
    html = replaceOnce(
      html,
      /<meta property="og:url" content="[^"]*" \/>/,
      `<meta property="og:url" content="${url}" />`,
      "og:url",
    );
  }
  for (const [attr, key, value] of [
    ["property", "og:title", title],
    ["property", "og:description", description],
    ["property", "og:image:alt", title],
    ["name", "twitter:title", title],
    ["name", "twitter:description", description],
    ["name", "twitter:image:alt", title],
  ]) {
    html = replaceOnce(
      html,
      new RegExp(`<meta ${attr}="${key}" content="[^"]*" />`),
      `<meta ${attr}="${key}" content="${escapeHtml(value)}" />`,
      key,
    );
  }
  return html;
}

export function main(root = resolve(dirname(fileURLToPath(import.meta.url)), "..")) {
  const dist = resolve(root, "dist");
  const shellPath = resolve(dist, "index.html");
  if (!existsSync(shellPath)) {
    throw new Error("prerender-seo: dist/index.html missing — run vite build first");
  }
  const shell = readFileSync(shellPath, "utf8");
  const meta = parsePageMeta(readFileSync(resolve(root, "src/lib/pageMeta.ts"), "utf8"));

  // The sitemap and the meta map must name exactly the same public routes.
  const sitemap = readFileSync(resolve(dist, "sitemap.xml"), "utf8");
  const sitemapPaths = [...sitemap.matchAll(/<loc>https:\/\/bmaglasspay\.online([^<]*)<\/loc>/g)].map(
    (m) => m[1] || "/",
  );
  const metaPaths = Object.keys(meta);
  const drift = [
    ...metaPaths.filter((p) => !sitemapPaths.includes(p)),
    ...sitemapPaths.filter((p) => !metaPaths.includes(p)),
  ];
  if (drift.length > 0) {
    throw new Error(`prerender-seo: pageMeta/sitemap route drift: ${drift.join(", ")}`);
  }

  const written = [];
  for (const [path, page] of Object.entries(meta)) {
    if (path === "/") continue; // dist/index.html already is the homepage shell
    const out = resolve(dist, `.${path}.html`);
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(
      out,
      renderShell(shell, { ...page, canonicalPath: path, robots: "index, follow" }),
    );
    written.push(path);
  }

  writeFileSync(
    resolve(dist, "404.html"),
    renderShell(shell, {
      title: "Page not found — BMaGlass Pay",
      description: "This page does not exist on BMaGlass Pay.",
      canonicalPath: null,
      robots: "noindex, nofollow",
    }),
  );
  console.log(`prerender-seo: wrote ${written.length} public shells + 404.html (${written.join(", ")})`);
  return written;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
