// Geometry and measurement helpers of the Pro chart's drawing tools (ES module; pure, no DOM).
// Used by src/draw-tools.js (the custom chart library overlays) and src/kline.js (Shift-constrain,
// hit tests). Pixel coordinates are {x, y} with y growing downwards; prices are plain numbers.

export const FIB_RETRACEMENT_LEVELS = Object.freeze([0, 0.236, 0.382, 0.5, 0.618, 0.786, 1, 1.618, 2.618]);
export const FIB_EXTENSION_LEVELS = Object.freeze([0, 0.236, 0.382, 0.5, 0.618, 0.786, 1, 1.618, 2.618]);
export const FIB_TIME_ZONES = Object.freeze([0, 1, 2, 3, 5, 8, 13, 21, 34, 55, 89]);
export const FIB_CIRCLE_LEVELS = Object.freeze([0.236, 0.382, 0.5, 0.618, 0.786, 1, 1.618]);
export const FIB_FAN_LEVELS = Object.freeze([0.25, 0.382, 0.5, 0.618, 0.75]);
export const GANN_BOX_LEVELS = Object.freeze([0, 0.25, 0.382, 0.5, 0.618, 0.75, 1]);
// Gann fan: price units per time unit relative to the drawn 1×1 line.
export const GANN_FAN_RATIOS = Object.freeze([[1, 8], [1, 4], [1, 3], [1, 2], [1, 1], [2, 1], [3, 1], [4, 1], [8, 1]]);
// Level colours of the Fibonacci tools (the usual defaults).
export const FIB_COLORS = Object.freeze({
  0: '#787b86', 0.236: '#f23645', 0.382: '#ff9800', 0.5: '#4caf50', 0.618: '#089981', 0.786: '#2962ff', 1: '#787b86',
  1.618: '#2962ff', 2.618: '#f23645', 0.25: '#f23645', 0.75: '#2962ff',
});

export const fibColor = (level) => FIB_COLORS[level] || '#787b86';

/** Distance from point p to segment a–b (pixels). */
export function distToSegment(p, a, b) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len2 = dx * dx + dy * dy;
  let t = len2 ? ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2 : 0;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

/** True when p is inside the polygon pts (even-odd rule). */
export function pointInPolygon(p, pts) {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const a = pts[i];
    const b = pts[j];
    if (a.y > p.y !== b.y > p.y && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
}

/**
 * The line through a and b clipped to the box {width, height}: 'ray' runs from a through b to the
 * edge, 'extended' crosses the whole box. Returns [p, q] (a degenerate a = b gives [a, b]).
 */
export function extendLine(a, b, box, kind = 'extended') {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  if (!dx && !dy) return [a, b];
  const ts = [];
  if (dx) ts.push((0 - a.x) / dx, (box.width - a.x) / dx);
  if (dy) ts.push((0 - a.y) / dy, (box.height - a.y) / dy);
  const inside = (t) => {
    const x = a.x + t * dx;
    const y = a.y + t * dy;
    return x >= -0.5 && x <= box.width + 0.5 && y >= -0.5 && y <= box.height + 0.5;
  };
  const ok = ts.filter(inside);
  const tMax = ok.length ? Math.max(...ok) : 1;
  const tMin = ok.length ? Math.min(...ok) : 0;
  const at = (t) => ({ x: a.x + t * dx, y: a.y + t * dy });
  if (kind === 'ray') return [a, at(Math.max(1, tMax))];
  return [at(Math.min(0, tMin)), at(Math.max(1, tMax))];
}

/** Angle of a→b in degrees, counter-clockwise from the x axis (screen y points down). */
export function angleDeg(a, b) {
  return (Math.atan2(a.y - b.y, b.x - a.x) * 180) / Math.PI;
}

/**
 * Shift-constrain: b moved so a→b is horizontal, vertical or at 45° (whichever is nearest), keeping
 * the distance along the chosen direction.
 */
export function constrain45(a, b) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const ang = Math.atan2(dy, dx);
  const snap = Math.round(ang / (Math.PI / 4)) * (Math.PI / 4);
  const len = dx * Math.cos(snap) + dy * Math.sin(snap);
  return { x: a.x + len * Math.cos(snap), y: a.y + len * Math.sin(snap) };
}

/** Fib retracement: price of `level` for a move drawn from p0 to p1 (level 0 at p1, 1 at p0). */
export function fibRetracementValue(p0, p1, level) {
  return p1 + (p0 - p1) * level;
}

/** Trend-based fib extension: c + (b − a) × level. */
export function fibExtensionValue(a, b, c, level) {
  return c + (b - a) * level;
}

