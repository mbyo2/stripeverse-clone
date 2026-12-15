import { useState } from "react";
import { Globe, MapPin, X } from "lucide-react";
import { cn } from "@/lib/utils";
import {
  scopeForFeature,
  scopeForRoute,
  scopeLabel,
  type FeatureScope,
  type FeatureScopeEntry,
  type FeatureScopeKey,
} from "@/lib/featureScope";

/**
 * ScopeBadge — the small pill that tells a user, before they tap,
 * whether a feature works everywhere or only in Zambia (CEO order
 * 2026-12-15). Classification lives in src/lib/featureScope.ts;
 * this component only renders it.
 *
 * Usage for other workstreams (markets, bill pay, crypto wallet):
 *   <ScopeBadge feature="markets" />        // registry lookup
 *   <ScopeBadge feature="billPayments" />
 *   <ScopeBadge scope="global" />           // ad-hoc, no registry
 *   <ScopeBadge route="/p2p" />             // nav menus by path
 *   <ScopeExplainer />                      // first-visit notice
 *   <ScopeNotice feature="p2p" />           // static line on a page
 *
 * Design: classic PayPal shell tokens only — navy (#003087) pill
 * with white text for Global, gold (#FFC439) pill with near-black
 * text for Zambia only, navy/gold outline for select countries.
 * The same tokens carry both modes (navy deepens in dark mode,
 * gold is constant), so the badge is legible on light and dark
 * surfaces with no white page anywhere. Text label always; the
 * lucide icon is decorative SVG, never an emoji or a flag.
 */

const SCOPE_STYLES: Record<FeatureScope, string> = {
  global: "bg-navy text-white border border-transparent",
  "zambia-only": "bg-gold text-gold-foreground border border-transparent",
  "select-countries":
    "bg-transparent text-navy border border-navy dark:text-gold dark:border-gold",
};

export interface ScopeBadgeProps {
  /** Registry key, e.g. "p2p". Takes precedence over `scope`. */
  feature?: FeatureScopeKey;
  /** Route path to resolve through the registry's route map. */
  route?: string;
  /** Ad-hoc scope when the feature has no registry entry yet. */
  scope?: FeatureScope;
  /** Override the pill text (defaults to the registry label). */
  label?: string;
  className?: string;
}

export function ScopeBadge({ feature, route, scope, label, className }: ScopeBadgeProps) {
  const entry: FeatureScopeEntry | null = feature
    ? scopeForFeature(feature)
    : route
      ? scopeForRoute(route)
      : scope
        ? { scope, note: "" }
        : null;
  if (!entry) return null;

  const text = label ?? scopeLabel(entry);
  const Icon = entry.scope === "zambia-only" ? MapPin : Globe;

  return (
    <span
      role="note"
      aria-label={`Availability: ${text}${entry.note ? `. ${entry.note}` : ""}`}
      title={entry.note || text}
      className={cn(
        "inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5",
        "text-[10px] font-semibold leading-4 tracking-wide whitespace-nowrap",
        SCOPE_STYLES[entry.scope],
        className,
      )}
    >
      <Icon className="h-3 w-3" aria-hidden="true" />
      {text}
    </span>
  );
}

const EXPLAINER_STORAGE_KEY = "bmaglass-scope-explainer-dismissed";

/**
 * The one honest explainer line (CEO order 2026-12-15): fiat rails
 * are Zambia-first, Bitcoin is global. There is no country on the
 * profile to target by, so this shows once to every signed-in user
 * on first visit and stays dismissed after that — it never claims
 * to know where the user lives.
 */
export function ScopeExplainer({ className }: { className?: string }) {
  const [dismissed, setDismissed] = useState(() => {
    try {
      return window.localStorage.getItem(EXPLAINER_STORAGE_KEY) === "1";
    } catch {
      return false;
    }
  });
  if (dismissed) return null;

  const dismiss = () => {
    setDismissed(true);
    try {
      window.localStorage.setItem(EXPLAINER_STORAGE_KEY, "1");
    } catch {
      // Private-mode storage failure: the notice simply returns
      // next visit. Nothing money-related depends on it.
    }
  };

  return (
    <div
      role="note"
      className={cn(
        "flex items-start gap-3 rounded-2xl border border-border bg-card px-4 py-3",
        className,
      )}
    >
      <Globe className="mt-0.5 h-4 w-4 shrink-0 text-navy dark:text-gold" aria-hidden="true" />
      <p className="flex-1 text-[13px] leading-5 text-foreground">
        <span className="font-semibold">Bitcoin works everywhere.</span>{" "}
        Your Bitcoin wallet, Lightning, payment links and POS are global.
        Everyday-money features marked{" "}
        <ScopeBadge scope="zambia-only" className="align-middle" /> — mobile
        money, bill pay, selling for kwacha and P2P — run on Zambian rails
        for now, so they need Zambia to complete. More countries are coming;
        your Bitcoin is never limited by them.
      </p>
      <button
        type="button"
        onClick={dismiss}
        aria-label="Dismiss availability notice"
        className="shrink-0 rounded-full p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
      >
        <X className="h-4 w-4" aria-hidden="true" />
      </button>
    </div>
  );
}

/**
 * Static explainer line for a Zambia-only (or select-countries)
 * page header / empty state: what is limited, and the global
 * Bitcoin alternative, in one sentence from the registry note.
 */
export function ScopeNotice({
  feature,
  className,
}: {
  feature: FeatureScopeKey;
  className?: string;
}) {
  const entry = scopeForFeature(feature);
  if (entry.scope === "global") return null;
  return (
    <p className={cn("flex flex-wrap items-center gap-2 text-[13px] text-muted-foreground", className)}>
      <ScopeBadge feature={feature} />
      <span>
        {entry.note} Your Bitcoin wallet works everywhere in the world.
      </span>
    </p>
  );
}

export default ScopeBadge;
