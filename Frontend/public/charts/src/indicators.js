// Indicators of the Pro chart (ES module, used by src/kline.js; pure maths, no DOM): our own
// implementations of the indicators the chart library does not ship (VWAP, Supertrend, Ichimoku, …), and the
// catalog of every indicator the indicators dialog offers (the chart library's built-ins and ours) with their
// categories, default parameters and the labels / ranges of the settings dialog's Inputs tab.
//
// Every calc takes the chart's bars ({ timestamp, open, high, low, close, volume }, oldest first) and
// its parameters, and returns one object per bar; a value that is not defined yet (too few bars) is
// left out of that bar's object (the chart library draws nothing there).

const DAY_MS = 86400e3;
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const num = (v) => (isNum(v) ? v : Number(v));

// ── Series helpers (arrays aligned with the bars; undefined = no value) ─────────────────────────

/** Simple moving average of `n` values (undefined until n defined values in a row). */
export function smaSeries(vals, n) {
  const out = new Array(vals.length);
  let sum = 0;
  let run = 0; // defined values in a row ending here
  for (let i = 0; i < vals.length; i++) {
    const v = vals[i];
    if (!isNum(v)) {
      run = 0;
      sum = 0;
      continue;
    }
    sum += v;
    run++;
    if (run > n) sum -= vals[i - n];
    if (run >= n) out[i] = sum / n;
  }
  return out;
}

// Recursive averages seeded with the SMA of the first n defined values in a row, then
// x = prev + alpha·(v − prev). EMA: alpha = 2/(n+1); Wilder's RMA: alpha = 1/n.
function seeded(vals, n, alpha) {
  const out = new Array(vals.length);
  let prev;
  let run = 0;
  let sum = 0;
  for (let i = 0; i < vals.length; i++) {
    const v = vals[i];
    if (!isNum(v)) {
      prev = undefined;
      run = 0;
      sum = 0;
      continue;
    }
    if (prev === undefined) {
      sum += v;
      run++;
      if (run > n) sum -= vals[i - n];
      if (run >= n) prev = sum / n;
      else continue;
    } else {
      prev += alpha * (v - prev);
    }
    out[i] = prev;
  }
  return out;
}

export const emaSeries = (vals, n) => seeded(vals, n, 2 / (n + 1));
export const rmaSeries = (vals, n) => seeded(vals, n, 1 / n);

/** Linearly weighted moving average (weights 1…n, the newest heaviest). */
export function wmaSeries(vals, n) {
  const out = new Array(vals.length);
  const den = (n * (n + 1)) / 2;
  let run = 0;
  for (let i = 0; i < vals.length; i++) {
    if (!isNum(vals[i])) {
      run = 0;
      continue;
    }
    run++;
    if (run < n) continue;
    let s = 0;
    for (let j = 0; j < n; j++) s += vals[i - j] * (n - j);
    out[i] = s / den;
  }
  return out;
}

/** Sum of the last n values (undefined until n defined values in a row). */
export function sumSeries(vals, n) {
  const out = smaSeries(vals, n);
  for (let i = 0; i < out.length; i++) if (out[i] !== undefined) out[i] *= n;
  return out;
}

// Highest high / lowest low of the n bars ending at i (undefined before bar n − 1).
function highest(list, n, i, key = 'high') {
  if (i < n - 1) return undefined;
  let m = -Infinity;
  for (let j = i - n + 1; j <= i; j++) m = Math.max(m, num(list[j][key]));
  return Number.isFinite(m) ? m : undefined;
}
function lowest(list, n, i, key = 'low') {
  if (i < n - 1) return undefined;
  let m = Infinity;
  for (let j = i - n + 1; j <= i; j++) m = Math.min(m, num(list[j][key]));
  return Number.isFinite(m) ? m : undefined;
}

/** True range: high − low on the first bar, then max(high − low, |high − prev close|, |low − prev close|). */
export function trueRange(list) {
  return list.map((k, i) => {
    const h = num(k.high);
    const l = num(k.low);
    if (i === 0) return h - l;
    const pc = num(list[i - 1].close);
    return Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc));
  });
}

/** Average true range: Wilder's RMA of the true range. */
export const atrSeries = (list, n) => rmaSeries(trueRange(list), n);

