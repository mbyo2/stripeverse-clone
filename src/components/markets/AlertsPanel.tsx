// Price alerts panel — device-local alerts, honestly labelled:
// they are checked against live prices while the Markets page is
// open in this browser, and nowhere else. Server-side alerts that
// fire with the app closed are designed in
// docs/markets-price-alerts.md and are not claimed here.

import { useEffect, useState } from "react";
import { Bell, BellRing, RotateCcw, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { MARKET_COINS, coinBySymbol, formatPrice } from "@/lib/markets";
import type { AlertDirection, PriceAlert } from "@/lib/marketsStorage";

interface AlertsPanelProps {
  alerts: PriceAlert[];
  /** Current live price per symbol, for context in the form/list. */
  pricesBySymbol: ReadonlyMap<string, number>;
  defaultSymbol: string;
  onAdd: (symbol: string, direction: AlertDirection, targetPrice: number) => void;
  onDelete: (id: string) => void;
  onRearm: (id: string) => void;
}

type NotificationState = "unsupported" | NotificationPermission;

const notificationState = (): NotificationState =>
  typeof window !== "undefined" && "Notification" in window ? Notification.permission : "unsupported";

const AlertsPanel = ({ alerts, pricesBySymbol, defaultSymbol, onAdd, onDelete, onRearm }: AlertsPanelProps) => {
  const [symbol, setSymbol] = useState(defaultSymbol);
  const [direction, setDirection] = useState<AlertDirection>("above");
  const [target, setTarget] = useState("");
  const [formError, setFormError] = useState<string | null>(null);
  const [permission, setPermission] = useState<NotificationState>(notificationState);

  // Follow the chart selection: clicking ETH in the table must not
  // leave the alert form silently set to BTC (swarm A QA).
  useEffect(() => { setSymbol(defaultSymbol); }, [defaultSymbol]);

  const currentPrice = pricesBySymbol.get(symbol);

  const requestPermission = async () => {
    if (permission === "unsupported") return;
    try {
      setPermission(await Notification.requestPermission());
    } catch {
      setPermission(notificationState());
    }
  };

  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    const targetPrice = Number.parseFloat(target);
    if (!Number.isFinite(targetPrice) || targetPrice <= 0) {
      setFormError("Enter a target price above zero, in US dollars.");
      return;
    }
    setFormError(null);
    onAdd(symbol, direction, targetPrice);
    setTarget("");
  };

  const selectClass =
    "h-10 w-full rounded-md border border-input bg-background px-3 text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

  return (
    <section aria-labelledby="price-alerts-heading" className="rounded-lg border border-border bg-card p-4 sm:p-5">
      <h2 id="price-alerts-heading" className="flex items-center gap-2 text-base font-bold text-card-foreground">
        <Bell className="h-4 w-4 text-primary" aria-hidden="true" />
        Price alerts
      </h2>
      <p className="mt-1 text-sm text-muted-foreground">
        Alerts are saved on this device and checked against live prices{" "}
        <strong className="font-semibold text-foreground">while this Markets page is open</strong> in your
        browser. They do not fire while the app is closed — that needs server-side alerts, which are not live yet.
      </p>

      {permission === "default" && (
        <Button type="button" variant="outline" size="sm" className="mt-3" onClick={requestPermission}>
          <BellRing className="mr-2 h-4 w-4" aria-hidden="true" />
          Allow browser notifications
        </Button>
      )}
      {permission === "granted" && (
        <p className="mt-3 text-xs text-muted-foreground">Browser notifications are on for this device.</p>
      )}
      {permission === "denied" && (
        <p className="mt-3 text-xs text-muted-foreground">
          Browser notifications are blocked in your browser settings, so a fired alert will only show here on the
          page.
        </p>
      )}
      {permission === "unsupported" && (
        <p className="mt-3 text-xs text-muted-foreground">
          This browser does not support notifications, so a fired alert will only show here on the page.
        </p>
      )}

      <form onSubmit={submit} className="mt-4 space-y-3">
        <div className="grid grid-cols-2 gap-2">
          <label className="block">
            <span className="mb-1 block text-xs font-semibold text-muted-foreground">Coin</span>
            <select
              className={selectClass}
              value={symbol}
              onChange={(e) => setSymbol(e.target.value)}
              aria-label="Alert coin"
            >
              {MARKET_COINS.map((coin) => (
                <option key={coin.symbol} value={coin.symbol}>
                  {coin.symbol} — {coin.name}
                </option>
              ))}
            </select>
          </label>
          <label className="block">
            <span className="mb-1 block text-xs font-semibold text-muted-foreground">When price goes</span>
            <select
              className={selectClass}
              value={direction}
              onChange={(e) => setDirection(e.target.value as AlertDirection)}
              aria-label="Alert direction"
            >
              <option value="above">At or above</option>
              <option value="below">At or below</option>
            </select>
          </label>
        </div>
        <label className="block">
          <span className="mb-1 block text-xs font-semibold text-muted-foreground">
            Target price (USD){currentPrice !== undefined ? ` — now ${formatPrice(currentPrice)}` : ""}
          </span>
          <Input
            inputMode="decimal"
            placeholder={currentPrice !== undefined ? String(currentPrice) : "e.g. 50000"}
            value={target}
            onChange={(e) => setTarget(e.target.value)}
            aria-label="Target price in US dollars"
          />
        </label>
        {formError && (
          <p role="alert" className="text-sm text-destructive">
            {formError}
          </p>
        )}
        <Button type="submit" className="w-full">
          Set alert
        </Button>
      </form>

      <div className="mt-5">
        <h3 className="text-sm font-semibold text-card-foreground">
          Your alerts{alerts.length > 0 ? ` (${alerts.length})` : ""}
        </h3>
        {alerts.length === 0 ? (
          <p className="mt-2 text-sm text-muted-foreground">
            No alerts yet. Set one above and it will be checked every price refresh while this page stays open.
          </p>
        ) : (
          <ul className="mt-2 divide-y divide-border">
            {alerts.map((alert) => {
              const coin = coinBySymbol(alert.symbol);
              const live = pricesBySymbol.get(alert.symbol);
              return (
                <li key={alert.id} className="flex items-start justify-between gap-3 py-3">
                  <div className="min-w-0">
                    <p className="text-sm font-semibold text-card-foreground">
                      {alert.symbol}
                      {coin ? <span className="font-normal text-muted-foreground"> {coin.name}</span> : null}{" "}
                      {alert.direction === "above" ? "≥" : "≤"} {formatPrice(alert.targetPrice)}
                    </p>
                    {alert.triggeredAt !== null ? (
                      <p className="mt-0.5 text-xs text-muted-foreground">
                        Fired {new Date(alert.triggeredAt).toLocaleString()}
                        {alert.triggeredPrice !== null ? ` at ${formatPrice(alert.triggeredPrice)}` : ""}. Re-arm
                        it to watch again.
                      </p>
                    ) : (
                      <p className="mt-0.5 text-xs text-muted-foreground">
                        Watching{live !== undefined ? ` — now ${formatPrice(live)}` : " — waiting for a live price"}
                      </p>
                    )}
                  </div>
                  <div className="flex shrink-0 gap-1">
                    {alert.triggeredAt !== null && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        aria-label={`Re-arm ${alert.symbol} alert`}
                        onClick={() => onRearm(alert.id)}
                      >
                        <RotateCcw className="h-4 w-4" aria-hidden="true" />
                      </Button>
                    )}
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      aria-label={`Delete ${alert.symbol} alert`}
                      onClick={() => onDelete(alert.id)}
                    >
                      <Trash2 className="h-4 w-4" aria-hidden="true" />
                    </Button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </section>
  );
};

export default AlertsPanel;