/** Least-squares line over values (index 0..n-1): { slope, intercept, std } (std of the residuals). */
export function regression(values) {
  const v = values.filter((x) => Number.isFinite(x));
  const n = v.length;
  if (n < 2) return { slope: 0, intercept: n ? v[0] : 0, std: 0, n };
  let sx = 0;
  let sy = 0;
  let sxx = 0;
  let sxy = 0;
  for (let i = 0; i < n; i++) {
    sx += i;
    sy += v[i];
    sxx += i * i;
    sxy += i * v[i];
  }
  const slope = (n * sxy - sx * sy) / (n * sxx - sx * sx);
  const intercept = (sy - slope * sx) / n;
  let ss = 0;
  for (let i = 0; i < n; i++) ss += (v[i] - (intercept + slope * i)) ** 2;
  return { slope, intercept, std: Math.sqrt(ss / n), n };
}

/**
 * Regression trend between bar indices a and b (either order, either may lie outside the bars): the
 * least-squares line over the closes of the bars between them that exist. at(k) is the line at bar
 * index k (extrapolated by the per-bar slope beyond the fitted bars). null when < 2 bars are covered.
 */
export function regressionFit(closes, a, b) {
  const n = closes ? closes.length : 0;
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  const i0 = Math.max(0, Math.ceil(Math.min(a, b)));
  const i1 = Math.min(n - 1, Math.floor(Math.max(a, b)));
  if (!(i1 > i0)) return null;
  const r = regression(closes.slice(i0, i1 + 1));
  return Object.assign(r, { i0, i1, at: (k) => r.intercept + r.slope * (k - i0) });
}

/**
 * Indices k ≥ 0 of the repeats x0 + k·dx (dx ≠ 0) that fall within [lo, hi] — the cycles of the
 * cyclic lines / time cycles that can be seen, wherever the first one is. At most `max` of them.
 */
export function cycleIndices(x0, dx, lo, hi, max = 5000) {
  if (!Number.isFinite(x0) || !Number.isFinite(dx) || !dx || !(hi >= lo)) return [];
  const a = (lo - x0) / dx;
  const b = (hi - x0) / dx;
  const k0 = Math.max(0, Math.ceil(Math.min(a, b) - 1e-9));
  const k1 = Math.floor(Math.max(a, b) + 1e-9);
  const out = [];
  for (let k = k0; k <= k1 && out.length < max; k++) out.push(k);
  return out;
}

/** "3d 4h", "2h 15m", "45m", "30s". */
export function durationText(ms) {
  const s = Math.round(Math.abs(ms) / 1000);
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (d) return h ? `${d}d ${h}h` : `${d}d`;
  if (h) return m ? `${h}h ${m}m` : `${h}h`;
  if (m) return `${m}m`;
  return `${sec}s`;
}

/**
 * Measurement between two chart points {timestamp, value, dataIndex}: price change, percent, bars,
 * duration. Used by the info line, ranges and the ruler.
 */
export function measure(p0, p1, index = (p) => p.dataIndex) {
  const dPrice = p1.value - p0.value;
  const i0 = index(p0);
  const i1 = index(p1);
  return {
    dPrice,
    pct: p0.value ? (dPrice / p0.value) * 100 : 0,
    bars: Number.isFinite(i1) && Number.isFinite(i0) ? Math.round(i1 - i0) : 0,
    ms: (p1.timestamp || 0) - (p0.timestamp || 0),
  };
}

/**
 * Bar index of a timestamp in a bar list sorted by time ({timestamp}): the bar at or before it; past the
 * last bar (or before the first) it is extrapolated by that end's bar step. NaN for an empty list or no time.
 * Saved / restored drawing points carry only a timestamp, and indices shift when older bars load.
 */
export function barIndexOf(list, ts) {
  const n = list ? list.length : 0;
  if (!n || !Number.isFinite(ts)) return NaN;
  const first = list[0].timestamp;
  const last = list[n - 1].timestamp;
  if (ts >= last) {
    const step = n > 1 ? last - list[n - 2].timestamp : 0;
    return step > 0 ? n - 1 + Math.round((ts - last) / step) : n - 1;
  }
  if (ts < first) {
    const step = n > 1 ? list[1].timestamp - first : 0;
    return step > 0 ? -Math.round((first - ts) / step) : 0;
  }
  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (list[mid].timestamp <= ts) lo = mid;
    else hi = mid;
  }
  return list[hi].timestamp === ts ? hi : lo;
}

/**
 * Long/short position: entry, target and stop prices → percent moves, ticks and risk:reward.
 * kind 'long' profits when price rises. tick = the price step (e.g. 0.001).
 */