/** RSI with Wilder's averages of the gains and losses (first value at bar n). */
export function rsiSeries(vals, n) {
  const up = new Array(vals.length);
  const dn = new Array(vals.length);
  for (let i = 1; i < vals.length; i++) {
    if (!isNum(vals[i]) || !isNum(vals[i - 1])) continue;
    const d = vals[i] - vals[i - 1];
    up[i] = Math.max(d, 0);
    dn[i] = Math.max(-d, 0);
  }
  const au = rmaSeries(up, n);
  const ad = rmaSeries(dn, n);
  return au.map((u, i) => {
    const d = ad[i];
    if (u === undefined || d === undefined) return undefined;
    if (d === 0) return 100;
    return 100 - 100 / (1 + u / d);
  });
}

// One result object per bar from named series (only defined, finite values are kept).
function rows(len, series) {
  const keys = Object.keys(series);
  const out = new Array(len);
  for (let i = 0; i < len; i++) {
    const r = {};
    for (const k of keys) {
      const v = series[k][i];
      if (isNum(v)) r[k] = v;
    }
    out[i] = r;
  }
  return out;
}

const closes = (list) => list.map((k) => num(k.close));
const int = (v, d) => (Number.isInteger(v) && v > 0 ? v : d);

// ── The indicators ──────────────────────────────────────────────────────────────────────────

export function wma(list, [n = 9] = []) {
  return rows(list.length, { wma: wmaSeries(closes(list), int(n, 9)) });
}

/** Hull MA: WMA(2·WMA(n/2) − WMA(n), round(√n)). */
export function hma(list, [n = 9] = []) {
  n = int(n, 9);
  const c = closes(list);
  const half = wmaSeries(c, Math.max(1, Math.floor(n / 2)));
  const full = wmaSeries(c, n);
  const diff = half.map((h, i) => (h !== undefined && full[i] !== undefined ? 2 * h - full[i] : undefined));
  return rows(list.length, { hma: wmaSeries(diff, Math.max(1, Math.round(Math.sqrt(n)))) });
}

/** Volume-weighted MA: Σ(close·volume) / Σ(volume) over n bars. */
export function vwma(list, [n = 20] = []) {
  n = int(n, 20);
  const pv = sumSeries(list.map((k) => num(k.close) * num(k.volume)), n);
  const v = sumSeries(list.map((k) => num(k.volume)), n);
  return rows(list.length, { vwma: pv.map((x, i) => (x !== undefined && v[i] > 0 ? x / v[i] : undefined)) });
}

/**
 * VWAP anchored to the UTC day: Σ(typical price·volume) / Σ(volume) since the day's first bar, with
 * bands `mult` standard deviations (volume-weighted) away (mult 0: no bands). On 1D and longer bars
 * every bar is its own session (VWAP = its typical price).
 */
export function vwap(list, [mult = 1] = []) {
  const m = isNum(mult) && mult > 0 ? mult : 0;
  const out = new Array(list.length);
  let day = null;
  let sv = 0;
  let spv = 0;
  let sp2v = 0;
  for (let i = 0; i < list.length; i++) {
    const k = list[i];
    const d = Math.floor(num(k.timestamp) / DAY_MS);
    if (d !== day) {
      day = d;
      sv = 0;
      spv = 0;
      sp2v = 0;
    }
    const tp = (num(k.high) + num(k.low) + num(k.close)) / 3;
    const v = Math.max(0, num(k.volume) || 0);
    sv += v;
    spv += tp * v;
    sp2v += tp * tp * v;
    const r = {};
    if (sv > 0 && isNum(tp)) {
      const w = spv / sv;
      r.vwap = w;
      if (m) {
        const vr = sp2v / sv - w * w; // E[tp²] − E[tp]²: rounding noise around 0 is no spread
        const sd = vr > 1e-12 * w * w ? Math.sqrt(vr) : 0;
        r.upper = w + m * sd;
        r.lower = w - m * sd;
      }
    }
    out[i] = r;
  }
  return out;
}

/**
 * Supertrend (ATR n, factor f): bands hl2 ± f·ATR that only tighten while the trend lasts; the trend
 * turns when the close crosses the band. `up` is the line under an up-trend, `down` the one over a
 * down-trend (one of them per bar), `dir` 1 / −1.
 */
