import { useId } from "react";

// A small line chart of recent prices (oldest first), green when the last is at or above the first, red below,
// with a soft fill under the line. Draws an empty box of the same size without enough points.

const Sparkline = ({ points, width = 96, height = 32, className = "" }) => {
  const id = useId();
  const pts = (points || []).filter((p) => Number.isFinite(p));
  if (pts.length < 2) return <span className={`inline-block ${className}`} style={{ width, height }} aria-hidden="true" />;
  const min = Math.min(...pts);
  const span = Math.max(...pts) - min || 1;
  const step = width / (pts.length - 1);
  const y = (p) => (height - 2 - ((p - min) / span) * (height - 4)).toFixed(1);
  const line = pts.map((p, i) => `${(i * step).toFixed(1)},${y(p)}`).join(" ");
  const color = pts[pts.length - 1] >= pts[0] ? "#20b26c" : "#ef454a";
  return (
    <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} className={className} aria-hidden="true">
      <defs>
        <linearGradient id={id} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={color} stopOpacity="0.25" />
          <stop offset="100%" stopColor={color} stopOpacity="0" />
        </linearGradient>
      </defs>
      <polygon points={`0,${height} ${line} ${width},${height}`} fill={`url(#${id})`} />
      <polyline points={line} fill="none" stroke={color} strokeWidth="1.5" strokeLinejoin="round" strokeLinecap="round" />
    </svg>
  );
};

export default Sparkline;