export function positionStats(entry, target, stop, kind, tick) {
  const dir = kind === 'short' ? -1 : 1;
  const reward = (target - entry) * dir;
  const risk = (entry - stop) * dir;
  const t = tick > 0 ? tick : 0.01;
  return {
    reward,
    risk,
    targetPct: entry ? ((target - entry) / entry) * 100 : 0,
    stopPct: entry ? ((stop - entry) / entry) * 100 : 0,
    targetTicks: Math.round(Math.abs(target - entry) / t),
    stopTicks: Math.round(Math.abs(stop - entry) / t),
    rr: risk > 0 ? reward / risk : 0,
  };
}

/** Open P&L of a position at `price`, in percent of the entry. */
export function positionPnlPct(entry, price, kind) {
  const dir = kind === 'short' ? -1 : 1;
  return entry ? (((price - entry) * dir) / entry) * 100 : 0;
}

/**
 * What became of a position placed on bar `from` (bars: {high, low, close}): 'future' (that bar is not
 * there yet), 'waiting' (price has not come back to the entry since), 'open' (entered, neither target
 * nor stop reached: price = the last close), or 'target' / 'stop' (the first bar after the entry that
 * reached one; when a bar reaches both, the stop is assumed). { state, price, index }.
 */
export function positionOutcome(bars, from, entry, target, stop, kind) {
  const n = bars ? bars.length : 0;
  if (!n || !Number.isFinite(from) || from > n - 1) return { state: 'future', price: NaN, index: -1 };
  const long = kind !== 'short';
  let entered = -1;
  for (let i = Math.max(0, Math.round(from)); i < n; i++) {
    const k = bars[i];
    if (entered < 0) {
      if (!(k.low <= entry && k.high >= entry)) continue;
      entered = i;
    }
    const hitStop = long ? k.low <= stop : k.high >= stop;
    const hitTarget = long ? k.high >= target : k.low <= target;
    if (hitStop) return { state: 'stop', price: stop, index: i };
    if (hitTarget) return { state: 'target', price: target, index: i };
  }
  if (entered < 0) return { state: 'waiting', price: NaN, index: -1 };
  return { state: 'open', price: bars[n - 1].close, index: n - 1 };
}

/**
 * Long/short points put on the right sides: [entry, target, stop] with the target on the profit side
 * of the entry and the stop on the loss side (a target placed on the loss side swaps with the stop).
 * Values only; each point keeps its other fields.
 */
export function orderPosition(entry, target, stop, kind) {
  const dir = kind === 'short' ? -1 : 1;
  if ((target - entry) * dir >= 0 && (entry - stop) * dir >= 0) return [entry, target, stop];
  if ((stop - entry) * dir >= 0 && (entry - target) * dir >= 0) return [entry, stop, target];
  const d = Math.max(Math.abs(target - entry), Math.abs(stop - entry));
  return [entry, entry + dir * d, entry - dir * d];
}

/** Indices of the points Ramer–Douglas–Peucker keeps of the polyline pts ({x, y}) at tolerance eps. */
export function simplifyIndices(pts, eps) {
  const n = pts.length;
  if (n < 3) return pts.map((_, i) => i);
  const keep = new Uint8Array(n);
  keep[0] = 1;
  keep[n - 1] = 1;
  const stack = [[0, n - 1]];
  while (stack.length) {
    const [a, b] = stack.pop();
    let far = -1;
    let dMax = eps;
    for (let i = a + 1; i < b; i++) {
      const d = distToSegment(pts[i], pts[a], pts[b]);
      if (d > dMax) {
        dMax = d;
        far = i;
      }
    }
    if (far > 0) {
      keep[far] = 1;
      stack.push([a, far], [far, b]);
    }
  }
  const out = [];
  for (let i = 0; i < n; i++) if (keep[i]) out.push(i);
  return out;
}

/** At most `max` items of list, evenly spread, the first and the last always kept. */
export function downsample(list, max) {
  const n = list.length;
  if (n <= max) return list.slice();
  if (max < 2) return list.slice(0, Math.max(0, max));
  const out = [];
  for (let i = 0; i < max; i++) out.push(list[Math.round((i * (n - 1)) / (max - 1))]);
  return out;
}

/** Circle through three points, or null when they are collinear. */
export function circumcircle(a, b, c) {
  const d = 2 * (a.x * (b.y - c.y) + b.x * (c.y - a.y) + c.x * (a.y - b.y));
  if (Math.abs(d) < 1e-9) return null;
  const a2 = a.x * a.x + a.y * a.y;
  const b2 = b.x * b.x + b.y * b.y;
  const c2 = c.x * c.x + c.y * c.y;
  const x = (a2 * (b.y - c.y) + b2 * (c.y - a.y) + c2 * (a.y - b.y)) / d;
  const y = (a2 * (c.x - b.x) + b2 * (a.x - c.x) + c2 * (b.x - a.x)) / d;
  return { x, y, r: Math.hypot(a.x - x, a.y - y) };
}

