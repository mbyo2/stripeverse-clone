// Tiny inline SVG sparkline from real candle closes. No library,
// no invented points: fewer than two real points renders nothing
// and the caller shows an honest placeholder.

interface SparklineProps {
  points: number[];
  positive: boolean;
  width?: number;
  height?: number;
  label: string;
}

const Sparkline = ({ points, positive, width = 96, height = 32, label }: SparklineProps) => {
  const clean = points.filter((p) => Number.isFinite(p) && p > 0);
  if (clean.length < 2) return null;

  const min = Math.min(...clean);
  const max = Math.max(...clean);
  const span = max - min || max * 0.001 || 1;
  const pad = 2;
  const x = (i: number) => pad + (i / (clean.length - 1)) * (width - pad * 2);
  const y = (v: number) => pad + (1 - (v - min) / span) * (height - pad * 2);
  const line = clean.map((v, i) => `${i === 0 ? "M" : "L"}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(" ");
  const area = `${line} L${x(clean.length - 1).toFixed(1)},${height - pad} L${x(0).toFixed(1)},${height - pad} Z`;
  const stroke = positive ? "hsl(var(--success))" : "hsl(var(--destructive))";

  return (
    <svg
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      role="img"
      aria-label={label}
      className="shrink-0"
    >
      <path d={area} fill={stroke} opacity={0.14} />
      <path d={line} fill="none" stroke={stroke} strokeWidth={1.6} strokeLinejoin="round" strokeLinecap="round" />
    </svg>
  );
};

export default Sparkline;
