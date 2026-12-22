// Pure helpers of the chart's axes (no DOM, no chart): the stacked-label layout of the price and time
// axes, the bar-close countdown and the clock offset to the server's time. src/kline.js draws with
// them; the unit tests import them in node.

import { apiInterval, periodStart, nextPeriodStart } from './market.js';

// ── Label layout ────────────────────────────────────────────────────────────────────────────

/**
 * Lays out labels along one axis so that none overlap: they are sorted by their wanted position and
 * pushed apart, a run of touching labels moving as one block centred on where its labels want to be.
 * A pinned label (the last price) does not move: its block is placed around it. Labels keep their
 * order. Blocks stay within [min, max]; when everything does not fit, the lowest-priority labels are
 * hidden first. Labels that overlap a blocker (the crosshair's label, drawn on top) are hidden.
 *
 *   labels: [{ id, pos, size, lead?, priority?, pinned? }]
 *     pos   where the label's anchor wants to be (the price's y, the time's x)
 *     size  its extent along the axis (height on the price axis, width on the time axis)
 *     lead  anchor offset from the label's start (default size / 2: centred on the anchor)
 *   opts:   { min = 0, max = Infinity, gap = 0, blockers = [[from, to], …] }
 *
 * Returns the labels in input order, each a copy with `start` (its top / left edge), `pos` (where its
 * anchor is drawn), `moved` and `hidden`.
 */
export function layoutLabels(labels, opts = {}) {
  const min = Number.isFinite(opts.min) ? opts.min : 0;
  const max = Number.isFinite(opts.max) ? opts.max : Infinity;
  const gap = Math.max(0, Number(opts.gap) || 0);
  const blockers = Array.isArray(opts.blockers) ? opts.blockers.filter((b) => Array.isArray(b) && b[1] > b[0]) : [];
  const out = labels.map((l, i) => {
    const size = Math.max(0, Number(l.size) || 0);
    const lead = Number.isFinite(l.lead) ? l.lead : size / 2;
    return Object.assign({}, l, { size, lead, priority: Number(l.priority) || 0, pinned: !!l.pinned, idx: i,
      want: Number(l.pos) - lead, start: Number(l.pos) - lead, hidden: !Number.isFinite(Number(l.pos)), moved: false });
  });
  // Too many for the room: drop the least important (pinned last, then the later one) until they fit.
  let shown = out.filter((l) => !l.hidden);
  const room = max - min;
  const need = (list) => list.reduce((s, l) => s + l.size, 0) + gap * Math.max(0, list.length - 1);
  if (Number.isFinite(room)) {
    const byLeast = shown.slice().sort((a, b) => (a.pinned - b.pinned) || (a.priority - b.priority) || (b.idx - a.idx));
    while (shown.length && need(shown) > room) {
      const drop = byLeast.shift();
      drop.hidden = true;
      shown = shown.filter((l) => l !== drop);
    }
  }
  // Sweep in order of the wanted start; ties: the more important label first.
  shown.sort((a, b) => (a.want - b.want) || (b.priority - a.priority) || (a.idx - b.idx));
  const offsets = (block) => {
    let off = 0;
    for (const l of block.items) {
      l.off = off;
      off += l.size + gap;
    }
    block.size = off - gap;
  };
  const place = (block) => {
    let pinned = null;
    for (const l of block.items) if (l.pinned && (!pinned || l.priority > pinned.priority)) pinned = l;
    offsets(block);
    // A pinned label near an edge: its neighbours on the crowded side go over to the other side
    // instead of pushing it off its place (e.g. a mark price equal to the last price at the bottom).
    for (let n = 0; pinned && n < block.items.length; n++) {
      const i = block.items.indexOf(pinned);
      const start = pinned.want - pinned.off;
      const end = start + block.size;
      const next = block.items[i + 1];
      const prev = block.items[i - 1];
      if (end > max + 1e-9 && next && start - next.size - gap >= min - 1e-9) block.items.splice(i, 2, next, pinned);
      else if (start < min - 1e-9 && prev && end + prev.size + gap <= max + 1e-9) block.items.splice(i - 1, 2, pinned, prev);
      else break;
      offsets(block);
    }
    let sum = 0;
    for (const l of block.items) sum += l.want - l.off;
    block.start = pinned ? pinned.want - pinned.off : sum / block.items.length;
    if (Number.isFinite(max)) block.start = Math.min(block.start, max - block.size);
    block.start = Math.max(block.start, min);
  };
  const stack = [];
  for (const l of shown) {
    const b = { items: [l] };
    place(b);
    stack.push(b);
    while (stack.length > 1) {
      const a = stack[stack.length - 2];
      const c = stack[stack.length - 1];
      if (a.start + a.size + gap <= c.start + 1e-9) break;
      stack.splice(stack.length - 2, 2, { items: a.items.concat(c.items) });
      place(stack[stack.length - 1]);
    }
  }
  for (const b of stack) {
    for (const l of b.items) {
      l.start = b.start + l.off;
      l.moved = Math.abs(l.start - l.want) > 0.5;
    }
  }
  for (const l of shown) if (blockers.some(([from, to]) => l.start < to && l.start + l.size > from)) l.hidden = true;
  return out.map((l) => {
    const r = Object.assign({}, l, { pos: l.start + l.lead });
    delete r.want;
    delete r.off;
    delete r.idx;
    return r;
  });
}