/** Points of the circular arc from a through b to c (n segments); a straight line when collinear. */
export function arcPoints(a, b, c, n = 48) {
  const circle = circumcircle(a, b, c);
  if (!circle) return [a, c];
  const ang = (p) => Math.atan2(p.y - circle.y, p.x - circle.x);
  const a0 = ang(a);
  const a1 = ang(b);
  const a2 = ang(c);
  // Go the way that passes through b.
  const norm = (x) => ((x % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI);
  const ccw = norm(a1 - a0) < norm(a2 - a0);
  let sweep = norm(a2 - a0);
  if (!ccw) sweep -= 2 * Math.PI;
  const out = [];
  for (let i = 0; i <= n; i++) {
    const t = a0 + (sweep * i) / n;
    out.push({ x: circle.x + circle.r * Math.cos(t), y: circle.y + circle.r * Math.sin(t) });
  }
  return out;
}

/** Quadratic Bézier from a to c with control point b, as n+1 points. */
export function bezierPoints(a, b, c, n = 32) {
  const out = [];
  for (let i = 0; i <= n; i++) {
    const t = i / n;
    const u = 1 - t;
    out.push({ x: u * u * a.x + 2 * u * t * b.x + t * t * c.x, y: u * u * a.y + 2 * u * t * b.y + t * t * c.y });
  }
  return out;
}

/** Ellipse inscribed in the box with corners a and b, as n points. */
export function ellipsePoints(a, b, n = 64) {
  const cx = (a.x + b.x) / 2;
  const cy = (a.y + b.y) / 2;
  const rx = Math.abs(b.x - a.x) / 2;
  const ry = Math.abs(b.y - a.y) / 2;
  const out = [];
  for (let i = 0; i < n; i++) {
    const t = (2 * Math.PI * i) / n;
    out.push({ x: cx + rx * Math.cos(t), y: cy + ry * Math.sin(t) });
  }
  return out;
}

/** Triangle of an arrowhead at `to` pointing away from `from` (size in pixels). */
export function arrowHead(from, to, size = 10) {
  const ang = Math.atan2(to.y - from.y, to.x - from.x);
  const w = size * 0.55;
  const back = { x: to.x - size * Math.cos(ang), y: to.y - size * Math.sin(ang) };
  return [
    to,
    { x: back.x + w * Math.sin(ang), y: back.y - w * Math.cos(ang) },
    { x: back.x - w * Math.sin(ang), y: back.y + w * Math.cos(ang) },
  ];
}

/** Rectangle with side a–b whose opposite side passes through c (perpendicular offset). */
export function rotatedRect(a, b, c) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len = Math.hypot(dx, dy) || 1;
  const nx = -dy / len;
  const ny = dx / len;
  const off = (c.x - a.x) * nx + (c.y - a.y) * ny;
  return [a, b, { x: b.x + nx * off, y: b.y + ny * off }, { x: a.x + nx * off, y: a.y + ny * off }];
}

/**
 * Andrews' pitchfork: the median runs from a through the midpoint of b–c; the tines are parallel to
 * it through b and c. Returns { median: [p, q], upper: [p, q], lower: [p, q] }, unextended (from the
 * handle / tine starts to one median length beyond the midpoint).
 */
export function pitchfork(a, b, c) {
  const m = { x: (b.x + c.x) / 2, y: (b.y + c.y) / 2 };
  const dx = m.x - a.x;
  const dy = m.y - a.y;
  return {
    median: [a, { x: m.x + dx, y: m.y + dy }],
    upper: [b, { x: b.x + dx, y: b.y + dy }],
    lower: [c, { x: c.x + dx, y: c.y + dy }],
  };
}

/** Gann fan: end points of the 1×8 … 8×1 lines from a, where a→b is the 1×1 line. */
export function gannFan(a, b) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  return GANN_FAN_RATIOS.map(([p, t]) => ({ ratio: `${p}x${t}`, to: { x: a.x + dx, y: a.y + (dy * p) / t } }));
}

/** Polyline through pts with consecutive duplicates (within eps px) removed. */
export function dedupe(pts, eps = 0.5) {
  const out = [];
  for (const p of pts) {
    const q = out[out.length - 1];
    if (!q || Math.abs(q.x - p.x) > eps || Math.abs(q.y - p.y) > eps) out.push(p);
  }
  return out;
}
