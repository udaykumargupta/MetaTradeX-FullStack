// Drawing tools of the Pro chart (ES module, used by src/kline.js): the tool catalog (groups, names,
// shortcuts) and the chart library (v10) overlays that draw them. Written for this extension on the library's
// public overlay API (createPointFigures with line / polygon / rect / circle / text figures); the
// library does the hit-testing, handles and dragging, and keeps the points as time + price so the
// drawings follow zoom, scroll and interval changes.
//
// Every overlay reads its look from extendData.style (see defaultStyle) so the floating toolbar and
// the settings dialog can restyle any tool, and its text from extendData.text.

import {
  barIndexOf,
  distToSegment,
  FIB_RETRACEMENT_LEVELS,
  FIB_EXTENSION_LEVELS,
  FIB_TIME_ZONES,
  FIB_CIRCLE_LEVELS,
  FIB_FAN_LEVELS,
  GANN_BOX_LEVELS,
  fibColor,
  extendLine,
  angleDeg,
  constrain45,
  fibRetracementValue,
  fibExtensionValue,
  regressionFit,
  cycleIndices,
  durationText,
  measure,
  positionStats,
  positionPnlPct,
  positionOutcome,
  orderPosition,
  arcPoints,
  bezierPoints,
  ellipsePoints,
  arrowHead,
  rotatedRect,
  pitchfork,
  gannFan,
} from './draw-geom.js';

export const UP = '#20b26c';
export const DOWN = '#ef454a';
export const DRAW_COLOR = '#2962ff';

// ── Catalog ──────────────────────────────────────────────────────────────────────────────────
// [name, label, clicks (0 = freehand, -1 = click until double-click / Enter), options]
// options: fill (has a fill colour), text (has editable text), shortcut ({code, alt, shift}), line
// (Shift-constrain to 0/45/90°), temp (not saved: ruler, zoom), settle (its points are re-applied
// when it is finished, so the third point moves onto the line it controls).

const T = (name, label, clicks, o = {}) => Object.assign({ name, label, clicks }, o);
const key = (code, shift = false) => ({ code, alt: true, shift });

export const TOOL_GROUPS = Object.freeze([
  { id: 'lines', label: 'Lines', tools: [
    T('segment', 'Trend line', 2, { line: true, shortcut: key('KeyT') }),
    T('rayLine', 'Ray', 2, { line: true }),
    T('tlInfoLine', 'Info line', 2, { line: true }),
    T('straightLine', 'Extended line', 2, { line: true }),
    T('tlTrendAngle', 'Trend angle', 2, { line: true }),
    T('horizontalStraightLine', 'Horizontal line', 1, { shortcut: key('KeyH') }),
    T('horizontalRayLine', 'Horizontal ray', 1, { shortcut: key('KeyJ') }),
    T('verticalStraightLine', 'Vertical line', 1, { shortcut: key('KeyV') }),
    T('tlCrossLine', 'Cross line', 1, { shortcut: key('KeyC') }),
    T('tlParallelChannel', 'Parallel channel', 3, { fill: true, settle: true }),
    T('tlRegression', 'Regression trend', 2, { fill: true }),
    T('tlFlatTopBottom', 'Flat top/bottom', 3, { fill: true, settle: true }),
    T('tlDisjointChannel', 'Disjoint channel', 3, { fill: true, settle: true }),
    T('tlPitchfork', 'Pitchfork', 3, { fill: true }),
  ] },
  { id: 'fib', label: 'Fibonacci & Gann', tools: [
    T('tlFibRetracement', 'Fib retracement', 2, { fill: true, shortcut: key('KeyF') }),
    T('tlFibExtension', 'Trend-based fib extension', 3, { fill: true }),
    T('tlFibChannel', 'Fib channel', 3, { fill: true, settle: true }),
    T('tlFibTimeZone', 'Fib time zone', 2),
    T('tlFibSpeedFan', 'Fib speed resistance fan', 2, { fill: true }),
    T('tlFibCircles', 'Fib circles', 2),
    T('tlGannBox', 'Gann box', 2, { fill: true }),
    T('tlGannFan', 'Gann fan', 2),
  ] },
  { id: 'patterns', label: 'Patterns', tools: [
    T('tlXABCD', 'XABCD pattern', 5, { fill: true }),
    T('tlABCD', 'ABCD pattern', 4),
    T('tlTrianglePattern', 'Triangle pattern', 4, { fill: true }),
    T('tlHeadShoulders', 'Head and shoulders', 7, { fill: true }),
    T('tlThreeDrives', 'Three drives pattern', 7),
    T('tlElliottImpulse', 'Elliott impulse wave (12345)', 6),
    T('tlElliottCorrection', 'Elliott correction wave (ABC)', 4),
    T('tlCyclicLines', 'Cyclic lines', 2),
    T('tlTimeCycles', 'Time cycles', 2),
  ] },
  { id: 'forecast', label: 'Forecasting & measure', tools: [
    T('tlLongPosition', 'Long position', 2, { fill: true }),
    T('tlShortPosition', 'Short position', 2, { fill: true }),
    T('tlDateRange', 'Date range', 2, { fill: true }),
    T('tlPriceRange', 'Price range', 2, { fill: true }),
    T('tlDatePriceRange', 'Date and price range', 2, { fill: true }),
  ] },
  { id: 'shapes', label: 'Shapes', tools: [
    T('brush', 'Brush', 0),
    T('tlHighlighter', 'Highlighter', 0),
    T('tlRectangle', 'Rectangle', 2, { fill: true, shortcut: key('KeyR', true) }),
    T('tlRotatedRectangle', 'Rotated rectangle', 3, { fill: true }),
    T('tlCircle', 'Circle', 2, { fill: true }),
    T('tlEllipse', 'Ellipse', 2, { fill: true }),
    T('tlTriangle', 'Triangle', 3, { fill: true }),
    T('tlPath', 'Path', -1),
    T('tlPolyline', 'Polyline', -1, { fill: true }),
    T('tlArc', 'Arc', 3),
    T('tlCurve', 'Curve', 3),
    T('tlArrow', 'Arrow', 2, { line: true }),
    T('tlArrowMarker', 'Arrow marker', 2, { fill: true }),
    T('tlArrowUp', 'Arrow mark up', 1),
    T('tlArrowDown', 'Arrow mark down', 1),
  ] },
  { id: 'text', label: 'Annotation', tools: [
    T('tlText', 'Text', 1, { text: true }),
    T('tlAnchoredText', 'Anchored text', 1, { text: true }),
    T('tlNote', 'Note', 1, { text: true }),
    T('tlPriceNote', 'Price note', 2),
    T('tlCallout', 'Callout', 2, { text: true, fill: true }),
    T('tlComment', 'Comment', 1, { text: true, fill: true }),
    T('tlPriceLabel', 'Price label', 1),
    T('tlSignpost', 'Signpost', 1, { text: true }),
    T('tlFlagMark', 'Flag mark', 1),
  ] },
  // One tool: the emoji (its text) comes from the group's picker (EMOJI_GROUPS).
  { id: 'emoji', label: 'Emojis', tools: [
    T('tlEmoji', 'Emoji', 1, { emoji: true }),
  ] },
]);

// The emoji picker's categories: system emoji text only (drawn with the system's emoji font).
export const EMOJI_GROUPS = Object.freeze([
  { id: 'smileys', label: 'Smileys', list: Object.freeze('😀 😃 😄 😁 😆 😅 🤣 😂 🙂 😉 😊 😇 😍 🤩 😘 😎 🤓 🤔 🤨 😐 😑 😶 🙄 😏 😬 😴 😱 😨 😰 😭 😤 😡 🤯 🥳 🤑 🤡 🤠 🥶 🥵 💀'.split(' ')) },
  { id: 'gestures', label: 'Gestures', list: Object.freeze('👍 👎 👌 ✌️ 🤞 🤟 🤘 👏 🙌 👐 🤝 🙏 💪 👀 👆 👇 👈 👉 ☝️ ✋ 🤚 🖐️ 👋 ✊ 👊 🫡 🫶 🤙'.split(' ')) },
  { id: 'symbols', label: 'Symbols & arrows', list: Object.freeze('⬆️ ⬇️ ⬅️ ➡️ ↗️ ↘️ ↙️ ↖️ 🔼 🔽 ⏫ ⏬ ✅ ❌ ⭕ ❗ ❓ ⚠️ ⛔ 🚫 💯 ⭐ 🌟 ✨ 🔥 💥 ❤️ 💔 🟢 🔴 🟡 🔵 ⚪ ⚫ ➕ ➖ 🔺 🔻'.split(' ')) },
  { id: 'objects', label: 'Objects', list: Object.freeze('🚀 💰 💵 💸 💎 🪙 📈 📉 📊 💹 🏦 🧾 🔔 🔕 ⏰ ⌛ 📌 📍 🎯 🏆 🥇 🎉 💡 🔑 🔒 🔓 🧲 ⚙️ 🛑 🐂 🐻 🐋 🌙 ☀️ ⚡ 💣 🧨 🪂'.split(' ')) },
]);
export const EMOJI_DEFAULT = '🚀';
export const EMOJI_FONT = '"Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji", "Segoe UI Symbol", sans-serif';
export const EMOJI_SIZES = Object.freeze([16, 20, 24, 28, 32, 40, 48, 64, 80, 96]);