export function supertrend(list, [n = 10, f = 3] = []) {
  n = int(n, 10);
  const fac = isNum(f) && f > 0 ? f : 3;
  const atr = atrSeries(list, n);
  const out = new Array(list.length);
  let pUp;
  let pDn;
  let pDir = -1;
  let pClose;
  for (let i = 0; i < list.length; i++) {
    const k = list[i];
    const a = atr[i];
    const close = num(k.close);
    if (a === undefined) {
      out[i] = {};
      pClose = close;
      continue;
    }
    const hl2 = (num(k.high) + num(k.low)) / 2;
    let up = hl2 - fac * a;
    let dn = hl2 + fac * a;
    if (pUp !== undefined) {
      if (!(up > pUp || pClose < pUp)) up = pUp;
      if (!(dn < pDn || pClose > pDn)) dn = pDn;
    }
    // The first bar with an ATR starts a down-trend (the band over the price); then the trend turns
    // when the close crosses this bar's band of the other side.
    let dir;
    if (pUp === undefined) dir = -1;
    else if (pDir === -1) dir = close > dn ? 1 : -1;
    else dir = close < up ? -1 : 1;
    out[i] = dir === 1 ? { up, dir } : { down: dn, dir };
    pUp = up;
    pDn = dn;
    pDir = dir;
    pClose = close;
  }
  return out;
}

/**
 * Ichimoku cloud (conversion c, base b, span B s, displacement d): conversion and base lines are the
 * midpoints of the c / b bar range; leading span A ((conversion + base) / 2) and span B (midpoint of
 * s bars) are shifted d − 1 bars forward, the lagging span (the close) d − 1 bars back. The leading
 * spans' last d − 1 values fall after the last bar: ichimokuAhead has them.
 */
export function ichimoku(list, [c = 9, b = 26, s = 52, d = 26] = []) {
  c = int(c, 9);
  b = int(b, 26);
  s = int(s, 52);
  d = int(d, 26);
  const len = list.length;
  const mid = (n, i) => midRange(list, n, i);
  const conv = new Array(len);
  const base = new Array(len);
  const spanBRaw = new Array(len);
  for (let i = 0; i < len; i++) {
    conv[i] = mid(c, i);
    base[i] = mid(b, i);
    spanBRaw[i] = mid(s, i);
  }
  const off = d - 1;
  const spanA = new Array(len);
  const spanB = new Array(len);
  const lag = new Array(len);
  for (let i = 0; i < len; i++) {
    const j = i - off;
    if (j >= 0 && conv[j] !== undefined && base[j] !== undefined) spanA[i] = (conv[j] + base[j]) / 2;
    if (j >= 0) spanB[i] = spanBRaw[j];
    if (i + off < len) lag[i] = num(list[i + off].close);
  }
  return rows(len, { conv, base, spanA, spanB, lag });
}

// The midpoint of the high / low range of the n bars ending at i.
function midRange(list, n, i) {
  const h = highest(list, n, i);
  const l = lowest(list, n, i);
  return h === undefined || l === undefined ? undefined : (h + l) / 2;
}

/**
 * Ichimoku's leading spans after the last bar (the cloud ahead of price): element k is { spanA, spanB }
 * for k + 1 bars after it, from the bars d − 1 back; d − 1 elements. A span without enough history is
 * left out.
 */
export function ichimokuAhead(list, [c = 9, b = 26, s = 52, d = 26] = []) {
  c = int(c, 9);
  b = int(b, 26);
  s = int(s, 52);
  d = int(d, 26);
  const len = list.length;
  const off = d - 1;
  const out = [];
  for (let k = 0; k < off; k++) {
    const j = len - off + k;
    const r = {};
    if (j >= 0) {
      const cv = midRange(list, c, j);
      const bv = midRange(list, b, j);
      const sv = midRange(list, s, j);
      if (cv !== undefined && bv !== undefined) r.spanA = (cv + bv) / 2;
      if (sv !== undefined) r.spanB = sv;
    }
    out.push(r);
  }
  return out;
}

/** Donchian channels: highest high / lowest low of n bars and their midpoint. */
export function donchian(list, [n = 20] = []) {
  n = int(n, 20);
  return list.map((k, i) => {
    const u = highest(list, n, i);
    const l = lowest(list, n, i);
    return u === undefined || l === undefined ? {} : { upper: u, basis: (u + l) / 2, lower: l };
  });
}

