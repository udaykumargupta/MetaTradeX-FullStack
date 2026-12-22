// "Go to" of the Pro chart page (src/kline.js): parsing and checking the dialog's date / time fields,
// turning them into the open time of a market bar, and where the chart loads and scrolls for it. Pure
// (no DOM, no chart): `partsAt(ms)` gives the calendar fields { Y, M (0-11), D, h, m, s } of a time in
// the chart's timezone (kline.js: timeParts).

import { periodStart } from './market.js';

const DAY_MS = 24 * 3600e3;
export const SECONDS_BACK_MS = 24 * 3600e3 - 5 * 60e3; // 1 s bars: the data source keeps a rolling 24 h; 5 min slack for clocks
const MIN_SPACE = 1; // the chart library's barSpaceLimit (kline.js)
const MAX_SPACE = 50;

const pad2 = (n) => String(n).padStart(2, '0');

/** `YYYY-MM-DD` (what a date input gives) → { Y, M (0-11), D }; a real date from 2000 on, else null. */
export function parseDate(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s == null ? '' : s).trim());
  if (!m) return null;
  const Y = +m[1];
  const M = +m[2] - 1;
  const D = +m[3];
  const d = new Date(Date.UTC(Y, M, D));
  if (Y < 2000 || d.getUTCFullYear() !== Y || d.getUTCMonth() !== M || d.getUTCDate() !== D) return null;
  return { Y, M, D };
}

/** `H:MM` / `HH:MM` (24-hour; `:SS` too with `seconds`) → { h, m, s }; '' is 00:00; else null. */
export function parseTime(s, { seconds = false } = {}) {
  const t = String(s == null ? '' : s).trim();
  if (!t) return { h: 0, m: 0, s: 0 };
  const m = (seconds ? /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/ : /^(\d{1,2}):(\d{2})$/).exec(t);
  if (!m) return null;
  const h = +m[1];
  const min = +m[2];
  const sec = m[3] === undefined ? 0 : +m[3];
  return h < 24 && min < 60 && sec < 60 ? { h, m: min, s: sec } : null;
}

// Local time minus UTC at `ms`, in ms.
function offsetAt(ms, partsAt) {
  const p = partsAt(ms);
  return Date.UTC(p.Y, p.M, p.D, p.h, p.m, p.s) - Math.floor(ms / 1000) * 1000;
}

/**
 * UTC ms of a wall-clock time in the chart's timezone. The offsets a day either side are tried: an
 * ambiguous time (clocks going back) takes the earlier instant; a time that does not exist (clocks
 * going forward) is read with the offset before the change, i.e. moved forward by the gap.
 */
export function zonedToUtc({ Y, M, D, h = 0, m = 0, s = 0 }, partsAt) {
  const wall = Date.UTC(Y, M, D, h, m, s);
  const before = offsetAt(wall - DAY_MS, partsAt);
  const after = offsetAt(wall + DAY_MS, partsAt);
  const fits = [before, after].map((o) => wall - o).filter((t) => offsetAt(t, partsAt) === wall - t);
  return fits.length ? Math.min(...fits) : wall - before;
}

const daily = (interval) => interval === 'D' || interval === 'W' || interval === 'M';

/**
 * Open time of the market bar for the picked fields (`interval` a market API interval): intraday, the bar that
 * contains that moment; D / W / M, the last bar the chart labels with that date or before in its
 * timezone (bars open at 00:00 UTC, which is the day before west of UTC). Daily and longer ignore the time.
 */
export function targetTime(fields, interval, partsAt) {
  if (daily(interval)) return periodStart(zonedToUtc({ Y: fields.Y, M: fields.M, D: fields.D }, partsAt) + DAY_MS - 1, interval);
  return periodStart(zonedToUtc(fields, partsAt), interval);
}

/** The date and time inputs' values for `ms` in the chart's timezone. */
export function inputValues(ms, partsAt, { seconds = false } = {}) {
  const p = partsAt(ms);
  return { date: `${p.Y}-${pad2(p.M + 1)}-${pad2(p.D)}`, time: `${pad2(p.h)}:${pad2(p.m)}${seconds ? ':' + pad2(p.s) : ''}` };
}

/**
 * The dialog's fields checked: { t, t2, fit } (bar open times, ms) or { error, fields: [input names] }.
 * tab 'date' reads date / time, 'range' reads from / to ({ date, time }). `fmt(ms)` writes the 1 s floor
 * in the error (default: the inputs' own format).
 */
