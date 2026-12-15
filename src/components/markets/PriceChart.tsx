// Candlestick / line price chart as hand-rolled SVG — real Coinbase
// Exchange candles in, nothing smoothed or invented. Custom instead
// of a charting library: the app ships no chart dependency for this,
// and ~200 lines of SVG keeps the markets chunk small and the dark
// theme exact (colours come from the design tokens, so both modes
// stay correct).

import { useEffect, useMemo, useRef, useState } from "react";
import { formatPrice, type Candle, type ChartTimeframe } from "@/lib/markets";

export type ChartMode = "candles" | "line";

interface PriceChartProps {
  candles: Candle[];
  mode: ChartMode;
  timeframe: ChartTimeframe;
  symbol: string;
}

const HEIGHT = 320;
const PAD = { top: 12, right: 64, bottom: 28, left: 8 };
const GRID_LINES = 4;

const UP = "hsl(var(--success))";
const DOWN = "hsl(var(--destructive))";

function formatAxisTime(timeSec: number, timeframe: ChartTimeframe): string {
  const d = new Date(timeSec * 1000);
  if (timeframe === "1H" || timeframe === "1D") {
    return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  }
  return d.toLocaleDateString([], { day: "numeric", month: "short" });
}

function formatTooltipTime(timeSec: number): string {
  return new Date(timeSec * 1000).toLocaleString([], {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}

const PriceChart = ({ candles, mode, timeframe, symbol }: PriceChartProps) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(720);
  const [hoverIndex, setHoverIndex] = useState<number | null>(null);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const observer = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width;
      if (w && w > 0) setWidth(Math.floor(w));
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const geometry = useMemo(() => {
    if (candles.length === 0) return null;
    const plotW = Math.max(50, width - PAD.left - PAD.right);
    const plotH = HEIGHT - PAD.top - PAD.bottom;
    let min = Math.min(...candles.map((c) => c.low));
    let max = Math.max(...candles.map((c) => c.high));
    if (max === min) {
      max *= 1.001;
      min *= 0.999;
    }
    const padRange = (max - min) * 0.06;
    min -= padRange;
    max += padRange;
    const step = plotW / candles.length;
    const x = (i: number) => PAD.left + step * (i + 0.5);
    const y = (v: number) => PAD.top + (1 - (v - min) / (max - min)) * plotH;
    return { plotW, plotH, min, max, step, x, y };
  }, [candles, width]);

  if (!geometry || candles.length === 0) return null;
  const { min, max, step, x, y } = geometry;
  const candleWidth = Math.max(1, Math.min(14, step * 0.65));
  const first = candles[0];
  const last = candles[candles.length - 1];
  const periodUp = last.close >= first.open;
  const hovered = hoverIndex !== null ? candles[hoverIndex] : null;

  const handlePointer = (event: React.PointerEvent<SVGSVGElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    const px = event.clientX - rect.left;
    const index = Math.floor((px - PAD.left) / step);
    setHoverIndex(index >= 0 && index < candles.length ? index : null);
  };

  const linePath = candles
    .map((c, i) => `${i === 0 ? "M" : "L"}${x(i).toFixed(1)},${y(c.close).toFixed(1)}`)
    .join(" ");
  const areaPath = `${linePath} L${x(candles.length - 1).toFixed(1)},${HEIGHT - PAD.bottom} L${x(0).toFixed(1)},${HEIGHT - PAD.bottom} Z`;

  const gridValues = Array.from({ length: GRID_LINES + 1 }, (_, i) => min + ((max - min) * i) / GRID_LINES);
  const timeTicks = [0, Math.floor((candles.length - 1) / 2), candles.length - 1].filter(
    (v, i, arr) => arr.indexOf(v) === i,
  );

  return (
    <div ref={containerRef} className="relative w-full">
      <svg
        width={width}
        height={HEIGHT}
        role="img"
        aria-label={`${symbol} price chart, ${mode === "candles" ? "candlestick" : "line"}, last ${timeframe}. Period open ${formatPrice(first.open)}, latest close ${formatPrice(last.close)}.`}
        onPointerMove={handlePointer}
        onPointerDown={handlePointer}
        onPointerLeave={() => setHoverIndex(null)}
        className="block max-w-full touch-pan-y select-none"
      >
        {gridValues.map((value) => (
          <g key={value}>
            <line
              x1={PAD.left}
              x2={width - PAD.right}
              y1={y(value)}
              y2={y(value)}
              stroke="hsl(var(--border))"
              strokeWidth={1}
              strokeDasharray="3 4"
            />
            <text
              x={width - PAD.right + 6}
              y={y(value) + 4}
              fontSize={11}
              fill="hsl(var(--muted-foreground))"
            >
              {formatPrice(value)}
            </text>
          </g>
        ))}

        {mode === "line" ? (
          <>
            <path d={areaPath} fill={periodUp ? UP : DOWN} opacity={0.12} />
            <path
              d={linePath}
              fill="none"
              stroke={periodUp ? UP : DOWN}
              strokeWidth={2}
              strokeLinejoin="round"
              strokeLinecap="round"
            />
          </>
        ) : (
          candles.map((candle, i) => {
            const up = candle.close >= candle.open;
            const colour = up ? UP : DOWN;
            const bodyTop = y(Math.max(candle.open, candle.close));
            const bodyHeight = Math.max(1, Math.abs(y(candle.open) - y(candle.close)));
            return (
              <g key={candle.time}>
                <line x1={x(i)} x2={x(i)} y1={y(candle.high)} y2={y(candle.low)} stroke={colour} strokeWidth={1} />
                <rect
                  x={x(i) - candleWidth / 2}
                  y={bodyTop}
                  width={candleWidth}
                  height={bodyHeight}
                  fill={colour}
                  rx={0.5}
                />
              </g>
            );
          })
        )}

        {hovered && hoverIndex !== null && (
          <g>
            <line
              x1={x(hoverIndex)}
              x2={x(hoverIndex)}
              y1={PAD.top}
              y2={HEIGHT - PAD.bottom}
              stroke="hsl(var(--muted-foreground))"
              strokeWidth={1}
              strokeDasharray="4 3"
            />
            <circle cx={x(hoverIndex)} cy={y(hovered.close)} r={3.5} fill="var(--gold)" stroke="hsl(var(--background))" strokeWidth={1.5} />
          </g>
        )}

        {timeTicks.map((i) => (
          <text
            key={i}
            x={Math.min(Math.max(x(i), PAD.left + 24), width - PAD.right - 24)}
            y={HEIGHT - 8}
            fontSize={11}
            textAnchor="middle"
            fill="hsl(var(--muted-foreground))"
          >
            {formatAxisTime(candles[i].time, timeframe)}
          </text>
        ))}
      </svg>

      {hovered && hoverIndex !== null && (
        <div
          className="pointer-events-none absolute top-2 z-10 min-w-[150px] rounded-lg border border-border bg-popover px-3 py-2 text-xs text-popover-foreground shadow-md"
          style={{
            left: x(hoverIndex) > width / 2 ? undefined : Math.min(x(hoverIndex) + 12, width - 170),
            right: x(hoverIndex) > width / 2 ? width - x(hoverIndex) + 12 : undefined,
          }}
        >
          <p className="mb-1 font-semibold">{formatTooltipTime(hovered.time)}</p>
          <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 tabular-nums">
            <dt className="text-muted-foreground">Open</dt>
            <dd className="text-right">{formatPrice(hovered.open)}</dd>
            <dt className="text-muted-foreground">High</dt>
            <dd className="text-right">{formatPrice(hovered.high)}</dd>
            <dt className="text-muted-foreground">Low</dt>
            <dd className="text-right">{formatPrice(hovered.low)}</dd>
            <dt className="text-muted-foreground">Close</dt>
            <dd className="text-right font-semibold">{formatPrice(hovered.close)}</dd>
          </dl>
        </div>
      )}
    </div>
  );
};

export default PriceChart;