/** True when two laid-out labels overlap (for tests and checks). */
export function overlaps(a, b, gap = 0) {
  return a.start < b.start + b.size + gap - 1e-9 && b.start < a.start + a.size + gap - 1e-9;
}

// ── Colours ─────────────────────────────────────────────────────────────────────────────────

/** '#rrggbb' / '#rgb' / 'rgb(a)(…)' → [r, g, b] (alpha dropped), or null. */
export function parseColor(c) {
  const s = String(c || '').trim();
  let m = /^#([0-9a-f]{6})$/i.exec(s);
  if (m) {
    const n = parseInt(m[1], 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }
  m = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/i.exec(s);
  if (m) return [m[1], m[2], m[3]].map((h) => parseInt(h + h, 16));
  m = /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})/i.exec(s);
  if (m) return [m[1], m[2], m[3]].map((v) => Math.min(255, Number(v)));
  return null;
}

/** The colour without its transparency (an axis label's background must be solid). */
export function solidColor(c, fallback = '#2962ff') {
  const rgb = parseColor(c);
  return rgb ? `rgb(${rgb[0]}, ${rgb[1]}, ${rgb[2]})` : fallback;
}

/** Text colour readable on `bg`: white, or near-black on light backgrounds. */
export function textOn(bg) {
  const rgb = parseColor(bg);
  if (!rgb) return '#ffffff';
  const [r, g, b] = rgb.map((v) => {
    const x = v / 255;
    return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.45 ? '#131722' : '#ffffff';
}

// ── Bar-close countdown ─────────────────────────────────────────────────────────────────────

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** Open time (ms, UTC) of the bar of interval `code` ('1', '60', '1D', '1W', '1M', …) that contains `ms`. */
export function barStart(code, ms) {
  const iv = apiInterval(code);
  return iv ? periodStart(ms, iv) : NaN;
}

/** Close time (ms) of the bar of interval `code` that opens at (or contains) `ms`: the server's next open. */
export function barClose(code, ms) {
  const iv = apiInterval(code);
  return iv ? nextPeriodStart(ms, iv) : NaN;
}

/** Nominal length of a bar of `code` in ms (a month: 30 days), for picking the countdown format. */
export function barLength(code) {
  if (code === '1S') return SECOND;
  if (code === '1D') return DAY;
  if (code === '1W') return 7 * DAY;
  if (code === '1M') return 30 * DAY;
  const n = Number(code);
  return Number.isInteger(n) && n > 0 ? n * MINUTE : NaN;
}

const p2 = (n) => String(n).padStart(2, '0');

/**
 * Time left as the label shows it: "45" (under a minute on sub-minute bars), "04:59", "03:59:59", or
 * "3d 04h" from a day on. The format follows the bar length, so it does not change width every
 * second: a 1-minute bar counts "00:59" … "00:00".
 */
export function formatCountdown(ms, length = Infinity) {
  const t = Math.max(0, Math.floor(ms / SECOND));
  const d = Math.floor(t / 86400);
  const h = Math.floor((t % 86400) / 3600);
  const m = Math.floor((t % 3600) / 60);
  const s = t % 60;
  if (d >= 1) return `${d}d ${p2(h)}h`;
  if (length > HOUR || t >= 3600) return `${p2(h)}:${p2(m)}:${p2(s)}`;
  if (length >= MINUTE || t >= 60) return `${p2(m)}:${p2(s)}`;
  return p2(s);
}

/**
 * The countdown under the last-price label, or null when it is not shown: 1-second bars, or a last
 * bar that is not the live one (an older bar, e.g. in bar replay or before the new bar's first trade).
 */
export function countdownText(code, lastBarTime, now) {
  if (code === '1S' || !Number.isFinite(lastBarTime) || !Number.isFinite(now)) return null;
  const start = barStart(code, now);
  if (!Number.isFinite(start) || lastBarTime !== start) return null;
  return formatCountdown(barClose(code, now) - now, barLength(code));
}

/**
 * Offset to add to Date.now() for the server's clock, from a GET /v5/market/time answer sent at `sentAt` and
 * received at `receivedAt` (local ms): the server's time against the middle of the round trip. 0 when
 * the answer is unusable or the offset is absurd (over a day).
 */
export function serverOffset(json, sentAt, receivedAt) {
  const r = json && json.result;
  let server = NaN;
  if (r && /^\d{18,20}$/.test(String(r.timeNano))) server = Number(r.timeNano) / 1e6;
  else if (r && /^\d{9,11}$/.test(String(r.timeSecond))) server = Number(r.timeSecond) * 1000;
  else if (json && Number.isFinite(json.time)) server = json.time;
  if (!Number.isFinite(server) || !Number.isFinite(sentAt) || !Number.isFinite(receivedAt) || receivedAt < sentAt) return 0;
  const off = Math.round(server - (sentAt + receivedAt) / 2);
  return Math.abs(off) < DAY ? off : 0;
}
