import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { ScopeBadge } from "@/components/ScopeBadge";
import { paymentMethodTypeLabel } from "@/utils/p2pUi";
import {
  P2P_ASSETS,
  P2P_COUNTRIES,
  P2P_CURRENCIES,
  assetMeta,
  type MarketplaceFilters as Filters,
  type MarketplaceSort,
  type P2pAsset,
} from "@/utils/p2pMarketplace";

/**
 * Binance-style filter bar: buy/sell, asset, country, currency,
 * payment method, amount, sort. Non-live options stay visible but
 * are labelled honestly (USDT/USDC "not live", other countries
 * disabled) — selecting a non-live asset shows its empty state
 * with the reason, never invented ads. Dark/mobile: wraps, every
 * control full-width on small screens.
 */
export default function MarketplaceFilters({
  filters,
  onChange,
  resultCount,
}: {
  filters: Filters;
  onChange: (next: Filters) => void;
  resultCount: number;
}) {
  const set = (patch: Partial<Filters>) => onChange({ ...filters, ...patch });
  const meta = assetMeta(filters.asset);

  return (
    <div className="mb-6 space-y-4 rounded-2xl border border-border bg-card p-4">
      <div className="flex flex-wrap items-center gap-3">
        <div
          className="flex rounded-full bg-secondary p-1"
          role="group"
          aria-label="I want to buy or sell"
        >
          {(["buy", "sell"] as const).map((intent) => (
            <Button
              key={intent}
              variant={filters.intent === intent ? "default" : "ghost"}
              size="sm"
              className="rounded-full px-4"
              aria-pressed={filters.intent === intent}
              onClick={() => set({ intent })}
            >
              {intent === "buy" ? "Buy" : "Sell"}
            </Button>
          ))}
        </div>

        <div className="flex flex-wrap gap-1.5" role="group" aria-label="Asset">
          {P2P_ASSETS.map((a) => (
            <Button
              key={a.asset}
              variant={filters.asset === a.asset ? "default" : "outline"}
              size="sm"
              className="rounded-full px-3"
              aria-pressed={filters.asset === a.asset}
              onClick={() => set({ asset: a.asset as P2pAsset })}
            >
              {a.asset}
              {a.availability !== "live" && (
                <span className="ml-1.5 text-[10px] font-semibold uppercase tracking-wide opacity-80">
                  {a.availability === "planned" ? "Planned" : "Not live"}
                </span>
              )}
            </Button>
          ))}
        </div>

        <ScopeBadge
          scope={filters.asset === "BTC" ? "zambia-only" : "global"}
          label={
            filters.asset === "BTC"
              ? "Zambia only (kwacha leg)"
              : meta.availability === "live"
                ? "Global"
                : "Not live yet"
          }
        />
        <span className="ml-auto text-xs text-muted-foreground" role="status">
          {meta.availability === "live"
            ? `${resultCount} ad${resultCount === 1 ? "" : "s"}`
            : "No ads — not live"}
        </span>
      </div>

      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
        <div className="space-y-1.5">
          <Label htmlFor="p2p-country">Country</Label>
          <Select value={filters.country} onValueChange={(v) => set({ country: v })}>
            <SelectTrigger id="p2p-country" className="h-9 w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {P2P_COUNTRIES.map((c) => (
                <SelectItem key={c.code} value={c.code} disabled={c.availability !== "live"}>
                  {c.label}
                  {c.availability !== "live" ? " — coming later" : ""}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>

        <div className="space-y-1.5">
          <Label htmlFor="p2p-currency">Currency</Label>
          <Select value={filters.currency} onValueChange={(v) => set({ currency: v })}>
            <SelectTrigger id="p2p-currency" className="h-9 w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {P2P_CURRENCIES.map((c) => (
                <SelectItem key={c.code} value={c.code} disabled={c.availability !== "live"}>
                  {c.code}
                  {c.availability !== "live" ? " — coming later" : ""}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>

        <div className="space-y-1.5">
          <Label htmlFor="p2p-payment">Payment method</Label>
          <Select
            value={filters.paymentMethod}
            onValueChange={(v) => set({ paymentMethod: v })}
          >
            <SelectTrigger id="p2p-payment" className="h-9 w-full">
              <SelectValue placeholder="Payment method" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All payment methods</SelectItem>
              <SelectItem value="mobile_money">
                {paymentMethodTypeLabel("mobile_money")}
              </SelectItem>
              <SelectItem value="bank">{paymentMethodTypeLabel("bank")}</SelectItem>
            </SelectContent>
          </Select>
        </div>

        <div className="space-y-1.5">
          <Label htmlFor="p2p-amount">Amount ({filters.currency})</Label>
          <Input
            id="p2p-amount"
            type="number"
            min={0}
            step="0.01"
            inputMode="decimal"
            placeholder="Any amount"
            className="h-9"
            value={filters.amount ?? ""}
            onChange={(e) => {
              const v = e.target.value;
              set({ amount: v === "" ? null : Number(v) });
            }}
          />
        </div>

        <div className="space-y-1.5">
          <Label htmlFor="p2p-sort">Sort by</Label>
          <Select
            value={filters.sort}
            onValueChange={(v) => set({ sort: v as MarketplaceSort })}
          >
            <SelectTrigger id="p2p-sort" className="h-9 w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="best_price">Best price</SelectItem>
              <SelectItem value="most_completed">Most completed trades</SelectItem>
              <SelectItem value="fastest_release">Fastest release</SelectItem>
            </SelectContent>
          </Select>
        </div>

        <div className="flex items-end">
          <Button
            variant="ghost"
            size="sm"
            className="h-9"
            onClick={() =>
              onChange({
                ...filters,
                country: "ZM",
                currency: "ZMW",
                paymentMethod: "all",
                amount: null,
                sort: "best_price",
              })
            }
          >
            Clear filters
          </Button>
        </div>
      </div>

      <p className="text-xs text-muted-foreground">{meta.scopeNote}</p>
    </div>
  );
}