/** Keltner channels: EMA(close, n) ± mult·ATR(atrN). */
export function keltner(list, [n = 20, mult = 2, atrN = 10] = []) {
  n = int(n, 20);
  atrN = int(atrN, 10);
  const m = isNum(mult) ? mult : 2;
  const basis = emaSeries(closes(list), n);
  const atr = atrSeries(list, atrN);
  return list.map((k, i) => (basis[i] === undefined || atr[i] === undefined ? {} : { upper: basis[i] + m * atr[i], basis: basis[i], lower: basis[i] - m * atr[i] }));
}

export function atr(list, [n = 14] = []) {
  return rows(list.length, { atr: atrSeries(list, int(n, 14)) });
}

/** Stochastic: %K = SMA(100·(close − LL) / (HH − LL), smoothK), %D = SMA(%K, smoothD). */
export function stoch(list, [n = 14, smoothK = 1, smoothD = 3] = []) {
  n = int(n, 14);
  const raw = list.map((k, i) => {
    const h = highest(list, n, i);
    const l = lowest(list, n, i);
    if (h === undefined || l === undefined || h === l) return undefined;
    return (100 * (num(k.close) - l)) / (h - l);
  });
  const k = smaSeries(raw, int(smoothK, 1));
  return rows(list.length, { k, d: smaSeries(k, int(smoothD, 3)) });
}

/** Stochastic RSI: the stochastic of RSI(rsiN) over stochN bars, %K smoothed by k, %D by d. */
export function stochRsi(list, [smoothK = 3, smoothD = 3, rsiN = 14, stochN = 14] = []) {
  const r = rsiSeries(closes(list), int(rsiN, 14));
  const n = int(stochN, 14);
  const raw = r.map((v, i) => {
    if (v === undefined || i < n - 1) return undefined;
    let h = -Infinity;
    let l = Infinity;
    for (let j = i - n + 1; j <= i; j++) {
      if (r[j] === undefined) return undefined;
      h = Math.max(h, r[j]);
      l = Math.min(l, r[j]);
    }
    return h === l ? undefined : (100 * (v - l)) / (h - l);
  });
  const k = smaSeries(raw, int(smoothK, 3));
  return rows(list.length, { k, d: smaSeries(k, int(smoothD, 3)) });
}

/** Money flow index: 100 − 100 / (1 + Σ positive flow / Σ negative flow) of n bars (typical price · volume). */
export function mfi(list, [n = 14] = []) {
  n = int(n, 14);
  const tp = list.map((k) => (num(k.high) + num(k.low) + num(k.close)) / 3);
  const pos = new Array(list.length);
  const neg = new Array(list.length);
  for (let i = 1; i < list.length; i++) {
    const flow = tp[i] * num(list[i].volume);
    pos[i] = tp[i] > tp[i - 1] ? flow : 0;
    neg[i] = tp[i] < tp[i - 1] ? flow : 0;
  }
  const sp = sumSeries(pos, n);
  const sn = sumSeries(neg, n);
  return rows(list.length, {
    mfi: sp.map((p, i) => {
      const q = sn[i];
      if (p === undefined || q === undefined) return undefined;
      if (q === 0) return p === 0 ? undefined : 100;
      return 100 - 100 / (1 + p / q);
    }),
  });
}

/**
 * Aroon: 100·(n − bars since the highest high) / n and the same for the lowest low, over the last
 * n + 1 bars (the most recent bar wins a tie).
 */
export function aroon(list, [n = 14] = []) {
  n = int(n, 14);
  return list.map((k, i) => {
    if (i < n) return {};
    let hi = i;
    let lo = i;
    for (let j = i - 1; j >= i - n; j--) {
      if (num(list[j].high) > num(list[hi].high)) hi = j;
      if (num(list[j].low) < num(list[lo].low)) lo = j;
    }
    return { up: (100 * (n - (i - hi))) / n, down: (100 * (n - (i - lo))) / n };
  });
}