/** An emoji (or any short text) a drawing can show: its first character cluster, or null. */
export function validEmoji(v) {
  if (typeof v !== 'string') return null;
  const t = v.replace(/[\r\n\t]/g, '').trim();
  if (!t) return null;
  let first = t;
  try {
    const seg = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
    first = seg.segment(t)[Symbol.iterator]().next().value.segment;
  } catch {
    first = Array.from(t)[0];
  }
  return first && first.length <= 16 ? first : null;
}

// Not in the toolbar: the ruler and the zoom box (temporary), and 1.2.0's built-in tools that saved
// drawings may still use.
export const TEMP_TOOLS = Object.freeze({ tlMeasure: T('tlMeasure', 'Measure', 2, { temp: true }), tlZoomBox: T('tlZoomBox', 'Zoom in', 2, { temp: true }) });
export const LEGACY_TOOLS = Object.freeze(['horizontalSegment', 'priceLine', 'parallelStraightLine', 'priceChannelLine', 'fibonacciLine', 'simpleAnnotation', 'simpleTag']);

export const TOOLS = Object.freeze(Object.fromEntries(TOOL_GROUPS.flatMap((g) => g.tools.map((t) => [t.name, Object.assign({ group: g.id }, t)]))));
export const SAVABLE_TOOLS = new Set([...Object.keys(TOOLS), ...LEGACY_TOOLS]);

export function shortcutText(s) {
  if (!s) return '';
  return `${s.alt ? 'Alt+' : ''}${s.shift ? 'Shift+' : ''}${s.code.replace(/^Key/, '')}`;
}

// ── Styles ───────────────────────────────────────────────────────────────────────────────────

export const DASHES = Object.freeze(['solid', 'dashed', 'dotted']);

/** The default look of a tool (the floating toolbar / settings dialog edit these fields). */
export function defaultStyle(name) {
  const t = TOOLS[name] || {};
  const s = { color: DRAW_COLOR, opacity: 1, width: 2, dash: 'solid', fill: DRAW_COLOR, fillOpacity: 0.15, textColor: '#ffffff', textSize: 12 };
  if (name === 'tlHighlighter') Object.assign(s, { color: '#ffeb3b', opacity: 0.35, width: 12 });
  if (name === 'brush') s.width = 2;
  if (/Fib|Gann/.test(name)) Object.assign(s, { color: '#787b86', width: 1 });
  if (name === 'tlLongPosition' || name === 'tlShortPosition') Object.assign(s, { color: '#787b86', width: 1 });
  if (/Range$/.test(name) || name === 'tlMeasure') Object.assign(s, { color: DRAW_COLOR, width: 1, fillOpacity: 0.2 });
  if (name === 'tlArrowUp') Object.assign(s, { color: UP, fill: UP, fillOpacity: 1 });
  if (name === 'tlArrowDown') Object.assign(s, { color: DOWN, fill: DOWN, fillOpacity: 1 });
  if (name === 'tlFlagMark') Object.assign(s, { color: DOWN, fill: DOWN, fillOpacity: 1 });
  if (t.text) Object.assign(s, { textColor: DRAW_COLOR, textSize: 14 });
  if (name === 'tlCallout' || name === 'tlComment') Object.assign(s, { textColor: '#ffffff', fillOpacity: 1 });
  if (name === 'tlSignpost') s.textColor = '#ffffff'; // on its bubble of the line colour
  if (name === 'tlEmoji') s.size = 32; // the emoji's size (px); only the emoji has one
  return s;
}

const HEX = /^#[0-9a-f]{6}$/i;

/** A style from storage merged over the tool's default (only valid fields survive). */
export function validStyle(name, v) {
  const s = defaultStyle(name);
  if (!v || typeof v !== 'object') return s;
  for (const k of ['color', 'fill', 'textColor']) if (typeof v[k] === 'string' && HEX.test(v[k])) s[k] = v[k].toLowerCase();
  for (const [k, min, max] of [['opacity', 0, 1], ['fillOpacity', 0, 1], ['width', 1, 24], ['textSize', 8, 40]]) {
    if (typeof v[k] === 'number' && Number.isFinite(v[k])) s[k] = Math.min(max, Math.max(min, v[k]));
  }
  if (DASHES.includes(v.dash)) s.dash = v.dash;
  if ('size' in s && typeof v.size === 'number' && Number.isFinite(v.size)) s.size = Math.round(Math.min(120, Math.max(10, v.size)));
  return s;
}