export function checkGoto({ tab, date, time, from, to, interval, partsAt, now, fmt }) {
  const seconds = interval === '1s';
  const pick = (d, tm, dName, tName) => {
    const day = parseDate(d);
    // A date input gives '' while empty or half typed.
    if (!day) return { error: String(d == null ? '' : d).trim() ? 'Enter a date from 2000 on' : 'Enter a full date', fields: [dName] };
    const hms = daily(interval) ? { h: 0, m: 0, s: 0 } : parseTime(tm, { seconds });
    if (!hms) return { error: seconds ? 'Enter a time as HH:MM or HH:MM:SS, 24-hour' : 'Enter a time as HH:MM, 24-hour', fields: [tName] };
    return { t: targetTime(Object.assign(day, hms), interval, partsAt) };
  };
  let a;
  let b;
  if (tab === 'range') {
    a = pick(from && from.date, from && from.time, 'fromDate', 'fromTime');
    if (a.error) return a;
    b = pick(to && to.date, to && to.time, 'toDate', 'toTime');
    if (b.error) return b;
    if (b.t < a.t) return { error: '"To" is before "From"', fields: ['toDate', 'toTime'] };
  } else {
    a = pick(date, time, 'date', 'time');
    if (a.error) return a;
    b = a;
  }
  if (seconds) {
    const floor = now - SECONDS_BACK_MS;
    if (a.t < floor) {
      const when = typeof fmt === 'function' ? fmt(floor) : Object.values(inputValues(floor, partsAt, { seconds: true })).join(' ');
      return { error: `1-second bars only go back 24 hours. Pick a time after ${when}, or switch to 1m.`, fields: tab === 'range' ? ['fromDate', 'fromTime'] : ['date', 'time'] };
    }
  }
  return { t: a.t, t2: b.t, fit: b.t !== a.t };
}

/** Index of the last bar with time ≤ t (-1: before the first). Bars ascending by `.time`. */
export function indexAtOrBefore(bars, t) {
  let lo = 0;
  let hi = bars.length - 1;
  let out = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (bars[mid].time <= t) {
      out = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return out;
}

/** Index of the first bar with time ≥ t (bars.length: after the last). */
export function indexAtOrAfter(bars, t) {
  const i = indexAtOrBefore(bars, t);
  return i >= 0 && bars[i].time === t ? i : i + 1;
}

/**
 * What to load for a jump to t (… t2): the contiguous live series when t − pad bars … now fits in one
 * feed call (`max` bars) or the range reaches now ({ past: false, countBack }), else a window of pad bars
 * either side ending pad + 1 bars after t2 ({ past: true, to (ms), countBack }); a window wider than
 * `max` loses its From end. `span`: the interval's shortest bar (ms).
 */
export function jumpPlan({ t, t2 = t, now, span, pad, max, init }) {
  const back = Math.ceil((now - t) / span);
  if (back + pad + 1 <= max || t2 + (pad + 1) * span >= now) return { past: false, countBack: Math.min(max, Math.max(init, back + pad + 1)) };
  return { past: true, to: t2 + (pad + 1) * span, countBack: Math.min(max, Math.ceil((t2 - t) / span) + 1 + 2 * pad) };
}

/** Bar spacing (px) that fits n bars into a pane `width` px wide, within the chart library's limits. */
export function fitSpace(n, width) {
  return Math.max(MIN_SPACE, Math.min(MAX_SPACE, (width - 8) / Math.max(1, n)));
}

/**
 * Where a jump lands: { space, rightIndex } (the index whose right side goes to the pane's right edge,
 * the chart library's scrollToDataIndex) or { space, now: true } (scroll to the live bar, with its margin).
 * The date tab keeps the spacing and centres bar i; a range (fit) is spaced to fill the pane and centred,
 * or pinned at its To end when it is too wide ({ cut: true }). A live series never scrolls past its last
 * bar's margin; a past window may (newer bars load there). The margin is marginPx plus `ahead` bars (the
 * Ichimoku projection) at the spacing, up to half the pane, as kline.js's applyRightMargin sets it.
 */
export function jumpView({ len, i, i2 = i, width, space, live, marginPx, ahead = 0, atStart = false, fit = false }) {
  const margin = (s) => marginPx + Math.min(ahead * s, width / 2);
  if (fit) {
    const n = i2 - i + 1;
    const s = fitSpace(n, width);
    const visible = width / s;
    const r = n <= visible ? i2 + (visible - n) / 2 - 0.5 : i2;
    if (live && (i2 >= len - 1 || r > len - 1 + margin(s) / s)) {
      // n bars beside a margin that grows with the spacing: n·s + margin(s) = width − 8
      let sn = fitSpace(n + ahead, width - marginPx);
      if (ahead * sn > width / 2) sn = fitSpace(n, width / 2 - marginPx);
      return Object.assign({ space: sn, now: true }, n * sn + margin(sn) > width - 8 + 1e-6 ? { cut: true } : {});
    }
    return Object.assign({ space: s, rightIndex: r }, n > visible ? { cut: true } : {});
  }
  const visible = width / space;
  if (atStart) return { space, rightIndex: Math.min(len - 1, visible - 1) };
  const r = i + visible / 2 - 0.5;
  if (live && r > len - 1 + margin(space) / space) return { space, now: true };
  return { space, rightIndex: r };
}