/** Chaikin money flow: Σ(money flow multiplier · volume) / Σ(volume) over n bars. */
export function cmf(list, [n = 20] = []) {
  n = int(n, 20);
  const mfv = list.map((k) => {
    const h = num(k.high);
    const l = num(k.low);
    const c = num(k.close);
    return h === l ? 0 : (((c - l) - (h - c)) / (h - l)) * num(k.volume);
  });
  const a = sumSeries(mfv, n);
  const v = sumSeries(list.map((k) => num(k.volume)), n);
  return rows(list.length, { cmf: a.map((x, i) => (x !== undefined && v[i] > 0 ? x / v[i] : undefined)) });
}

/**
 * Standard pivot points from the previous UTC day's high, low and close (P = (H + L + C) / 3, R1 = 2P − L,
 * S1 = 2P − H, R2 = P + (H − L), S2 = P − (H − L), R3 = H + 2(P − L), S3 = L − 2(H − P)). The days come
 * from the bars themselves: the first one counts only when its first bar opens the day (a partial day
 * would give wrong levels). On 1D and longer bars each bar is a day of its own: the previous bar's.
 */
export function pivots(list) {
  const out = new Array(list.length);
  let day = null;
  let prev = null; // the previous complete day { h, l, c }
  let cur = null;
  let first = true;
  for (let i = 0; i < list.length; i++) {
    const k = list[i];
    const ts = num(k.timestamp);
    const d = Math.floor(ts / DAY_MS);
    if (d !== day) {
      if (cur && (!first || cur.complete)) prev = cur;
      else if (cur) prev = null;
      if (cur) first = false;
      day = d;
      cur = { h: num(k.high), l: num(k.low), c: num(k.close), complete: ts - d * DAY_MS === 0 };
    } else {
      cur.h = Math.max(cur.h, num(k.high));
      cur.l = Math.min(cur.l, num(k.low));
      cur.c = num(k.close);
    }
    if (!prev) {
      out[i] = {};
      continue;
    }
    const { h, l, c } = prev;
    const p = (h + l + c) / 3;
    out[i] = { p, r1: 2 * p - l, s1: 2 * p - h, r2: p + (h - l), s2: p - (h - l), r3: h + 2 * (p - l), s3: l - 2 * (h - p) };
  }
  return out;
}

// ── Catalog ─────────────────────────────────────────────────────────────────────────────────
//
// name: the chart library's indicator name (ours: TL_…); short / full: the names the dialog searches; cat:
// trend | osc | volume | volatility; main: on the price pane (else a pane of its own); params: the
// Inputs tab ({ label, def, min, max, int }); repeat: a variable number of the same parameter (MA 5 10
// 30 60: one line per length) — params then holds that one parameter's definition and def the default
// list. Ours also have figures ({ key, title, type, color }), series, precision and calc.

export const CATEGORIES = Object.freeze([
  ['all', 'All'],
  ['trend', 'Trend (main pane)'],
  ['osc', 'Oscillators'],
  ['volume', 'Volume'],
  ['volatility', 'Volatility'],
  ['fx', 'Custom formulas'],
  ['fav', 'Favourites'],
]);

const P = (label, def, min, max, isInt = true) => Object.freeze({ label, def, min, max, int: isInt });
const len = (label = 'Length', def = 14, max = 500) => P(label, def, 1, max);
const F = (key, title, color, type = 'line') => Object.freeze({ key, title, type, color });