export function rgba(hex, a = 1) {
  const n = parseInt(String(hex).slice(1), 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${Math.round(a * 1000) / 1000})`;
}

/** Chart library overlay styles for a style (used by the built-in tools of saved 1.2.0 drawings). */
export function overlayStyles(s) {
  const line = { color: rgba(s.color, s.opacity), size: s.width, style: s.dash === 'solid' ? 'solid' : 'dashed', dashedValue: s.dash === 'dotted' ? [1, 3] : [6, 4] };
  return {
    line,
    polygon: { style: 'stroke_fill', color: rgba(s.fill, s.fillOpacity), borderColor: line.color, borderSize: s.width },
    rect: { style: 'stroke_fill', color: rgba(s.fill, s.fillOpacity), borderColor: line.color, borderSize: s.width },
    circle: { style: 'stroke_fill', color: rgba(s.fill, s.fillOpacity), borderColor: line.color, borderSize: s.width },
    text: { color: s.textColor, size: s.textSize, backgroundColor: rgba(s.color, s.opacity), borderColor: line.color },
  };
}

// ── The overlays ─────────────────────────────────────────────────────────────────────────────

/** Pixel tolerance for hitting a line of `size` px: half its width plus 2 px (at least 3 px). */
export function lineHitTolerance(size) {
  return Math.max(3, (Number(size) || 1) / 2 + 2);
}

/** True when p is within `tol` px of the polyline through coords. */
export function nearPolyline(p, coords, tol) {
  if (!coords || !coords.length) return false;
  if (coords.length === 1) return Math.hypot(p.x - coords[0].x, p.y - coords[0].y) <= tol;
  for (let i = 1; i < coords.length; i++) if (distToSegment(p, coords[i - 1], coords[i]) <= tol) return true;
  return false;
}

/**
 * Registers every tool with the chart library. env: { font, chart(), shift(), drawing() (a drawing is being
 * placed), moving(overlay) (the user drags it now), selected(overlay), price(v), tick(), time(ts), dataList() } — chart
 * access for pixel ⇄ point conversion and the bars (regression, position outcome).
 */
/** Tool name → { x, y }: whether a selected drawing of it shows its points' times / prices on the axes. */
export const AXIS_LABELS = {};

export function registerDrawTools(KC, env) {
  // Our lines: drawn by the chart library's own line figure, but hit within half their width (the library's line
  // is hit only within 2 px of its centre, whatever its width: a 12 px highlighter was hard to click).
  const LineFigure = typeof KC.getFigureClass === 'function' ? KC.getFigureClass('line') : null;
  let LINE = 'line';
  if (LineFigure && typeof KC.registerFigure === 'function') {
    KC.registerFigure({
      name: 'tlLine',
      draw: (ctx, attrs, styles) => new LineFigure({ attrs, styles }).draw(ctx),
      checkEventOn: (p, attrs, styles) => [].concat(attrs).some((a) => a && nearPolyline(p, a.coordinates, lineHitTolerance(styles && styles.size))),
    });
    LINE = 'tlLine';
  }
  const S = (o) => validStyle(o.name, o.extendData && o.extendData.style);
  const textOf = (o, dflt) => (o.extendData && typeof o.extendData.text === 'string' && o.extendData.text) || dflt;
  const ls = (s, extra) => Object.assign({ color: rgba(s.color, s.opacity), size: s.width, style: s.dash === 'solid' ? 'solid' : 'dashed', dashedValue: s.dash === 'dotted' ? [1, 3] : [6, 4] }, extra);
  const thin = (color, extra) => Object.assign({ color, size: 1, style: 'solid', dashedValue: [4, 4] }, extra);
  const fillS = (color, a) => ({ style: 'fill', color: rgba(color, a) });
  const line = (coords, styles, key) => ({ type: LINE, key, attrs: { coordinates: coords }, styles });
  const poly = (coords, styles) => ({ type: 'polygon', attrs: { coordinates: coords }, styles });
  const textFig = (x, y, text, style, align = 'left', baseline = 'middle') => {
    const lines = String(text).split('\n');
    const lh = Math.round((style.size || 12) * 1.3);
    const y0 = baseline === 'middle' ? y - ((lines.length - 1) * lh) / 2 : baseline === 'bottom' ? y - (lines.length - 1) * lh : y;
    return { type: 'text', attrs: lines.map((t, i) => ({ x, y: y0 + i * lh, text: t || ' ', align, baseline })), styles: Object.assign({ family: env.font, weight: 'normal' }, style) };
  };
  const label = (x, y, text, color, align = 'left', baseline = 'middle', fg = '#ffffff') =>
    textFig(x, y, text, { style: 'fill', color: fg, size: 11, backgroundColor: color, borderRadius: 2, paddingLeft: 5, paddingRight: 5, paddingTop: 3, paddingBottom: 3 }, align, baseline);
  const plain = (x, y, text, color, align = 'left', baseline = 'middle', size = 11) => textFig(x, y, text, { style: 'fill', color, size, backgroundColor: 'transparent' }, align, baseline);
  // A point's bar index from its time (saved points have no dataIndex; indices shift as older bars load).
  const idx = (p) => {
    const i = barIndexOf(env.dataList ? env.dataList() : null, p && p.timestamp);
    return Number.isFinite(i) ? i : p && p.dataIndex;
  };
  // Pixel ⇄ point on the overlay's own pane (a drawing may be on the volume pane).
  const paneOf = (o) => (o && o.paneId) || 'candle_pane';
  const px = (p, paneId) => env.chart().convertToPixel(p, { paneId });
  const fromPx = (c, paneId) => env.chart().convertFromPixel([c], { paneId })[0];
  const setPoint = (pt, p) => Object.assign(pt, { timestamp: p.timestamp, dataIndex: p.dataIndex, value: p.value });

  // Shift held: the point being placed / dragged snaps to 0°, 45° or 90° from the first point.
  // (The chart library calls these hooks with the overlay as `this`.)
  const constrain = function ({ points, performPointIndex }) {
    if (!env.shift() || performPointIndex < 1 || !points[0]) return;
    try {
      const paneId = paneOf(this);
      const a = px(points[0], paneId);
      const b = px(points[performPointIndex], paneId);
      if (!Number.isFinite(a.x) || !Number.isFinite(b.x)) return;
      setPoint(points[performPointIndex], fromPx(constrain45(a, b), paneId));
    } catch {
      /* off-chart */
    }
  };

  // Channels: their third point sets the second line; it is kept on that line (and within its span),
  // where its handle is drawn. kind: 'parallel' (also the fib channel), 'flat', 'disjoint'.
  const settleThird = (kind) => function ({ points, performPointIndex }) {
    if (performPointIndex !== 2 || points.length < 3 || !points.slice(0, 3).every((p) => p && Number.isFinite(p.timestamp) && Number.isFinite(p.value))) return;
    const [p0, p1, p2] = points;
    if (kind === 'disjoint') {
      Object.assign(p2, { timestamp: p0.timestamp, dataIndex: p0.dataIndex });
      return;
    }
    const lo = p0.timestamp <= p1.timestamp ? p0 : p1;
    const hi = lo === p0 ? p1 : p0;
    const end = p2.timestamp < lo.timestamp ? lo : p2.timestamp > hi.timestamp ? hi : null;
    if (!end) return;
    if (kind === 'flat') {
      Object.assign(p2, { timestamp: end.timestamp, dataIndex: end.dataIndex });
      return;
    }
    try {
      const paneId = paneOf(this);
      const [a, b, c] = [p0, p1, p2].map((p) => px(p, paneId));
      if (![a, b, c].every((q) => Number.isFinite(q.x) && Number.isFinite(q.y))) return;
      const off = c.y - (a.y + ((b.y - a.y) * (c.x - a.x)) / ((b.x - a.x) || 1));
      const e = end === p0 ? a : b;
      const v = fromPx({ x: e.x, y: e.y + off }, paneId).value;
      if (Number.isFinite(v)) Object.assign(p2, { timestamp: end.timestamp, dataIndex: end.dataIndex, value: v });
    } catch {
      /* off-chart */
    }
  };

  // Long / short position: [entry, target, stop]; the target stays on the profit side of the entry and
  // the stop on the loss side, at least a tick away (a dragged handle stops there).
  const settlePosition = (kind) => function ({ points, performPointIndex: i }) {
    if (points.length < 3 || !points.slice(0, 3).every((p) => p && Number.isFinite(p.value))) return;
    const dir = kind === 'short' ? -1 : 1;
    const [e, tg, st] = points;
    const t = Math.max(env.tick ? env.tick() : 0, Math.abs(e.value) * 1e-9) || 1e-9;
    if ((tg.value - e.value) * dir < 0 && (e.value - st.value) * dir < 0) {
      [e.value, tg.value, st.value] = orderPosition(e.value, tg.value, st.value, kind); // stored the wrong way round
    }
    if (i === 0) {
      const lo = dir > 0 ? st.value + t : tg.value + t;
      const hi = dir > 0 ? tg.value - t : st.value - t;
      if (lo <= hi) e.value = Math.min(hi, Math.max(lo, e.value));
    } else if (i === 1 && (tg.value - e.value) * dir < t) {
      tg.value = e.value + dir * t;
    } else if (i === 2 && (e.value - st.value) * dir < t) {
      st.value = e.value - dir * t;
    }
  };

  const reg = (name, def) => {
    const t = TOOLS[name] || TEMP_TOOLS[name] || { clicks: 2 };
    const steps = t.clicks === 0 ? 2 : t.clicks === -1 ? 33 : t.clicks + 1;
    // While a drawing is in progress its figures (fills, labels) end at the moving point; they must
    // not catch the click that places the next point.
    const draw = def.createPointFigures;
    def.createPointFigures = (params) => {
      const figs = draw(params);
      // ...nor may any other drawing's figures while one is being placed (the chart library only advances a
      // drawing when no figure handled the click).
      if (params.overlay.currentStep !== -1 || (env.drawing && env.drawing())) for (const f of figs) f.ignoreEvent = true;
      return figs;
    };
    // The price / time labels of a selected drawing on the axes are drawn by the chart page with its
    // other axis labels (so they never overlap them): the chart library's own default axis figures are off,
    // and AXIS_LABELS says which axes the tool labels.
    AXIS_LABELS[name] = Object.freeze({ x: def.needDefaultXAxisFigure !== false, y: def.needDefaultYAxisFigure !== false });
    KC.registerOverlay(Object.assign({
      name,
      totalStep: steps,
      needDefaultPointFigure: true,
      performEventMoveForDrawing: t.line ? constrain : null,
      performEventPressedMove: t.line ? constrain : null,
    }, def, { needDefaultXAxisFigure: false, needDefaultYAxisFigure: false }));
  };

  // ── Lines ──
  const lineTool = (kind) => ({ overlay, coordinates: c, bounding }) => {
    if (c.length < 2) return [];
    const s = S(overlay);
    const pts = kind === 'segment' ? [c[0], c[1]] : extendLine(c[0], c[1], bounding, kind);
    return [line(pts, ls(s))];
  };
  reg('segment', { createPointFigures: lineTool('segment') });
  reg('rayLine', { createPointFigures: lineTool('ray') });
  reg('straightLine', { createPointFigures: lineTool('extended') });
  reg('tlInfoLine', {
    createPointFigures: ({ overlay, coordinates: c }) => {
      if (c.length < 2) return [];
      const s = S(overlay);
      const p = overlay.points;
      const out = [line([c[0], c[1]], ls(s))];
      if (p.length >= 2 && Number.isFinite(p[1].value)) {
        const m = measure(p[0], p[1], idx);
        const txt = `${m.dPrice >= 0 ? '+' : ''}${env.price(m.dPrice)} (${m.pct >= 0 ? '+' : ''}${m.pct.toFixed(2)}%)\n${m.bars} bars, ${durationText(m.ms)}\n${angleDeg(c[0], c[1]).toFixed(1)}°`;
        out.push(label((c[0].x + c[1].x) / 2, Math.max(c[0].y, c[1].y) + 10, txt, 'rgba(41, 98, 255, 0.85)', 'center', 'top'));
      }
      return out;
    },
  });
  reg('tlTrendAngle', {
    createPointFigures: ({ overlay, coordinates: c }) => {
      if (c.length < 2) return [];
      const s = S(overlay);
      const ang = angleDeg(c[0], c[1]);
      const r = Math.min(50, Math.hypot(c[1].x - c[0].x, c[1].y - c[0].y));
      const arc = [];
      for (let i = 0; i <= 24; i++) {
        const t = (-ang * Math.PI) / 180 * (i / 24);
        arc.push({ x: c[0].x + r * Math.cos(t), y: c[0].y + r * Math.sin(t) });
      }
      return [
        line([c[0], c[1]], ls(s)),
        line([c[0], { x: c[0].x + r + 20, y: c[0].y }], thin(rgba(s.color, 0.6), { style: 'dashed' })),
        line(arc, thin(rgba(s.color, 0.8))),
        plain(c[0].x + r + 24, c[0].y - (ang >= 0 ? 8 : -8), `${ang.toFixed(1)}°`, rgba(s.color, 1)),
      ];
    },
  });
  reg('horizontalStraightLine', { createPointFigures: ({ overlay, coordinates: c, bounding }) => (c.length ? [line([{ x: 0, y: c[0].y }, { x: bounding.width, y: c[0].y }], ls(S(overlay)))] : []) });
  reg('horizontalRayLine', { createPointFigures: ({ overlay, coordinates: c, bounding }) => (c.length ? [line([c[0], { x: bounding.width, y: c[0].y }], ls(S(overlay)))] : []) });
  reg('verticalStraightLine', { createPointFigures: ({ overlay, coordinates: c, bounding }) => (c.length ? [line([{ x: c[0].x, y: 0 }, { x: c[0].x, y: bounding.height }], ls(S(overlay)))] : []) });
  reg('tlCrossLine', {
    createPointFigures: ({ overlay, coordinates: c, bounding }) => {
      if (!c.length) return [];
      const st = ls(S(overlay));
      return [line([{ x: 0, y: c[0].y }, { x: bounding.width, y: c[0].y }], st), line([{ x: c[0].x, y: 0 }, { x: c[0].x, y: bounding.height }], st)];
    },
  });

  // ── Channels ──
  reg('tlParallelChannel', {
    createPointFigures: ({ overlay, coordinates: c }) => {
      if (c.length < 2) return [];
      const s = S(overlay);
      if (c.length < 3) return [line([c[0], c[1]], ls(s))];
      const off = c[2].y - (c[0].y + ((c[1].y - c[0].y) * (c[2].x - c[0].x)) / ((c[1].x - c[0].x) || 1));
      const a2 = { x: c[0].x, y: c[0].y + off };
      const b2 = { x: c[1].x, y: c[1].y + off };
      return [
        poly([c[0], c[1], b2, a2], fillS(s.fill, s.fillOpacity)),
        line([c[0], c[1]], ls(s)),
        line([a2, b2], ls(s)),
        line([{ x: c[0].x, y: c[0].y + off / 2 }, { x: c[1].x, y: c[1].y + off / 2 }], ls(s, { style: 'dashed', size: 1 })),
      ];
    },
    performEventPressedMove: settleThird('parallel'),
  });
  // Fitted on the bars between the two points that exist; from point to point the line runs on with its
  // per-bar slope (a point beyond the loaded bars does not stretch it).
  reg('tlRegression', {
    createPointFigures: ({ overlay, coordinates: c, yAxis }) => {
      if (c.length < 2 || !yAxis) return [];
      const s = S(overlay);
      const p = overlay.points;
      const list = env.dataList();
      const a = idx(p[0]);
      const b = idx(p[1]);
      const r = regressionFit(list.map((k) => k.close), a, b);
      if (!r) return [line([c[0], c[1]], ls(s))];
      const at = (k, dev) => yAxis.convertToPixel(r.at(k) + dev);
      const band = (dev) => [{ x: c[0].x, y: at(a, dev) }, { x: c[1].x, y: at(b, dev) }];
      const up = band(2 * r.std);
      const dn = band(-2 * r.std);
      return [
        poly([up[0], up[1], dn[1], dn[0]], fillS(s.fill, s.fillOpacity)),
        line(band(0), ls(s)),
        line(up, ls(s, { size: 1 })),
        line(dn, ls(s, { size: 1 })),
      ];
    },
  });
  reg('tlFlatTopBottom', {
    createPointFigures: ({ overlay, coordinates: c }) => {
      if (c.length < 2) return [];
      const s = S(overlay);
      if (c.length < 3) return [line([c[0], c[1]], ls(s))];
      const a = { x: c[0].x, y: c[2].y };
      const b = { x: c[1].x, y: c[2].y };
      return [poly([c[0], c[1], b, a], fillS(s.fill, s.fillOpacity)), line([c[0], c[1]], ls(s)), line([a, b], ls(s))];
    },
    performEventPressedMove: settleThird('flat'),
  });
  reg('tlDisjointChannel', {
    createPointFigures: ({ overlay, coordinates: c }) => {
      if (c.length < 2) return [];
      const s = S(overlay);
      if (c.length < 3) return [line([c[0], c[1]], ls(s))];
      const a = { x: c[0].x, y: c[2].y };
      const b = { x: c[1].x, y: c[2].y - (c[1].y - c[0].y) };
      return [poly([c[0], c[1], b, a], fillS(s.fill, s.fillOpacity)), line([c[0], c[1]], ls(s)), line([a, b], ls(s))];
    },
    performEventPressedMove: settleThird('disjoint'),
  });
  reg('tlPitchfork', {
    createPointFigures: ({ overlay, coordinates: c }) => {
      if (c.length < 2) return [];
      const s = S(overlay);
      if (c.length < 3) return [line([c[0], c[1]], ls(s))];
      const f = pitchfork(c[0], c[1], c[2]);
      return [
        poly([f.upper[0], f.upper[1], f.lower[1], f.lower[0]], fillS(s.fill, s.fillOpacity)),
        line(f.median, ls(s)),
        line(f.upper, ls(s)),
        line(f.lower, ls(s)),
        line([c[1], c[2]], ls(s, { size: 1 })),
      ];
    },
  });

  // ── Fibonacci & Gann ──
  const levelsFig = (s, x0, x1, ys, values, lvls, out, priceText = true) => {
    for (let i = 0; i < lvls.length; i++) {
      const col = fibColor(lvls[i]);
      if (i > 0) out.push(poly([{ x: x0, y: ys[i - 1] }, { x: x1, y: ys[i - 1] }, { x: x1, y: ys[i] }, { x: x0, y: ys[i] }], fillS(col, 0.12)));
    }
    lvls.forEach((lv, i) => {
      const col = fibColor(lv);
      out.push(line([{ x: x0, y: ys[i] }, { x: x1, y: ys[i] }], thin(col, { size: s.width })));
      // Backed by the chart background so the level stays readable over candles.
      const bgHex = env.bg ? env.bg() : '';
      const bg = /^#[0-9a-f]{6}$/i.test(bgHex) ? rgba(bgHex, 0.75) : 'transparent';
      out.push(textFig(x0 - 4, ys[i], priceText ? `${lv} (${env.price(values[i])})` : String(lv),
        { style: 'fill', color: col, size: 11, backgroundColor: bg, paddingLeft: 2, paddingRight: 2, paddingTop: 1, paddingBottom: 1, borderRadius: 2 }, 'right', 'middle'));
    });
  };
  reg('tlFibRetracement', {
    createPointFigures: ({ overlay, coordinates: c, yAxis }) => {
      if (c.length < 2 || !yAxis) return [];
      const s = S(overlay);
      const p = overlay.points;
      const x0 = Math.min(c[0].x, c[1].x);
      const x1 = Math.max(c[0].x, c[1].x);
      const values = FIB_RETRACEMENT_LEVELS.map((lv) => fibRetracementValue(p[0].value, p[1].value, lv));
      const out = [line([c[0], c[1]], thin(rgba(s.color, 0.6), { style: 'dashed' }))];
      levelsFig(s, x0, x1, values.map((v) => yAxis.convertToPixel(v)), values, FIB_RETRACEMENT_LEVELS, out);
      return out;
    },
  });
  reg('tlFibExtension', {
    createPointFigures: ({ overlay, coordinates: c, yAxis }) => {
      if (c.length < 2 || !yAxis) return [];
      const s = S(overlay);
      const out = [line(c.slice(0, 3), thin(rgba(s.color, 0.7), { style: 'dashed' }))];
      if (c.length < 3) return out;
      const p = overlay.points;
      const x0 = Math.min(c[2].x, c[1].x);
      const x1 = Math.max(c[2].x, c[1].x) + 60;
      const values = FIB_EXTENSION_LEVELS.map((lv) => fibExtensionValue(p[0].value, p[1].value, p[2].value, lv));
      levelsFig(s, x0, x1, values.map((v) => yAxis.convertToPixel(v)), values, FIB_EXTENSION_LEVELS, out);
      return out;
    },
  });
  reg('tlFibChannel', {
    createPointFigures: ({ overlay, coordinates: c }) => {
      if (c.length < 2) return [];
      const s = S(overlay);
      if (c.length < 3) return [line([c[0], c[1]], ls(s))];
      const off = c[2].y - (c[0].y + ((c[1].y - c[0].y) * (c[2].x - c[0].x)) / ((c[1].x - c[0].x) || 1));
      const out = [];
      FIB_RETRACEMENT_LEVELS.forEach((lv, i) => {
        const a = { x: c[0].x, y: c[0].y + off * lv };
        const b = { x: c[1].x, y: c[1].y + off * lv };
        if (i > 0) {
          const pv = FIB_RETRACEMENT_LEVELS[i - 1];
          out.push(poly([{ x: c[0].x, y: c[0].y + off * pv }, { x: c[1].x, y: c[1].y + off * pv }, b, a], fillS(fibColor(lv), 0.1)));
        }
        out.push(line([a, b], thin(fibColor(lv), { size: s.width })));
        out.push(plain(Math.min(a.x, b.x) - 4, a.x < b.x ? a.y : b.y, String(lv), fibColor(lv), 'right'));
      });
      return out;
    },
    performEventPressedMove: settleThird('parallel'),
  });
  reg('tlFibTimeZone', {
    createPointFigures: ({ overlay, coordinates: c, bounding }) => {
      if (c.length < 2) return [];
      const s = S(overlay);
      const dx = c[1].x - c[0].x;
      const out = [];
      for (const z of FIB_TIME_ZONES) {
        const x = c[0].x + dx * z;
        if (x < -1 || x > bounding.width + 1) continue;
        out.push(line([{ x, y: 0 }, { x, y: bounding.height }], thin(rgba(z <= 1 ? s.color : fibColor(0.618), 0.9), { size: s.width })));
        out.push(plain(x + 3, bounding.height - 10, String(z), rgba(s.color, 1)));
      }
      return out;
    },
  });
  reg('tlFibSpeedFan', {
    createPointFigures: ({ overlay, coordinates: c, bounding }) => {
      if (c.length < 2) return [];
      const s = S(overlay);
      const dx = c[1].x - c[0].x;
      const dy = c[1].y - c[0].y;
      const out = [poly([c[0], { x: c[1].x, y: c[0].y }, c[1], { x: c[0].x, y: c[1].y }], { style: 'stroke', borderColor: rgba(s.color, 0.4), borderSize: 1, color: 'transparent' })];
      for (const lv of FIB_FAN_LEVELS) {
        const col = fibColor(lv);
        out.push(line(extendLine(c[0], { x: c[1].x, y: c[0].y + dy * lv }, bounding, 'ray'), thin(col, { size: s.width })));
        out.push(line(extendLine(c[0], { x: c[0].x + dx * lv, y: c[1].y }, bounding, 'ray'), thin(col, { size: s.width })));
        out.push(plain(c[1].x + 4, c[0].y + dy * lv, String(lv), col));
      }
      out.push(line(extendLine(c[0], c[1], bounding, 'ray'), ls(s)));
      return out;
    },
  });
  reg('tlFibCircles', {
    createPointFigures: ({ overlay, coordinates: c }) => {
      if (c.length < 2) return [];
      const s = S(overlay);
      const r = Math.hypot(c[1].x - c[0].x, c[1].y - c[0].y);
      const out = [line([c[0], c[1]], thin(rgba(s.color, 0.6), { style: 'dashed' }))];
      for (const lv of FIB_CIRCLE_LEVELS) {
        out.push({ type: 'circle', attrs: { x: c[0].x, y: c[0].y, r: r * lv }, styles: { style: 'stroke', borderColor: fibColor(lv), borderSize: s.width, color: 'transparent' } });
        out.push(plain(c[0].x + r * lv + 3, c[0].y, String(lv), fibColor(lv)));
      }
      return out;
    },
  });
  reg('tlGannBox', {
    createPointFigures: ({ overlay, coordinates: c }) => {
      if (c.length < 2) return [];
      const s = S(overlay);
      const [a, b] = c;
      const out = [poly([a, { x: b.x, y: a.y }, b, { x: a.x, y: b.y }], { style: 'stroke_fill', color: rgba(s.fill, s.fillOpacity * 0.5), borderColor: rgba(s.color, 1), borderSize: s.width })];
      for (const lv of GANN_BOX_LEVELS) {
        const x = a.x + (b.x - a.x) * lv;
        const y = a.y + (b.y - a.y) * lv;
        out.push(line([{ x, y: a.y }, { x, y: b.y }], thin(fibColor(lv))));
        out.push(line([{ x: a.x, y }, { x: b.x, y }], thin(fibColor(lv))));
        out.push(plain(x, Math.max(a.y, b.y) + 9, String(lv), fibColor(lv), 'center'));
      }
      out.push(line([a, b], thin(rgba(s.color, 0.8))), line([{ x: a.x, y: b.y }, { x: b.x, y: a.y }], thin(rgba(s.color, 0.8))));
      return out;
    },
  });
  reg('tlGannFan', {
    createPointFigures: ({ overlay, coordinates: c, bounding }) => {
      if (c.length < 2) return [];
      const s = S(overlay);
      const out = [];
      gannFan(c[0], c[1]).forEach(({ ratio, to }, i) => {
        const col = ratio === '1x1' ? rgba(s.color, 1) : fibColor([0.236, 0.382, 0.5, 0.618, 1, 0.618, 0.5, 0.382, 0.236][i]);
        out.push(line(extendLine(c[0], to, bounding, 'ray'), thin(col, { size: ratio === '1x1' ? s.width + 1 : s.width })));
        out.push(plain(to.x + 4, to.y, ratio, col));
      });
      return out;
    },
  });

  // ── Patterns ──
  const pattern = (labels, opts = {}) => ({ overlay, coordinates: c }) => {
    if (!c.length) return [];
    const s = S(overlay);
    const out = [];
    if (opts.fill) for (const [i, j, k] of opts.fill) if (c[k]) out.push(poly([c[i], c[j], c[k]], fillS(s.fill, s.fillOpacity)));
    if (opts.neck && c[opts.neck[1]]) out.push(line(opts.neck.map((i) => c[i]), ls(s, { style: 'dashed', size: 1 })));
    if (c.length > 1) out.push(line(c, ls(s)));
    c.forEach((p, i) => {
      if (!labels[i]) return;
      const above = i === 0 ? p.y <= (c[1] || p).y : p.y <= c[i - 1].y;
      out.push(label(p.x, p.y + (above ? -8 : 8), labels[i], rgba(s.color, 0.9), 'center', above ? 'bottom' : 'top'));
    });
    if (opts.ratios) {
      const pv = overlay.points;
      for (const [a, b, c2, at] of opts.ratios) {
        if (!c[at] || !pv[c2]) continue;
        const r = Math.abs((pv[c2].value - pv[b].value) / ((pv[b].value - pv[a].value) || 1));
        out.push(plain((c[a].x + c[c2].x) / 2, (c[a].y + c[c2].y) / 2, r.toFixed(3), rgba(s.color, 1), 'center'));
      }
    }
    return out;
  };
  // Ratios AB/XA, BC/AB, CD/BC and AD/XA (the X–D leg).
  reg('tlXABCD', { createPointFigures: pattern(['X', 'A', 'B', 'C', 'D'], { fill: [[0, 1, 2], [2, 3, 4]], ratios: [[0, 1, 2, 2], [1, 2, 3, 3], [2, 3, 4, 4], [0, 1, 4, 4]] }) });
  reg('tlABCD', { createPointFigures: pattern(['A', 'B', 'C', 'D'], { ratios: [[0, 1, 2, 2], [1, 2, 3, 3]] }) });
  reg('tlTrianglePattern', { createPointFigures: pattern(['A', 'B', 'C', 'D'], { fill: [[0, 1, 2], [1, 2, 3]] }) });
  reg('tlHeadShoulders', { createPointFigures: pattern(['', 'Left shoulder', '', 'Head', '', 'Right shoulder', ''], { fill: [[0, 1, 2], [2, 3, 4], [4, 5, 6]], neck: [2, 4] }) });
  reg('tlThreeDrives', { createPointFigures: pattern(['', 'Drive 1', '', 'Drive 2', '', 'Drive 3', '']) });
  reg('tlElliottImpulse', { createPointFigures: pattern(['(0)', '(1)', '(2)', '(3)', '(4)', '(5)']) });
  reg('tlElliottCorrection', { createPointFigures: pattern(['(0)', '(A)', '(B)', '(C)']) });
  reg('tlCyclicLines', {
    createPointFigures: ({ overlay, coordinates: c, bounding }) => {
      if (c.length < 2) return [];
      const s = S(overlay);
      const dx = c[1].x - c[0].x;
      if (Math.abs(dx) < 2) return [line([{ x: c[0].x, y: 0 }, { x: c[0].x, y: bounding.height }], ls(s))];
      // Every repeat inside the pane, also once the first ones have scrolled off.
      return cycleIndices(c[0].x, dx, -1, bounding.width + 1).map((k) => {
        const x = c[0].x + k * dx;
        return line([{ x, y: 0 }, { x, y: bounding.height }], ls(s, { size: k < 2 ? s.width : 1 }));
      });
    },
  });
  reg('tlTimeCycles', {
    createPointFigures: ({ overlay, coordinates: c, bounding }) => {
      if (c.length < 2) return [];
      const s = S(overlay);
      const d = c[1].x - c[0].x;
      if (Math.abs(d) < 4) return [];
      const out = [];
      const r = Math.abs(d) / 2;
      for (const k of cycleIndices(c[0].x, d, -Math.abs(d), bounding.width + Math.abs(d))) {
        const cx = c[0].x + k * d + d / 2;
        const pts = [];
        for (let i = 0; i <= 24; i++) {
          const t = Math.PI + (Math.PI * i) / 24;
          pts.push({ x: cx + r * Math.cos(t), y: c[0].y + r * Math.sin(t) });
        }
        out.push(poly([...pts], fillS(s.fill, s.fillOpacity * 0.6)));
        out.push(line(pts, ls(s, { size: 1 })));
      }
      return out;
    },
  });

  // ── Forecasting & measure ──
  // The result on the bars since the entry's bar: not opened yet, open (P&L at the last close), or
  // closed at the target / stop (the first one price reached).
  const resultText = (kind, entry, target, stop, from) => {
    const o = positionOutcome(env.dataList(), from, entry, target, stop, kind);
    if (o.state === 'future' || o.state === 'waiting') return { text: 'Not opened', pnl: 0 };
    const pnl = positionPnlPct(entry, o.price, kind);
    const pct = `${pnl >= 0 ? '+' : ''}${pnl.toFixed(2)}%`;
    return { text: o.state === 'open' ? `Open P&L ${pct}` : `Closed P&L ${pct} (${o.state})`, pnl };
  };
  const position = (kind) => ({ overlay, coordinates: c, yAxis }) => {
    if (c.length < 2 || !yAxis) return [];
    const p = overlay.points;
    const entry = p[0].value;
    const target = p[1].value;
    const stop = p[2] && Number.isFinite(p[2].value) ? p[2].value : entry - (target - entry);
    const x0 = Math.min(c[0].x, c[1].x);
    const x1 = Math.max(c[0].x, c[1].x, x0 + 40);
    const ye = c[0].y;
    const yt = yAxis.convertToPixel(target);
    const ys = yAxis.convertToPixel(stop);
    const st = positionStats(entry, target, stop, kind, env.tick());
    const res = resultText(kind, entry, target, stop, idx(p[0]));
    const pnl = res.pnl;
    const rr = st.reward > 0 && st.risk > 0 ? st.rr.toFixed(2) : '—';
    const good = 'rgba(32, 178, 108, 0.22)';
    const bad = 'rgba(239, 69, 74, 0.22)';
    const cx = (x0 + x1) / 2;
    return [
      poly([{ x: x0, y: ye }, { x: x1, y: ye }, { x: x1, y: yt }, { x: x0, y: yt }], { style: 'fill', color: good }),
      poly([{ x: x0, y: ye }, { x: x1, y: ye }, { x: x1, y: ys }, { x: x0, y: ys }], { style: 'fill', color: bad }),
      line([{ x: x0, y: ye }, { x: x1, y: ye }], thin('#9598a1', { size: 1 })),
      label(cx, yt + (yt < ye ? -4 : 4), `Target: ${env.price(target)} (${st.targetPct >= 0 ? '+' : ''}${st.targetPct.toFixed(2)}%) ${st.targetTicks} ticks`, UP, 'center', yt < ye ? 'bottom' : 'top'),
      label(cx, ys + (ys > ye ? 4 : -4), `Stop: ${env.price(stop)} (${st.stopPct >= 0 ? '+' : ''}${st.stopPct.toFixed(2)}%) ${st.stopTicks} ticks`, DOWN, 'center', ys > ye ? 'top' : 'bottom'),
      label(cx, ye, `${kind === 'long' ? 'Long' : 'Short'} · ${res.text} · R:R ${rr}`, pnl >= 0 ? UP : DOWN, 'center'),
    ];
  };
  reg('tlLongPosition', { createPointFigures: position('long'), performEventPressedMove: settlePosition('long') });
  reg('tlShortPosition', { createPointFigures: position('short'), performEventPressedMove: settlePosition('short') });
  const range = (what) => ({ overlay, coordinates: c, bounding }) => {
    if (c.length < 2) return [];
    const s = S(overlay);
    const p = overlay.points;
    const [a, b] = c;
    const m = measure(p[0], p[1], idx);
    const up = m.dPrice >= 0;
    const col = what === 'measure' ? (up ? UP : DOWN) : s.color;
    const out = [];
    if (what === 'date') {
      out.push(poly([{ x: a.x, y: Math.min(a.y, b.y) - 20 }, { x: b.x, y: Math.min(a.y, b.y) - 20 }, { x: b.x, y: Math.max(a.y, b.y) + 20 }, { x: a.x, y: Math.max(a.y, b.y) + 20 }], fillS(s.fill, s.fillOpacity)));
      out.push(line([{ x: a.x, y: (a.y + b.y) / 2 }, { x: b.x, y: (a.y + b.y) / 2 }], ls(s)));
      out.push({ type: 'polygon', attrs: { coordinates: arrowHead({ x: a.x, y: (a.y + b.y) / 2 }, { x: b.x, y: (a.y + b.y) / 2 }, 8) }, styles: { style: 'fill', color: rgba(s.color, 1) } });
    } else if (what === 'price') {
      out.push(poly([{ x: Math.min(a.x, b.x) - 20, y: a.y }, { x: Math.max(a.x, b.x) + 20, y: a.y }, { x: Math.max(a.x, b.x) + 20, y: b.y }, { x: Math.min(a.x, b.x) - 20, y: b.y }], fillS(s.fill, s.fillOpacity)));
      out.push(line([{ x: (a.x + b.x) / 2, y: a.y }, { x: (a.x + b.x) / 2, y: b.y }], ls(s)));
      out.push({ type: 'polygon', attrs: { coordinates: arrowHead({ x: (a.x + b.x) / 2, y: a.y }, { x: (a.x + b.x) / 2, y: b.y }, 8) }, styles: { style: 'fill', color: rgba(s.color, 1) } });
    } else {
      out.push(poly([a, { x: b.x, y: a.y }, b, { x: a.x, y: b.y }], fillS(what === 'measure' ? col : s.fill, what === 'measure' ? 0.2 : s.fillOpacity)));
      out.push(line([{ x: (a.x + b.x) / 2, y: a.y }, { x: (a.x + b.x) / 2, y: b.y }], thin(rgba(col, 1))));
      out.push(line([{ x: a.x, y: (a.y + b.y) / 2 }, { x: b.x, y: (a.y + b.y) / 2 }], thin(rgba(col, 1))));
      out.push({ type: 'polygon', attrs: { coordinates: arrowHead({ x: (a.x + b.x) / 2, y: a.y }, { x: (a.x + b.x) / 2, y: b.y }, 7) }, styles: { style: 'fill', color: rgba(col, 1) } });
    }
    const parts = [];
    if (what !== 'date') parts.push(`${up ? '+' : ''}${env.price(m.dPrice)} (${up ? '+' : ''}${m.pct.toFixed(2)}%)`);
    if (what !== 'price') parts.push(`${m.bars} bars, ${durationText(m.ms)}`);
    // Below the box, or above it when it would run off the pane's bottom.
    const gap = what === 'date' ? 26 : 8;
    const below = Math.max(a.y, b.y) + gap;
    const fits = !bounding || below + parts.length * 14 + 8 <= bounding.height;
    const by = fits ? below : Math.min(a.y, b.y) - gap;
    out.push(label((a.x + b.x) / 2, by, parts.join('\n'), what === 'measure' ? col : rgba(s.color, 0.9), 'center', fits ? 'top' : 'bottom'));
    return out;
  };
  reg('tlDateRange', { createPointFigures: range('date') });
  reg('tlPriceRange', { createPointFigures: range('price') });
  reg('tlDatePriceRange', { createPointFigures: range('both') });
  reg('tlMeasure', { createPointFigures: range('measure'), needDefaultPointFigure: false });
  reg('tlZoomBox', {
    needDefaultPointFigure: false,
    createPointFigures: ({ coordinates: c }) => (c.length < 2 ? [] : [poly([c[0], { x: c[1].x, y: c[0].y }, c[1], { x: c[0].x, y: c[1].y }], { style: 'stroke_fill', color: 'rgba(41, 98, 255, 0.12)', borderColor: DRAW_COLOR, borderSize: 1, borderStyle: 'dashed', borderDashedValue: [4, 4] })]),
  });

  // ── Shapes ──
  const freehand = (o) => ({
    drawingMode: 'continuous',
    needDefaultPointFigure: false,
    needDefaultXAxisFigure: false,
    needDefaultYAxisFigure: false,
    createPointFigures: ({ overlay, coordinates: c }) => (c.length < 2 ? [] : [line(c, Object.assign(ls(S(overlay)), { smooth: false }, o))]),
  });
  reg('brush', freehand({}));
  reg('tlHighlighter', freehand({}));
  const box2 = ({ overlay, coordinates: c }) => {
    if (c.length < 2) return [];
    const s = S(overlay);
    return [poly([c[0], { x: c[1].x, y: c[0].y }, c[1], { x: c[0].x, y: c[1].y }], { style: 'stroke_fill', color: rgba(s.fill, s.fillOpacity), borderColor: rgba(s.color, s.opacity), borderSize: s.width, borderStyle: s.dash === 'solid' ? 'solid' : 'dashed', borderDashedValue: s.dash === 'dotted' ? [1, 3] : [6, 4] })];
  };
  const shapeStyle = (s) => ({ style: 'stroke_fill', color: rgba(s.fill, s.fillOpacity), borderColor: rgba(s.color, s.opacity), borderSize: s.width, borderStyle: s.dash === 'solid' ? 'solid' : 'dashed', borderDashedValue: s.dash === 'dotted' ? [1, 3] : [6, 4] });
  reg('tlRectangle', { createPointFigures: box2 });
  reg('tlRotatedRectangle', {
    createPointFigures: ({ overlay, coordinates: c }) => {
      if (c.length < 2) return [];
      const s = S(overlay);
      if (c.length < 3) return [line([c[0], c[1]], ls(s))];
      return [poly(rotatedRect(c[0], c[1], c[2]), shapeStyle(s))];
    },
  });
  reg('tlCircle', {
    createPointFigures: ({ overlay, coordinates: c }) => (c.length < 2 ? [] : [{ type: 'circle', attrs: { x: c[0].x, y: c[0].y, r: Math.hypot(c[1].x - c[0].x, c[1].y - c[0].y) }, styles: shapeStyle(S(overlay)) }]),
  });
  reg('tlEllipse', { createPointFigures: ({ overlay, coordinates: c }) => (c.length < 2 ? [] : [poly(ellipsePoints(c[0], c[1]), shapeStyle(S(overlay)))]) });
  reg('tlTriangle', {
    createPointFigures: ({ overlay, coordinates: c }) => {
      if (c.length < 2) return [];
      const s = S(overlay);
      return c.length < 3 ? [line(c, ls(s))] : [poly(c.slice(0, 3), shapeStyle(s))];
    },
  });
  reg('tlPath', {
    createPointFigures: ({ overlay, coordinates: c }) => {
      if (c.length < 2) return [];
      const s = S(overlay);
      return [line(c, ls(s)), { type: 'polygon', attrs: { coordinates: arrowHead(c[c.length - 2], c[c.length - 1], 8 + s.width * 2) }, styles: { style: 'fill', color: rgba(s.color, s.opacity) } }];
    },
  });
  reg('tlPolyline', {
    createPointFigures: ({ overlay, coordinates: c }) => {
      if (c.length < 2) return [];
      const s = S(overlay);
      const closed = overlay.currentStep === -1 && c.length > 2 && Math.hypot(c[0].x - c[c.length - 1].x, c[0].y - c[c.length - 1].y) < 6;
      return closed ? [poly(c, shapeStyle(s))] : [line(c, ls(s))];
    },
  });
  reg('tlArc', {
    createPointFigures: ({ overlay, coordinates: c }) => {
      if (c.length < 2) return [];
      const s = S(overlay);
      return [line(c.length < 3 ? c : arcPoints(c[0], c[2], c[1]), ls(s))];
    },
  });
  reg('tlCurve', {
    createPointFigures: ({ overlay, coordinates: c }) => {
      if (c.length < 2) return [];
      const s = S(overlay);
      return [line(c.length < 3 ? c : bezierPoints(c[0], c[2], c[1]), ls(s))];
    },
  });
  reg('tlArrow', {
    createPointFigures: ({ overlay, coordinates: c }) => {
      if (c.length < 2) return [];
      const s = S(overlay);
      return [line([c[0], c[1]], ls(s)), { type: 'polygon', attrs: { coordinates: arrowHead(c[0], c[1], 10 + s.width * 2) }, styles: { style: 'fill', color: rgba(s.color, s.opacity) } }];
    },
  });
  reg('tlArrowMarker', {
    createPointFigures: ({ overlay, coordinates: c }) => {
      if (c.length < 2) return [];
      const s = S(overlay);
      const [a, b] = c;
      const len = Math.hypot(b.x - a.x, b.y - a.y) || 1;
      const ux = (b.x - a.x) / len;
      const uy = (b.y - a.y) / len;
      const w = Math.max(6, Math.min(18, len / 6));
      const head = Math.min(len * 0.4, w * 2.4);
      const m = { x: b.x - ux * head, y: b.y - uy * head };
      const n = (k) => ({ x: -uy * k, y: ux * k });
      const pts = [
        { x: a.x + n(w / 2).x, y: a.y + n(w / 2).y },
        { x: m.x + n(w / 2).x, y: m.y + n(w / 2).y },
        { x: m.x + n(w * 1.2).x, y: m.y + n(w * 1.2).y },
        b,
        { x: m.x - n(w * 1.2).x, y: m.y - n(w * 1.2).y },
        { x: m.x - n(w / 2).x, y: m.y - n(w / 2).y },
        { x: a.x - n(w / 2).x, y: a.y - n(w / 2).y },
      ];
      return [poly(pts, { style: 'stroke_fill', color: rgba(s.fill, Math.max(s.fillOpacity, 0.6)), borderColor: rgba(s.color, s.opacity), borderSize: 1 })];
    },
  });
  const arrowMark = (dir) => ({
    needDefaultPointFigure: false,
    createPointFigures: ({ overlay, coordinates: c }) => {
      if (!c.length) return [];
      const s = S(overlay);
      const { x, y } = c[0];
      const k = dir; // 1 = up (below the point, pointing up), -1 = down
      const pts = [{ x, y }, { x: x + 9, y: y + 10 * k }, { x: x + 4, y: y + 10 * k }, { x: x + 4, y: y + 22 * k }, { x: x - 4, y: y + 22 * k }, { x: x - 4, y: y + 10 * k }, { x: x - 9, y: y + 10 * k }];
      const out = [poly(pts, { style: 'fill', color: rgba(s.fill, 1) })];
      const t = textOf(overlay, '');
      if (t) out.push(plain(x, y + 28 * k, t, rgba(s.color, 1), 'center', k > 0 ? 'top' : 'bottom'));
      return out;
    },
  });
  reg('tlArrowUp', arrowMark(1));
  reg('tlArrowDown', arrowMark(-1));

  // ── Annotation ──
  const textStyle = (s, bg = 'transparent') => ({ style: 'fill', color: s.textColor, size: s.textSize, backgroundColor: bg, paddingLeft: 4, paddingRight: 4, paddingTop: 2, paddingBottom: 2, borderRadius: 3 });
  reg('tlText', {
    needDefaultPointFigure: false,
    createPointFigures: ({ overlay, coordinates: c }) => (c.length ? [textFig(c[0].x, c[0].y, textOf(overlay, 'Text'), textStyle(S(overlay)), 'left', 'top')] : []),
  });
  reg('tlAnchoredText', {
    needDefaultPointFigure: false,
    needDefaultXAxisFigure: false,
    needDefaultYAxisFigure: false,
    createPointFigures: ({ overlay, coordinates: c, bounding }) => {
      if (!c.length) return [];
      // At its place in the pane (fractions), except while it is being placed or dragged.
      const a = overlay.extendData && overlay.extendData.anchor;
      const fixed = a && overlay.currentStep === -1 && !(env.moving && env.moving(overlay));
      const x = fixed && Number.isFinite(a.fx) ? a.fx * bounding.width : c[0].x;
      const y = fixed && Number.isFinite(a.fy) ? a.fy * bounding.height : c[0].y;
      return [textFig(x, y, textOf(overlay, 'Text'), textStyle(S(overlay)), 'left', 'top')];
    },
  });
  reg('tlNote', {
    createPointFigures: ({ overlay, coordinates: c }) => {
      if (!c.length) return [];
      const s = S(overlay);
      const { x, y } = c[0];
      return [
        { type: 'circle', attrs: { x, y: y - 14, r: 7 }, styles: { style: 'fill', color: rgba(s.color, 1) } },
        line([{ x, y: y - 7 }, { x, y }], thin(rgba(s.color, 1), { size: 2 })),
        textFig(x + 12, y - 14, textOf(overlay, 'Note'), textStyle(s, rgba(s.color, 0.15)), 'left', 'middle'),
      ];
    },
  });
  reg('tlPriceNote', {
    createPointFigures: ({ overlay, coordinates: c }) => {
      if (!c.length) return [];
      const s = S(overlay);
      const p = overlay.points[0];
      const at = c[1] || c[0];
      const out = [{ type: 'circle', attrs: { x: c[0].x, y: c[0].y, r: 3 }, styles: { style: 'fill', color: rgba(s.color, 1) } }];
      if (c[1]) out.push(line([c[0], c[1]], ls(s, { size: 1 })));
      out.push(label(at.x, at.y, env.price(p.value), rgba(s.color, 1), 'left', 'middle'));
      return out;
    },
  });
  reg('tlCallout', {
    createPointFigures: ({ overlay, coordinates: c }) => {
      if (!c.length) return [];
      const s = S(overlay);
      const box = c[1] || { x: c[0].x + 40, y: c[0].y - 40 };
      return [line([c[0], box], ls(s, { size: 1 })), textFig(box.x, box.y, textOf(overlay, 'Callout'), textStyle(s, rgba(s.fill, s.fillOpacity)), 'left', 'middle')];
    },
  });
  reg('tlComment', {
    createPointFigures: ({ overlay, coordinates: c }) => {
      if (!c.length) return [];
      const s = S(overlay);
      const { x, y } = c[0];
      return [
        poly([{ x, y }, { x: x + 6, y: y - 10 }, { x: x + 16, y: y - 10 }], { style: 'fill', color: rgba(s.fill, s.fillOpacity) }),
        textFig(x, y - 10, textOf(overlay, 'Comment'), textStyle(s, rgba(s.fill, s.fillOpacity)), 'left', 'bottom'),
      ];
    },
  });
  reg('tlPriceLabel', {
    createPointFigures: ({ overlay, coordinates: c }) => {
      if (!c.length) return [];
      const s = S(overlay);
      const { x, y } = c[0];
      return [poly([{ x, y }, { x: x + 8, y: y - 11 }, { x: x + 8, y: y - 4 }], { style: 'fill', color: rgba(s.color, 1) }),
        label(x + 8, y - 12, env.price(overlay.points[0].value), rgba(s.color, 1), 'left', 'middle')];
    },
  });
  reg('tlSignpost', {
    createPointFigures: ({ overlay, coordinates: c }) => {
      if (!c.length) return [];
      const s = S(overlay);
      const { x, y } = c[0];
      return [line([{ x, y }, { x, y: y - 36 }], thin(rgba(s.color, 1), { size: 2 })), { type: 'circle', attrs: { x, y, r: 3 }, styles: { style: 'fill', color: rgba(s.color, 1) } },
        textFig(x, y - 38, textOf(overlay, 'Signpost'), textStyle(s, rgba(s.color, 0.9)), 'center', 'bottom')];
    },
  });
  // ── Emoji: its text (one emoji) at its point, centred; a dashed box while it is selected ──
  reg('tlEmoji', {
    needDefaultPointFigure: false,
    createPointFigures: ({ overlay, coordinates: c }) => {
      if (!c.length) return [];
      const s = S(overlay);
      const { x, y } = c[0];
      const size = s.size || 32;
      const figs = [{ type: 'text', attrs: { x, y, text: textOf(overlay, EMOJI_DEFAULT), align: 'center', baseline: 'middle' },
        styles: { style: 'fill', color: '#ffffff', size, family: EMOJI_FONT, weight: 'normal', backgroundColor: 'transparent', borderSize: 0, borderRadius: 0,
          paddingLeft: 2, paddingRight: 2, paddingTop: 2, paddingBottom: 2 } }];
      if (env.selected && env.selected(overlay)) {
        const h = Math.round(size * 1.25) + 6;
        figs.unshift({ type: 'rect', ignoreEvent: true, attrs: { x: x - h / 2, y: y - h / 2, width: h, height: h },
          styles: { style: 'stroke', color: 'transparent', borderColor: DRAW_COLOR, borderSize: 1, borderStyle: 'dashed', borderDashedValue: [3, 3], borderRadius: 2 } });
      }
      return figs;
    },
  });
  reg('tlFlagMark', {
    needDefaultPointFigure: false,
    createPointFigures: ({ overlay, coordinates: c }) => {
      if (!c.length) return [];
      const s = S(overlay);
      const { x, y } = c[0];
      return [line([{ x, y }, { x, y: y - 24 }], thin(rgba(s.color, 1), { size: 2 })), poly([{ x, y: y - 24 }, { x: x + 16, y: y - 19 }, { x, y: y - 13 }], { style: 'fill', color: rgba(s.fill, 1) })];
    },
  });
}