const DEFS = [
  // The chart library's built-ins (their defaults as its version 10.1 has them).
  { name: 'MA', short: 'MA', full: 'Moving Average', cat: 'trend', main: true, repeat: true, def: [5, 10, 30, 60], params: [len('Length', 5)] },
  { name: 'EMA', short: 'EMA', full: 'Exponential Moving Average', cat: 'trend', main: true, repeat: true, def: [6, 12, 20], params: [len('Length', 6)] },
  { name: 'SMA', short: 'SMA', full: 'Smoothed Moving Average', cat: 'trend', main: true, params: [len('Length', 12), len('Weight', 2, 100)],
    check: (p) => (p[1] >= p[0] ? 'Weight must be less than the length' : null) },
  { name: 'BOLL', short: 'BOLL', full: 'Bollinger Bands', cat: 'volatility', main: true, params: [P('Length', 20, 2, 500), P('StdDev', 2, 0.1, 10, false)] },
  { name: 'SAR', short: 'SAR', full: 'Parabolic SAR', cat: 'trend', main: true, params: [P('Start (%)', 2, 0.1, 20, false), P('Increment (%)', 2, 0.1, 20, false), P('Maximum (%)', 20, 1, 100, false)] },
  { name: 'BBI', short: 'BBI', full: 'Bull and Bear Index', cat: 'trend', main: true, params: [len('MA length 1', 3), len('MA length 2', 6), len('MA length 3', 12), len('MA length 4', 24)] },
  { name: 'AVP', short: 'AVP', full: 'Average Price', cat: 'trend', main: true, params: [] },
  { name: 'MACD', short: 'MACD', full: 'Moving Average Convergence Divergence', cat: 'osc', main: false, params: [len('Fast length', 12), len('Slow length', 26), len('Signal smoothing', 9)] },
  { name: 'RSI', short: 'RSI', full: 'Relative Strength Index', cat: 'osc', main: false, repeat: true, def: [6, 12, 24], params: [len('Length', 6)] },
  { name: 'KDJ', short: 'KDJ', full: 'KDJ (Stochastic K, D, J)', cat: 'osc', main: false, params: [len('Length', 9), len('K smoothing', 3, 100), len('D smoothing', 3, 100)] },
  { name: 'VOL', short: 'VOL', full: 'Volume (with moving averages)', cat: 'volume', main: false, repeat: true, def: [5, 10, 20], params: [len('MA length', 5)] },
  { name: 'OBV', short: 'OBV', full: 'On Balance Volume', cat: 'volume', main: false, params: [len('MA length', 30)] },
  { name: 'CCI', short: 'CCI', full: 'Commodity Channel Index', cat: 'osc', main: false, params: [len('Length', 20)] },
  { name: 'DMI', short: 'DMI', full: 'Directional Movement Index', cat: 'osc', main: false, params: [len('DI length', 14), len('ADX smoothing', 6)] },
  { name: 'BIAS', short: 'BIAS', full: 'Bias Ratio', cat: 'osc', main: false, repeat: true, def: [6, 12, 24], params: [len('Length', 6)] },
  { name: 'BRAR', short: 'BRAR', full: 'BRAR (Sentiment)', cat: 'osc', main: false, params: [len('Length', 26)] },
  { name: 'CR', short: 'CR', full: 'Energy Index (CR)', cat: 'osc', main: false, params: [len('Length', 26), len('MA length 1', 10), len('MA length 2', 20), len('MA length 3', 40), len('MA length 4', 60)] },
  { name: 'PSY', short: 'PSY', full: 'Psychological Line', cat: 'osc', main: false, params: [len('Length', 12), len('MA length', 6)] },
  { name: 'DMA', short: 'DMA', full: 'Different of Moving Average', cat: 'osc', main: false, params: [len('Short length', 10), len('Long length', 50), len('MA length', 10)] },
  { name: 'TRIX', short: 'TRIX', full: 'Triple Exponential Average', cat: 'osc', main: false, params: [len('Length', 12), len('MA length', 9)] },
  { name: 'VR', short: 'VR', full: 'Volume Ratio', cat: 'volume', main: false, params: [len('Length', 26), len('MA length', 6)] },
  { name: 'WR', short: 'WR', full: 'Williams %R', cat: 'osc', main: false, repeat: true, def: [6, 10, 14], params: [len('Length', 6)] },
  { name: 'MTM', short: 'MTM', full: 'Momentum', cat: 'osc', main: false, params: [len('Length', 12), len('MA length', 6)] },
  { name: 'EMV', short: 'EMV', full: 'Ease of Movement', cat: 'volume', main: false, params: [len('Length', 14), len('MA length', 9)] },
  { name: 'ROC', short: 'ROC', full: 'Rate of Change', cat: 'osc', main: false, params: [len('Length', 12), len('MA length', 6)] },
  { name: 'PVT', short: 'PVT', full: 'Price and Volume Trend', cat: 'volume', main: false, params: [] },
  { name: 'AO', short: 'AO', full: 'Awesome Oscillator', cat: 'osc', main: false, params: [len('Fast length', 5), len('Slow length', 34)] },

  // Ours.
  { name: 'TL_VWAP', short: 'VWAP', full: 'Volume Weighted Average Price (UTC session)', cat: 'trend', main: true, series: 'price', calc: vwap,
    params: [P('Bands multiplier (0 = off)', 1, 0, 10, false)],
    figures: [F('vwap', 'VWAP', '#2962ff'), F('upper', 'Upper', '#20b26c'), F('lower', 'Lower', '#20b26c')] },
  { name: 'TL_SUPERTREND', short: 'Supertrend', full: 'Supertrend', cat: 'trend', main: true, series: 'price', calc: supertrend,
    params: [len('ATR length', 10), P('Factor', 3, 0.1, 20, false)],
    figures: [F('up', 'Up trend', '#20b26c'), F('down', 'Down trend', '#ef454a')] },
  { name: 'TL_ICHIMOKU', short: 'Ichimoku', full: 'Ichimoku Cloud', cat: 'trend', main: true, series: 'price', calc: ichimoku,
    params: [len('Conversion line length', 9), len('Base line length', 26), len('Leading span B length', 52), len('Displacement', 26)],
    figures: [F('conv', 'Conversion', '#2962ff'), F('base', 'Base', '#c2185b'), F('lag', 'Lagging span', '#7cb342'), F('spanA', 'Leading span A', '#26a69a'), F('spanB', 'Leading span B', '#ef5350')] },
  { name: 'TL_DONCHIAN', short: 'DC', full: 'Donchian Channels', cat: 'volatility', main: true, series: 'price', calc: donchian,
    params: [len('Length', 20)],
    figures: [F('upper', 'Upper', '#2962ff'), F('basis', 'Basis', '#ff9600'), F('lower', 'Lower', '#2962ff')] },
  { name: 'TL_KELTNER', short: 'KC', full: 'Keltner Channels', cat: 'volatility', main: true, series: 'price', calc: keltner,
    params: [len('EMA length', 20), P('Multiplier', 2, 0.1, 10, false), len('ATR length', 10)],
    figures: [F('upper', 'Upper', '#2962ff'), F('basis', 'Basis', '#ff9600'), F('lower', 'Lower', '#2962ff')] },
  { name: 'TL_ATR', short: 'ATR', full: 'Average True Range', cat: 'volatility', main: false, series: 'price', calc: atr,
    params: [len('Length', 14)], figures: [F('atr', 'ATR', '#e11d74')] },
  { name: 'TL_STOCH', short: 'Stoch', full: 'Stochastic', cat: 'osc', main: false, precision: 2, calc: stoch,
    params: [len('%K length', 14), len('%K smoothing', 1, 100), len('%D smoothing', 3, 100)],
    figures: [F('k', '%K', '#2962ff'), F('d', '%D', '#ff9600')] },
  { name: 'TL_STOCHRSI', short: 'Stoch RSI', full: 'Stochastic RSI', cat: 'osc', main: false, precision: 2, calc: stochRsi,
    params: [len('K', 3, 100), len('D', 3, 100), len('RSI length', 14), len('Stochastic length', 14)],
    figures: [F('k', 'K', '#2962ff'), F('d', 'D', '#ff9600')] },
  { name: 'TL_MFI', short: 'MFI', full: 'Money Flow Index', cat: 'volume', main: false, precision: 2, calc: mfi,
    params: [len('Length', 14)], figures: [F('mfi', 'MFI', '#935ebd')] },
  { name: 'TL_WMA', short: 'WMA', full: 'Weighted Moving Average', cat: 'trend', main: true, series: 'price', calc: wma,
    params: [len('Length', 9)], figures: [F('wma', 'WMA', '#01c5c4')] },
  { name: 'TL_HMA', short: 'HMA', full: 'Hull Moving Average', cat: 'trend', main: true, series: 'price', calc: hma,
    params: [P('Length', 9, 2, 500)], figures: [F('hma', 'HMA', '#ff9600')] },
  { name: 'TL_VWMA', short: 'VWMA', full: 'Volume Weighted Moving Average', cat: 'trend', main: true, series: 'price', calc: vwma,
    params: [len('Length', 20)], figures: [F('vwma', 'VWMA', '#e11d74')] },
  { name: 'TL_AROON', short: 'Aroon', full: 'Aroon', cat: 'osc', main: false, precision: 2, calc: aroon,
    params: [len('Length', 14)], figures: [F('up', 'Aroon up', '#ff9600'), F('down', 'Aroon down', '#2962ff')] },
  { name: 'TL_CMF', short: 'CMF', full: 'Chaikin Money Flow', cat: 'volume', main: false, precision: 3, calc: cmf,
    params: [len('Length', 20)], figures: [F('cmf', 'CMF', '#20b26c')] },
  { name: 'TL_PIVOTS', short: 'Pivots', full: 'Pivot Points Standard (daily)', cat: 'trend', main: true, series: 'price', calc: pivots, steps: true,
    params: [],
    figures: [F('r3', 'R3', '#ef454a'), F('r2', 'R2', '#ef454a'), F('r1', 'R1', '#ef454a'), F('p', 'P', '#ff9600'), F('s1', 'S1', '#20b26c'), F('s2', 'S2', '#20b26c'), F('s3', 'S3', '#20b26c')] },
];

export const INDICATORS = Object.freeze(DEFS.map((d) => Object.freeze(Object.assign({ custom: !!d.calc, def: d.repeat ? d.def : d.params.map((p) => p.def) }, d))));
export const INDICATOR_BY_NAME = new Map(INDICATORS.map((d) => [d.name, d]));

/** Default parameters of an indicator (a copy), or null when it is not in the catalog. */
export function defaultParams(name) {
  const d = INDICATOR_BY_NAME.get(name);
  return d ? d.def.slice() : null;
}

/** The parameter definition of input `i` of indicator `d` (repeated ones share one, numbered). */
export function paramDef(d, i) {
  if (d.repeat) return Object.assign({}, d.params[0], { label: `${d.params[0].label} ${i + 1}` });
  return d.params[i] || null;
}

/** Why `value` is not a valid input `i` of indicator `d` (null when it is). */
export function paramError(d, i, value) {
  const p = paramDef(d, i);
  if (!p) return 'Unknown parameter';
  if (typeof value !== 'number' || !Number.isFinite(value)) return 'Enter a number';
  if (p.int && !Number.isInteger(value)) return 'Enter a whole number';
  if (value < p.min || value > p.max) return `Between ${p.min} and ${p.max}`;
  return null;
}

/**
 * The parameters `params` of indicator `name` when every one is valid (right count, finite, in range,
 * and the indicator's own check passes); null otherwise.
 */
export function validIndicatorParams(name, params) {
  const d = INDICATOR_BY_NAME.get(name);
  if (!d || !Array.isArray(params)) return null;
  if (d.repeat ? params.length < 1 || params.length > 8 : params.length !== d.params.length) return null;
  for (let i = 0; i < params.length; i++) if (paramError(d, i, params[i])) return null;
  if (d.check && d.check(params)) return null;
  return params.slice();
}

function norm(s) {
  return String(s).toLowerCase().replace(/[^a-z0-9%]+/g, ' ').trim();
}

// Characters of q in s, in order (not necessarily adjacent).
function subsequence(q, s) {
  let j = 0;
  for (let i = 0; i < s.length && j < q.length; i++) if (s[i] === q[j]) j++;
  return j === q.length;
}

/**
 * How well `query` matches an indicator (higher is better; 0 = no match): its short name first (exact,
 * prefix, contains), then the full name (word prefix, contains, every word of the query), then the
 * letters of the query in order (e.g. "bb" → Bollinger Bands, "stchrsi" → Stochastic RSI).
 */
export function searchScore(d, query) {
  const q = norm(query);
  if (!q) return 1;
  const short = norm(d.short);
  const full = norm(d.full);
  const flat = q.replace(/ /g, '');
  if (short === q || short.replace(/ /g, '') === flat) return 100;
  if (short.startsWith(q)) return 90;
  if (short.includes(q)) return 80;
  if (full.split(' ').some((w) => w.startsWith(q)) || full.startsWith(q)) return 70;
  if (full.includes(q)) return 60;
  const words = q.split(' ');
  if (words.length > 1 && words.every((w) => short.includes(w) || full.includes(w))) return 50;
  const initials = full.split(' ').map((w) => w[0]).join('');
  if (initials.startsWith(flat)) return 45;
  if (flat.length >= 2 && (subsequence(flat, short.replace(/ /g, '')) || subsequence(flat, full.replace(/ /g, '')))) return 20;
  return 0;
}

/** Catalog entries matching `query`, best first (catalog order among equals). */
export function searchIndicators(query, list = INDICATORS) {
  return list
    .map((d, i) => ({ d, i, s: searchScore(d, query) }))
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s || a.i - b.i)
    .map((x) => x.d);
}
