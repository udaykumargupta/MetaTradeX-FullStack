// Pro chart page (pro.html) of the "pro" chart mode: a full web chart panel built with the
// open-source chart library (bundled in vendor/, Apache-2.0) on public market data.
//
// content.js shows this page in an iframe inside its overlay on the trading site, under its own tabs
// row, once it has resolved the pair: pro.html?symbol=SOLUSDT&category=linear&pd=3&vd=1&ts=0.010. The page:
//   - draws the interval row (intervals, ▾ more, indicators, chart type, display settings,
//     "Last Traded Price ▾", screenshot, fullscreen), the drawing toolbar on the left, the legend, the
//     volume pane with its SMA 9, the mark-price line, and the bottom bar (1D…1Y, Go to, UTC clock,
//     % log auto);
//   - loads history and live bars through src/feed.js (market REST + WebSocket, built in src/market.js);
//   - keeps its settings in the extension's settings (TL: tvInterval, tvPinned, tvChartType,
//     priceSource, showMark, theme), the chart settings dialog's in chrome.storage.sync, templates and
//     the drawings, indicators, formulas and scale mode of each symbol in chrome.storage.local (src/store.js);
//   - adds templates, bar replay, custom formulas (src/formula.js), a chart settings dialog, ~40
//     indicators (the chart library's and ours, src/indicators.js) with a searchable dialog and per-indicator
//     settings, and ~60 drawing tools (src/draw-tools.js) with selection toolbar, menus, undo/redo and
//     shortcuts;
//   - tells content.js when it is up: postMessage {source:'tl-chart', type:'ready'|'failed'}.

import { createFeed } from './feed.js';
import {
  createLayoutStore,
  createTemplateStore,
  loadChartSettings,
  saveChartSettings,
  saveChartSettingsNow,
  onChartSettingsChanged,
  mergeLayout,
  canonicalJson,
  withDrawingIds,
  validChartSettings,
  CHART_SETTINGS_DEFAULTS,
  TIMEZONES,
  CROSSHAIR_STYLES,
} from './store.js';
import { compileFormula, formulaError, MAX_FORMULA_LENGTH } from './formula.js';
import { isMarketSymbol, minIntervalMs, apiInterval, periodStart, getInstrumentDetails, getJson } from './market.js';
import { checkGoto, inputValues, indexAtOrBefore, indexAtOrAfter, jumpPlan, jumpView, fitSpace, SECONDS_BACK_MS } from './goto.js';
import { SIDE, BAR, TYPES, TOOL_ICONS } from './kline-icons.js';
import { TOOL_GROUPS, TOOLS, TEMP_TOOLS, SAVABLE_TOOLS, AXIS_LABELS, shortcutText, validStyle, overlayStyles, rgba, registerDrawTools,
  EMOJI_GROUPS, EMOJI_DEFAULT, EMOJI_SIZES, validEmoji } from './draw-tools.js';
import { INDICATORS, INDICATOR_BY_NAME, CATEGORIES, defaultParams, paramDef, paramError, searchIndicators, ichimokuAhead } from './indicators.js';
import { orderPosition, simplifyIndices, downsample } from './draw-geom.js';
import { layoutLabels, solidColor, textOn, countdownText, serverOffset } from './axis.js';

const TL = globalThis.TL;
const LOG = (TL && TL.LOG_PREFIX) || '[TradeEyeShot]';
const KC = globalThis.klinecharts;

// ── Constants ────────────────────────────────────────────────────────────────────────────────

const UP = '#20b26c';
const DOWN = '#ef454a';
const MARK = '#ffb11a';
const SMA_LINE = 'rgba(33, 150, 243, 0.4616)';
const SMA_TEXT = '#2196f3';
const VOL_UP = 'rgba(32, 178, 108, 0.4)';
const VOL_DOWN = 'rgba(239, 69, 74, 0.4)';
const DRAW_COLOR = '#2962ff';
const FONT = 'Inter, -apple-system, "system-ui", BlinkMacSystemFont, Roboto, Arial, sans-serif';

const THEMES = {
  dark: { bg: '#101014', grid: '#202124', axisLine: '#25282c', axisText: '#8b8b8e', separator: '#303030', crossLabel: '#404347' },
  light: { bg: '#ffffff', grid: '#f3f5f7', axisLine: '#ebebeb', axisText: '#8b8b8e', separator: '#ebebeb', crossLabel: '#81858c' },
};

const PANE_MAIN = 'candle_pane';
const PANE_VOL = 'tl_volume';
const GROUP_DRAW = 'tl-draw'; // the user's drawings
const GROUP_SYS = 'tl-sys'; // our own price-axis tag
const GROUP_AXIS = 'tl-axis'; // the axis-label overlays (one per pane)
const PANE_XAXIS = 'x_axis_pane';
const BAR_SPACE = 4.2; // 4.2 px per bar (also what "reset" restores)
const VOLUME_PANE_H = 99;
const SUB_PANE_H = 90;
const AXIS_W = 58; // price axis incl. its 1 px line (57 + 1)
const TIME_AXIS_H = 26; // time axis incl. its 1 px line
const INIT_BARS = 500;
const FORWARD_BARS = 500;
const MAX_BARS = 5000; // feed limit per request
const JUMP_PAD = 1000; // bars loaded on each side of a Go-to target
const NEWER_BARS = 1000; // bars per page when a past window loads toward now (one market API request)
// Every live update makes the chart library recompute each indicator over the whole series, so its cost
// grows with the series (measured, 10 indicators, 10 updates/s: 10k bars 25 % of the main thread, 30k 50 %,
// 86k 96 % at 8 fps). Big series get their live updates batched (no bar is dropped: only intermediate
// updates of the same bar are merged), and a series past LIVE_MAX_BARS is reloaded to its newest bars
// while the user is at the live edge (a 1 s chart gets there after ~4 h).
const LIVE_BATCH = [
  [10000, 0], // up to this many bars: every update at once
  [20000, 200],
  [40000, 500],
  [Infinity, 1000],
];
const LIVE_MAX_BARS = 15000;
const RETRY_FORWARD_MS = 3000;
const SAVE_DELAY_MS = 400;
const CS_SAVE_DELAY_MS = 600; // chart settings (chrome.storage.sync allows 120 writes a minute)
const MAX_DRAWINGS = 300;
const MAX_POINTS = 500; // per drawing (freehand strokes are simplified to this)
const DRAWINGS_MAX_CHARS = 496 * 1024; // the drawings of one symbol (its whole layout may be 512 KB)

// Chart types: TL.TV_CHART_TYPES codes → the chart library's candle types (Heikin Ashi is computed here; the
// baseline is drawn by TL_TAG over an invisible area series, which keeps the price range of a line).
const CHART_TYPES = {
  0: { kc: 'ohlc', icon: 'ohlc' },
  1: { kc: 'candle_solid', icon: 'candle_solid' },
  9: { kc: 'candle_up_stroke', icon: 'candle_up_stroke' },
  8: { kc: 'candle_solid', icon: 'heikin_ashi', ha: true },
  2: { kc: 'area', icon: 'line', line: true },
  3: { kc: 'area', icon: 'area' },
  10: { kc: 'area', icon: 'baseline', line: true, baseline: true },
};
const CLEAR = 'rgba(0, 0, 0, 0)';

// The time-range buttons: range and the interval it shows.
const RANGES = [
  ['1D', '1', 86400e3],
  ['5D', '15', 5 * 86400e3],
  ['1M', '60', 30 * 86400e3],
  ['3M', '360', 91 * 86400e3],
  ['6M', '720', 182 * 86400e3],
  ['1Y', '1D', 365 * 86400e3],
];

// The indicators the indicators dialog offers: the chart library's built-ins and ours (src/indicators.js);
// Volume is our own pane. Several of one indicator may be on the chart (MA 20 and MA 200).
const INDICATOR_NAMES = new Set(INDICATORS.map((d) => d.name));
const MAX_USER_INDICATORS = 20;
const INDICATOR_LINES = ['#ff9600', '#935ebd', '#2196f3', '#e11d74', '#01c5c4']; // the chart library's line colours here
const FX_SLOTS = 10; // custom formulas per chart

// ── Small helpers ────────────────────────────────────────────────────────────────────────────

function guard(fn) {
  return function (...args) {
    try {
      return fn.apply(this, args);
    } catch (e) {
      console.warn(LOG, e);
      return undefined;
    }
  };
}

function el(tag, attrs = {}, children = []) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') e.className = v;
    else if (k === 'text') e.textContent = v;
    else if (k === 'html') e.innerHTML = v; // only our own icon markup (kline-icons.js)
    else if (k.startsWith('on') && typeof v === 'function') e.addEventListener(k.slice(2), guard(v));
    else e.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of [].concat(children)) if (c !== null && c !== undefined && c !== false) e.append(c);
  return e;
}

const pad2 = (n) => String(n).padStart(2, '0');
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MINUS = '−';

function trimNum(x, digits = 2) {
  return String(Number(x.toFixed(digits)));
}

// Volume in the legend: "2.15K", "59.84K", "1.2M".
function compact(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return '—';
  const a = Math.abs(n);
  if (a >= 1e9) return trimNum(n / 1e9) + 'B';
  if (a >= 1e6) return trimNum(n / 1e6) + 'M';
  if (a >= 1e3) return trimNum(n / 1e3) + 'K';
  return trimNum(n);
}

// Volume axis: "1.5 M", "500 K".
function axisBigNumber(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return String(value);
  const a = Math.abs(n);
  if (a >= 1e9) return trimNum(n / 1e9) + ' B';
  if (a >= 1e6) return trimNum(n / 1e6) + ' M';
  if (a >= 1e3) return trimNum(n / 1e3) + ' K';
  return trimNum(n);
}

function signed(n, digits) {
  const s = Math.abs(n).toFixed(digits);
  return (n < 0 ? MINUS : n > 0 ? '+' : '') + s;
}

function intervalLabel(code) {
  const it = TL.TV_INTERVALS.find((i) => i.code === code);
  return it ? it.label : code;
}

// The chart library's period of a TL.TV_INTERVALS code.
function periodOf(code) {
  if (code === '1S') return { type: 'second', span: 1 };
  if (code === '1D') return { type: 'day', span: 1 };
  if (code === '1W') return { type: 'week', span: 1 };
  if (code === '1M') return { type: 'month', span: 1 };
  const m = Number(code);
  return m >= 60 && m % 60 === 0 ? { type: 'hour', span: m / 60 } : { type: 'minute', span: m };
}

// Chart settings (settings dialog): colours, legend items, grid, crosshair, timezone (src/store.js).
let cs = validChartSettings(null);
const tzFormats = new Map();

function tzName() {
  if (cs.timezone !== 'local') return cs.timezone;
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

// Calendar fields of `ts` in the chart's timezone.
function timeParts(ts) {
  const tz = tzName();
  if (tz === 'UTC') {
    const d = new Date(ts);
    return { Y: d.getUTCFullYear(), M: d.getUTCMonth(), D: d.getUTCDate(), h: d.getUTCHours(), m: d.getUTCMinutes(), s: d.getUTCSeconds(), wd: d.getUTCDay() };
  }
  let f = tzFormats.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric',
      hour: 'numeric', minute: 'numeric', second: 'numeric', weekday: 'short' });
    tzFormats.set(tz, f);
  }
  const p = {};
  for (const x of f.formatToParts(ts)) p[x.type] = x.value;
  return { Y: +p.year, M: +p.month - 1, D: +p.day, h: +p.hour % 24, m: +p.minute, s: +p.second, wd: DAYS.indexOf(p.weekday) };
}

// "UTC", "UTC+5:30", "UTC-4" for the clock.
function tzLabel() {
  const tz = tzName();
  if (tz === 'UTC') return 'UTC';
  try {
    const name = new Intl.DateTimeFormat('en-US', { timeZone: tz, timeZoneName: 'shortOffset' }).formatToParts(Date.now()).find((x) => x.type === 'timeZoneName');
    return name ? name.value.replace(/^GMT/, 'UTC') : tz;
  } catch {
    return tz;
  }
}

// Time labels in the chart's timezone (UTC by default): axis "29", "Nov", "2026",
// "12:00"; crosshair "Sun 01 Nov '26  18:30".
function formatDate({ timestamp, template, type }) {
  const { Y, M, D, h, m, s: sec, wd } = timeParts(timestamp);
  const hh = pad2(h);
  const mm = pad2(m);
  const ss = pad2(sec);
  const t = String(template || '');
  if (type === 'xAxis') {
    if (t === 'YYYY') return String(Y);
    if (t === 'YYYY-MM') return M === 0 ? String(Y) : MONTHS[M];
    if (t.includes('DD') && !t.includes('HH')) return D === 1 ? (M === 0 ? String(Y) : MONTHS[M]) : String(D);
    if (t === 'HH:mm:ss') return `${hh}:${mm}:${ss}`;
    if (t.includes('DD') && hh === '00' && mm === '00') return D === 1 ? MONTHS[M] : String(D);
    return `${hh}:${mm}`;
  }
  const day = `${DAYS[wd] || ''} ${pad2(D)} ${MONTHS[M]} '${String(Y).slice(2)}`;
  const iv = view ? view.interval : '30';
  if (iv === '1D' || iv === '1W' || iv === '1M') return day;
  return `${day}  ${hh}:${mm}${iv === '1S' ? ':' + ss : ''}`;
}

// ── Page parameters, settings → view ─────────────────────────────────────────────────────────

// A tick size as the market API writes it ("0.010", "0.0000010", "0.5"); null when it is not one.
function tickOf(v) {
  if (typeof v !== 'string' || !/^\d{1,12}(\.\d{1,18})?$/.test(v)) return null;
  const n = Number(v);
  return n > 0 && Number.isFinite(n) ? n : null;
}

function readMarket() {
  const q = new URLSearchParams(location.search);
  const symbol = q.get('symbol') || '';
  const category = q.get('category');
  if (!isMarketSymbol(symbol) || (category !== 'linear' && category !== 'spot')) return null;
  const int = (v, d) => {
    const n = Number(v);
    return v !== null && v !== '' && Number.isInteger(n) && n >= 0 && n <= 16 ? n : d;
  };
  return {
    symbol,
    category,
    linear: category === 'linear',
    priceDecimals: int(q.get('pd'), 2),
    volumeDecimals: int(q.get('vd'), 2),
    tickSize: tickOf(q.get('ts')), // the price step (BTCUSDT 0.10 while it prints 2 decimals); null = unknown
    key: `${category}:${symbol}`,
    // mirror=1: on a trading page, whose own chart interval this chart shares (the content script sends the
    // page's interval, iv= is the first one). The interval is then this tab's, not a stored setting.
    mirror: q.get('mirror') === '1',
    iv: isPageInterval(q.get('iv')) ? q.get('iv') : null,
  };
}

function isPageInterval(code) {
  return typeof code === 'string' && TL.TV_INTERVALS.some((i) => i.code === code);
}

// The price step: the instrument's tick size, else one unit of the last printed decimal.
function tickSize() {
  return market.tickSize || 10 ** -market.priceDecimals;
}

// Without a tick size in the address (the chart page opened on its own), ask the market API's instruments.
async function loadTickSize() {
  if (market.tickSize) return;
  try {
    const d = await getInstrumentDetails(market.category, market.symbol);
    const t = d && tickOf(String(d.tickSize));
    if (t) market.tickSize = t;
  } catch (e) {
    console.info(LOG, 'tick size unavailable, using the price decimals:', (e && e.message) || e);
  }
}

const market = readMarket();
let settings = TL.mergeSettings(null);
// Mirror mode: this tab's interval (the trading page's chart's, or the one picked here); null = the stored one.
let pageInterval = market && market.mirror ? market.iv : null;
let view = null; // what the chart shows, derived from settings (viewOf)

function viewOf(s) {
  const source = market.linear && s.priceSource === 'mark' ? 'mark' : 'last';
  const secondsOk = market.linear && source === 'last';
  return {
    theme: s.theme === 'light' ? 'light' : 'dark',
    source,
    secondsOk,
    interval: ivOf(pageInterval || s.tvInterval, secondsOk), // 1s: perpetual last price only
    chartType: CHART_TYPES[s.tvChartType] ? s.tvChartType : 1,
    showMark: market.linear && source === 'last' && !!s.showMark,
    pinned: [...s.tvPinned],
  };
}

function ivOf(code, secondsOk) {
  return code === '1S' && !secondsOk ? '1' : code;
}

// Mirror mode: the trading page's chart changed interval (or reported it for the first time).
function onPageMessage(e) {
  if (!market || !market.mirror || e.source !== window.parent) return;
  const d = e.data;
  if (!d || typeof d !== 'object' || d.source !== 'tl-content' || d.type !== 'interval' || !isPageInterval(d.code)) return;
  if (d.code === pageInterval) return;
  pageInterval = d.code;
  applySettings(settings);
}

function seriesLabel() {
  if (view.source === 'mark') return `.M${market.symbol}`;
  return market.linear ? `${market.symbol} Perpetual` : market.symbol;
}

// ── Elements ─────────────────────────────────────────────────────────────────────────────────

const $ = (id) => document.getElementById(id);
const ui = {
  root: document.documentElement,
  app: $('app'),
  intervals: $('intervals'),
  tools: $('tools'),
  barRight: $('bar-right'),
  side: $('side'),
  chart: $('chart'),
  legend: $('legend'),
  state: $('state'),
  bottom: $('bottom'),
  pops: $('pops'),
};

function postToParent(msg) {
  if (window.parent !== window) window.parent.postMessage(Object.assign({ source: 'tl-chart' }, msg), '*');
}

function setState(text, onRetry) {
  ui.state.replaceChildren();
  ui.state.hidden = !text;
  if (!text) return;
  ui.state.append(el('div', { text }));
  if (onRetry) ui.state.append(el('button', { type: 'button', text: 'Retry', onclick: onRetry }));
}

// ── Chart styles ─────────────────────────────────────────────────────────────────────────────

// The colours in use: the chart settings' own, else the theme's.
function colors() {
  const t = THEMES[view.theme];
  return {
    up: cs.upColor || UP,
    down: cs.downColor || DOWN,
    upBorder: cs.upBorderColor || cs.upColor || UP,
    downBorder: cs.downBorderColor || cs.downColor || DOWN,
    upWick: cs.upWickColor || cs.upColor || UP,
    downWick: cs.downWickColor || cs.downColor || DOWN,
    line: cs.lineColor || MARK,
    bg: cs.background || t.bg,
    grid: cs.gridColor || t.grid,
  };
}

function lineStyle(color, size) {
  return { style: 'solid', smooth: false, size, dashedValue: [2, 2], color };
}

function hexA(hex, a) {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${a})`;
}

function chartStyles() {
  const t = THEMES[view.theme];
  const c = colors();
  // The main series hidden (the legend's eye): candles, line and last-price line drawn transparent,
  // so the price scale stays where it is.
  const hide = seriesHidden;
  const lastLine = cs.lastPriceLine && !hide && !jump.past; // a past window's last bar is not the last price
  const bars = hide
    ? { upColor: CLEAR, downColor: CLEAR, noChangeColor: CLEAR, upBorderColor: CLEAR, downBorderColor: CLEAR, noChangeBorderColor: CLEAR, upWickColor: CLEAR, downWickColor: CLEAR, noChangeWickColor: CLEAR }
    : { upColor: c.up, downColor: c.down, noChangeColor: c.up, upBorderColor: c.upBorder, downBorderColor: c.downBorder,
      noChangeBorderColor: c.upBorder, upWickColor: c.upWick, downWickColor: c.downWick, noChangeWickColor: c.upWick };
  const cross = draw.mode !== 'cross' ? 'off' : cs.crosshair; // dot / arrow / eraser cursors hide the crosshair lines
  const crossLine = { show: cross !== 'off', style: cross === 'solid' ? 'solid' : 'dashed', dashedValue: cross === 'dotted' ? [1, 3] : [4, 4], size: 1, color: '#989898' };
  const type = CHART_TYPES[view.chartType] || CHART_TYPES[1];
  const text = (size, color) => ({ show: true, color, size, family: FONT, weight: 'normal' });
  const label = { show: true, style: 'fill', color: '#ffffff', size: 10, family: FONT, weight: 'normal', borderStyle: 'solid',
    borderDashedValue: [2, 2], borderSize: 0, borderColor: 'transparent', borderRadius: 2, paddingLeft: 6, paddingRight: 6,
    paddingTop: 2, paddingBottom: 2 };
  const axis = (size) => ({ show: true, size, axisLine: { show: true, color: t.axisLine, size: 1 }, tickLine: { show: false, size: 1, length: 3, color: t.axisLine } });
  return {
    grid: {
      show: true,
      horizontal: { show: cs.gridHorz, size: 1, color: c.grid, style: 'solid', dashedValue: [2, 2] },
      vertical: { show: cs.gridVert, size: 1, color: c.grid, style: 'solid', dashedValue: [2, 2] },
    },
    candle: {
      type: type.kc,
      bar: Object.assign({ compareRule: 'current_open' }, bars),
      area: {
        lineSize: type.line ? 1 : 1.5,
        lineColor: hide || type.baseline ? CLEAR : c.line,
        smooth: false,
        value: 'close',
        backgroundColor: type.line || hide
          ? [{ offset: 0, color: hexA(c.line, 0) }, { offset: 1, color: hexA(c.line, 0) }]
          : [{ offset: 0, color: hexA(c.line, 0.02) }, { offset: 1, color: hexA(c.line, 0.28) }],
        point: { show: false },
      },
      priceMark: {
        show: true,
        high: { show: false },
        low: { show: false },
        // The line only: the last-price label is drawn with the other price-axis labels (tlAxisLabels).
        last: {
          show: lastLine,
          compareRule: 'current_open',
          upColor: c.up,
          downColor: c.down,
          noChangeColor: c.up,
          line: { show: lastLine, style: 'dashed', dashedValue: [1, 2], size: 1, color: null },
          text: Object.assign({}, label, { show: false, backgroundColor: null }),
          extendTexts: [],
        },
      },
      tooltip: { showRule: 'none' },
    },
    indicator: {
      ohlc: { compareRule: 'current_open', upColor: c.up, downColor: c.down, noChangeColor: c.up },
      bars: [{ style: 'fill', borderStyle: 'solid', borderSize: 1, borderDashedValue: [2, 2], upColor: VOL_UP, downColor: VOL_DOWN, noChangeColor: VOL_UP }],
      lines: INDICATOR_LINES.map((color) => lineStyle(color, 1)),
      circles: [{ style: 'fill', borderStyle: 'solid', borderSize: 1, borderDashedValue: [2, 2], upColor: UP, downColor: DOWN, noChangeColor: UP }],
      lastValueMark: { show: false }, // drawn by tlAxisLabels (stacked with the other labels)
      tooltip: { showRule: 'none' },
    },
    xAxis: Object.assign(axis(TIME_AXIS_H), { tickText: Object.assign(text(11, t.axisText), { marginStart: 7, marginEnd: 6 }) }),
    yAxis: Object.assign(axis(axisWidth), { tickText: Object.assign(text(10, t.axisText), { marginStart: 6, marginEnd: 6 }) }),
    separator: { size: 1, color: t.separator, fill: true, activeBackgroundColor: 'rgba(255, 156, 47, 0.08)' },
    crosshair: {
      show: true,
      horizontal: { show: true, line: crossLine,
        text: Object.assign({}, label, { backgroundColor: t.crossLabel, borderColor: t.crossLabel }), features: [] },
      vertical: { show: true, line: Object.assign({}, crossLine),
        text: Object.assign({}, label, { backgroundColor: t.crossLabel, borderColor: t.crossLabel }) },
    },
    overlay: {
      point: { color: DRAW_COLOR, borderColor: 'rgba(41, 98, 255, 0.35)', borderSize: 1, radius: 4, activeColor: DRAW_COLOR,
        activeBorderColor: 'rgba(41, 98, 255, 0.35)', activeBorderSize: 3, activeRadius: 5 },
      line: { style: 'solid', smooth: false, color: DRAW_COLOR, size: 2, dashedValue: [2, 2] },
      rect: { style: 'fill', color: 'rgba(41, 98, 255, 0.12)', borderColor: DRAW_COLOR, borderSize: 1, borderRadius: 0, borderStyle: 'solid', borderDashedValue: [2, 2] },
      polygon: { style: 'fill', color: 'rgba(41, 98, 255, 0.12)', borderColor: DRAW_COLOR, borderSize: 1, borderStyle: 'solid', borderDashedValue: [2, 2] },
      circle: { style: 'fill', color: 'rgba(41, 98, 255, 0.12)', borderColor: DRAW_COLOR, borderSize: 1, borderStyle: 'solid', borderDashedValue: [2, 2] },
      arc: { style: 'solid', color: DRAW_COLOR, size: 1, dashedValue: [2, 2] },
      text: { style: 'fill', color: '#ffffff', size: 12, family: FONT, weight: 'normal', borderStyle: 'solid', borderDashedValue: [2, 2],
        borderSize: 0, borderRadius: 2, borderColor: DRAW_COLOR, paddingLeft: 6, paddingRight: 6, paddingTop: 4, paddingBottom: 4, backgroundColor: DRAW_COLOR },
    },
  };
}

// ── Custom indicators and overlays (registered once) ────────────────────────────────────────

const mark = {
  map: new Map(), // bar time (ms) → mark close, for the current interval
  sub: 0,
  ver: 0,
  on: false, // TL_MARK is on the chart
  tagId: null, // our price-axis tag overlay
  last: null, // newest mark bar
  rafPending: false,
  warned: false,
};

function registerExtensions() {
  // Volume with its SMA 9 ("Volume SMA 9"), bars up/down at 40 % opacity.
  KC.registerIndicator({
    name: 'TL_VOL',
    shortName: 'Volume',
    series: 'volume',
    calcParams: [9],
    precision: market.volumeDecimals,
    shouldFormatBigNumber: true,
    minValue: 0,
    figures: [
      { key: 'volume', title: '', type: 'bar', baseValue: 0,
        styles: ({ data }) => ({ color: data.current && data.current.up === false ? hexA(colors().down, 0.4) : hexA(colors().up, 0.4) }) },
      { key: 'sma', title: '', type: 'line', styles: () => ({ color: SMA_LINE, size: 1, style: 'solid' }) },
    ],
    calc: (list, ind) => {
      const n = Math.max(1, Number(ind.calcParams[0]) || 9);
      let sum = 0;
      return list.map((k, i) => {
        const v = Number(k.volume) || 0;
        sum += v;
        if (i >= n) sum -= Number(list[i - n].volume) || 0;
        return { volume: v, sma: i >= n - 1 ? sum / n : undefined, up: k.close >= k.open };
      });
    },
  });

  // Mark price of the perpetual over the last-price series (the ".MSOLUSDT" compare line).
  KC.registerIndicator({
    name: 'TL_MARK',
    shortName: 'Mark',
    series: 'price',
    calcParams: [0],
    figures: [{ key: 'mark', title: '', type: 'line', styles: () => ({ color: MARK, size: 1, style: 'solid' }) }],
    calc: (list) =>
      list.map((k) => {
        const v = mark.map.get(k.timestamp);
        return v === undefined ? {} : { mark: v };
      }),
  });

  // Draw-only: the Baseline chart type's line and fills, and the "SOLUSDT Perpetual" tag at the right
  // end of the last-price line.
  KC.registerIndicator({
    name: 'TL_TAG',
    shortName: 'Tag',
    series: 'price',
    figures: [],
    calc: () => [],
    draw: ({ ctx, chart, bounding, xAxis, yAxis }) => {
      if ((CHART_TYPES[view.chartType] || {}).baseline && !seriesHidden) guard(drawBaseline)(ctx, bounding, xAxis, yAxis);
      const list = chart.getDataList();
      const last = list[list.length - 1];
      if (!last || !cs.seriesNameTag || seriesHidden || jump.past) return false;
      const y = Math.round(yAxis.convertToNicePixel(last.close));
      if (y < 0 || y > bounding.height) return false;
      const text = seriesLabel();
      ctx.save();
      ctx.font = `10px ${FONT}`;
      const w = Math.ceil(ctx.measureText(text).width) + 8;
      const x = bounding.width - w;
      ctx.fillStyle = last.close >= last.open ? colors().up : colors().down;
      roundRect(ctx, x, y - 7, w, 14, 2);
      ctx.fill();
      ctx.fillStyle = '#ffffff';
      ctx.textBaseline = 'middle';
      ctx.fillText(text, x + 4, y + 0.5);
      ctx.restore();
      return false;
    },
  });

  // Drawing tools (src/draw-tools.js).
  registerDrawTools(KC, {
    font: FONT,
    chart: () => chart,
    // Shift counts while placing a drawing or dragging one (not for a redo with Ctrl+Shift+Z, which
    // re-adds the drawings).
    shift: () => draw.shift && (draw.pointerDown || !!draw.drawingId),
    drawing: () => !!draw.drawingId,
    moving: (o) => !!o && draw.movingId === o.id,
    price: (v) => fmtPrice(v),
    tick: tickSize,
    time: (ts) => formatDate({ timestamp: ts, type: 'crosshair' }),
    dataList: () => chart.getDataList(),
    bg: () => colors().bg,
    selected: (o) => !!o && draw.selected === o.id,
  });

  // Our indicators (src/indicators.js): the maths there, the look here. Their lines' colours are the
  // indicator's own styles (the settings dialog's Style tab changes them per indicator).
  for (const d of INDICATORS) {
    if (!d.custom) continue;
    const opts = {
      name: d.name,
      shortName: d.short,
      series: d.series || 'normal',
      calcParams: d.def.slice(),
      figures: d.figures.map((f) => figureOf(d, f)),
      styles: { lines: d.figures.filter((f) => f.type === 'line').map((f) => lineStyle(f.color, 1)) },
      calc: (list, ind) => d.calc(list, ind.calcParams),
    };
    if (Number.isInteger(d.precision)) opts.precision = d.precision;
    if (d.name === 'TL_ICHIMOKU') opts.draw = drawIchimokuCloud;
    KC.registerIndicator(opts);
  }

  // Custom formulas (src/formula.js): one slot per formula on the chart, the formula in extendData.
  for (let i = 0; i < FX_SLOTS; i++) {
    KC.registerIndicator({
      name: `TL_FX_${i}`,
      shortName: 'fx',
      series: 'normal',
      precision: 4,
      figures: [{ key: 'v', title: '', type: 'line', styles: ({ indicator }) => ({ color: fxOf(indicator).color, size: 1, style: 'solid' }) }],
      calc: (list, ind) => {
        const fx = fxCompiled(fxOf(ind).formula);
        if (!fx) return list.map(() => ({}));
        return fx.evaluate(list).map((v) => (Number.isFinite(v) ? { v } : {}));
      },
    });
  }

  // The mark price on the price axis: this overlay holds the value (its point follows the mark line);
  // the outlined label itself is drawn by tlAxisLabels with the other labels.
  KC.registerOverlay({
    name: 'tlAxisTag',
    totalStep: 2,
    lock: true,
    needDefaultPointFigure: false,
    needDefaultXAxisFigure: false,
    needDefaultYAxisFigure: false,
    createPointFigures: () => [],
  });

  // One per pane: every label of that pane's price axis (last price + countdown, mark price, indicator
  // last values, the selected drawing's prices), stacked so they never overlap; on the candle pane's
  // overlay also the selected drawing's time labels on the time axis. See "Axis labels" below.
  KC.registerOverlay({
    name: 'tlAxisLabels',
    totalStep: 2,
    lock: true,
    needDefaultPointFigure: false,
    needDefaultXAxisFigure: false,
    needDefaultYAxisFigure: false,
    createPointFigures: () => [],
    createYAxisFigures: ({ overlay, bounding, yAxis }) => axisFigures(() => priceAxisFigures(overlay.paneId, bounding, yAxis)),
    createXAxisFigures: ({ overlay, bounding, xAxis }) => axisFigures(() => (overlay.paneId === PANE_MAIN ? timeAxisFigures(bounding, xAxis) : [])),
  });
}

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.arcTo(x + w, y, x + w, y + r, r);
  ctx.lineTo(x + w, y + h - r);
  ctx.arcTo(x + w, y + h, x + w - r, y + h, r);
  ctx.lineTo(x + r, y + h);
  ctx.arcTo(x, y + h, x, y + h - r, r);
  ctx.lineTo(x, y + r);
  ctx.arcTo(x, y, x + r, y, r);
  ctx.closePath();
}

// A figure of one of our indicators. Pivot levels are steps: each bar's level runs flat to the next bar
// (no slanted joins where a new day's level starts).
function figureOf(d, f) {
  const fig = { key: f.key, title: `${f.title}: `, type: f.type };
  if (d.steps) {
    fig.attrs = ({ coordinate: c }) => {
      const a = c && c.current;
      const b = c && c.next;
      return a && b && Number.isFinite(a[f.key]) && Number.isFinite(b[f.key]) ? { coordinates: [{ x: a.x, y: a[f.key] }, { x: b.x, y: a[f.key] }] } : null;
    };
  }
  return fig;
}

// Ichimoku: the cloud between leading spans A and B, in span A's colour where A ≥ B and span B's where
// it is below (split where they cross). Drawn under the lines (the chart library draws the figures after it).
// The spans run d − 1 bars past the last bar: the chart library draws a figure only where there is a bar, so
// the cloud and both lines after it are drawn here, into the room the right margin leaves (rightMargin).
function drawIchimokuCloud({ ctx, chart: c, indicator, xAxis, yAxis }) {
  try {
    const st = figureLooks(indicator);
    const a = st.find((x) => x.key === 'spanA');
    const b = st.find((x) => x.key === 'spanB');
    if (!a || !b || (a.hidden && b.hidden)) return false;
    const res = indicator.result || [];
    const ahead = ichimokuAhead(c.getDataList(), indicator.calcParams);
    const r = res.concat(ahead);
    const vr = c.getVisibleRange();
    const from = Math.max(0, Math.floor(vr.from) - 1);
    const to = Math.min(r.length - 1, Math.ceil(Math.max(vr.to, vr.realTo)) + 1);
    const fills = { 1: hexA(a.color, 0.2), [-1]: hexA(b.color, 0.2) };
    let run = [];
    let sign = 0;
    const flush = () => {
      if (run.length > 1) {
        ctx.beginPath();
        run.forEach((p, i) => (i ? ctx.lineTo(p.x, p.ya) : ctx.moveTo(p.x, p.ya)));
        for (let i = run.length - 1; i >= 0; i--) ctx.lineTo(run[i].x, run[i].yb);
        ctx.closePath();
        ctx.fillStyle = fills[sign];
        ctx.fill();
      }
      run = [];
    };
    for (let i = from; i <= to; i++) {
      const v = r[i];
      if (!v || !Number.isFinite(v.spanA) || !Number.isFinite(v.spanB)) {
        flush();
        continue;
      }
      const p = { x: xAxis.convertToPixel(i), ya: yAxis.convertToPixel(v.spanA), yb: yAxis.convertToPixel(v.spanB) };
      const sg = v.spanA >= v.spanB ? 1 : -1;
      if (run.length && sg !== sign) {
        const q = run[run.length - 1];
        const d0 = q.ya - q.yb;
        const d1 = p.ya - p.yb;
        const t = d0 === d1 ? 0 : d0 / (d0 - d1);
        const x = { x: q.x + t * (p.x - q.x), ya: q.ya + t * (p.ya - q.ya) };
        x.yb = x.ya;
        run.push(x);
        flush();
        run = [x];
      }
      sign = sg;
      run.push(p);
    }
    flush();
    // The lines past the last bar, joined to the last one the chart library drew.
    const last = res.length - 1;
    for (const f of [a, b]) {
      if (f.hidden || last < 0 || to <= last) continue;
      ctx.beginPath();
      let open = false;
      for (let i = Math.max(from, last); i <= to; i++) {
        const v = r[i] && r[i][f.key];
        if (!Number.isFinite(v)) {
          open = false;
          continue;
        }
        const x = xAxis.convertToPixel(i);
        const y = yAxis.convertToPixel(v);
        if (open) ctx.lineTo(x, y);
        else ctx.moveTo(x, y);
        open = true;
      }
      ctx.setLineDash([]);
      ctx.strokeStyle = f.color;
      ctx.lineWidth = f.width || 1;
      ctx.stroke();
    }
  } catch (e) {
    console.warn(LOG, 'ichimoku cloud failed', e);
  }
  return false;
}

// The Baseline chart type: the line of closes, green above the base level and red below, each side
// filled towards the base. The base level is cs.baselinePct % of the visible price range from its
// bottom (a pixel height, so it moves with every scroll, zoom and scale change).
const baseline = { y: NaN, value: NaN, pct: 50 };
function drawBaseline(ctx, bounding, xAxis, yAxis) {
  const list = chart.getDataList();
  baseline.y = NaN;
  baseline.value = NaN;
  if (!list.length || !xAxis || !yAxis) return;
  const W = bounding.width;
  const H = bounding.height;
  const pct = cs.baselinePct;
  const yb = scale.invert ? (H * pct) / 100 : H * (1 - pct / 100);
  baseline.y = yb;
  baseline.pct = pct;
  baseline.value = typeof yAxis.convertFromPixel === 'function' ? yAxis.convertFromPixel(yb) : NaN;
  const vr = chart.getVisibleRange();
  const from = Math.max(0, Math.floor(vr.from) - 1);
  const to = Math.min(list.length - 1, Math.ceil(vr.to) + 1);
  const pts = [];
  for (let i = from; i <= to; i++) {
    const y = yAxis.convertToPixel(list[i].close);
    if (Number.isFinite(y)) pts.push({ x: xAxis.convertToPixel(i), y });
  }
  if (!pts.length) return;
  const c = colors();
  const top = scale.invert ? c.down : c.up; // the side of the higher prices
  const bot = scale.invert ? c.up : c.down;
  const line = () => {
    ctx.beginPath();
    pts.forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)));
  };
  const area = () => {
    line();
    ctx.lineTo(pts[pts.length - 1].x, yb);
    ctx.lineTo(pts[0].x, yb);
    ctx.closePath();
  };
  const side = (y0, y1, color, near, far) => {
    if (y1 <= y0) return;
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, y0, W, y1 - y0);
    ctx.clip();
    const g = ctx.createLinearGradient(0, y0, 0, y1);
    g.addColorStop(0, hexA(color, near));
    g.addColorStop(1, hexA(color, far));
    area();
    ctx.fillStyle = g;
    ctx.fill();
    line();
    // Solid: the context can arrive with the dash of whatever the chart drew before this.
    ctx.setLineDash([]);
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.5;
    ctx.lineJoin = 'round';
    ctx.stroke();
    ctx.restore();
  };
  side(0, yb, top, 0.28, 0.04);
  side(yb, H, bot, 0.04, 0.28);
  // The base level itself, faint and dashed.
  ctx.save();
  ctx.beginPath();
  ctx.setLineDash([4, 4]);
  ctx.moveTo(0, Math.round(yb) + 0.5);
  ctx.lineTo(W, Math.round(yb) + 0.5);
  ctx.strokeStyle = hexA(THEMES[view.theme].axisText.length === 7 ? THEMES[view.theme].axisText : '#8b8b8e', 0.45);
  ctx.lineWidth = 1;
  ctx.stroke();
  ctx.restore();
}

// A price as the axis shows it (percent / log aware).
function axisText(yAxis, value) {
  try {
    const range = yAxis.getRange();
    const real = yAxis.valueToRealValue(value, { range });
    const display = yAxis.realValueToDisplayValue(real, { range });
    return yAxis.displayValueToText(display, market.priceDecimals);
  } catch {
    return Number(value).toFixed(market.priceDecimals);
  }
}

// ── Chart, data loader ───────────────────────────────────────────────────────────────────────

let chart = null;
let feed = null;
let seriesHidden = false; // the main series hidden (the legend's eye); saved per symbol
let axisWidth = AXIS_W;
let gen = 0; // bumps on every full (re)load; older answers and live bars are dropped
let series = { gen: 0, raw: [], ha: [] }; // bars of the main series as the server sends them, plus Heikin Ashi
let mainSub = 0;
const liveQ = { bars: [], timer: 0, lastFlush: 0, callback: null, gen: -1 }; // batched live updates (LIVE_BATCH)
let loadedOnce = false; // the saved layout is restored after the first successful load
let pendingRange = null; // { ms } of a range button, applied after the next load
// Go to: the target applied after the next load (like pendingRange), and whether the series is a window
// in the past, which gets no live bars until it reaches now.
//   next: { t, t2, fit, atStart, plan } | { now: true } · live: the chart library's subscribeBar callback, held while past
const jump = { next: null, past: false, loading: false, live: null, seq: 0 };

function seriesArgs() {
  return { category: market.category, symbol: market.symbol, kind: view.source, resolution: view.interval };
}

function kOf(b) {
  return { timestamp: b.time, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume };
}

function haBar(b, prev) {
  const close = (b.open + b.high + b.low + b.close) / 4;
  const open = prev ? (prev.open + prev.close) / 2 : (b.open + b.close) / 2;
  return { timestamp: b.time, open, high: Math.max(b.high, open, close), low: Math.min(b.low, open, close), close, volume: b.volume };
}

function haList(bars) {
  const out = [];
  for (const b of bars) out.push(haBar(b, out[out.length - 1]));
  return out;
}

function isHa() {
  return !!(CHART_TYPES[view.chartType] || {}).ha;
}

const loader = {
  getBars: (p) => {
    getBars(p).catch((e) => console.warn(LOG, 'loading bars failed', e));
  },
  subscribeBar: (p) => subscribeMain(p),
  unsubscribeBar: () => unsubscribeMain(),
};

async function getBars({ type, callback }) {
  if (type === 'init') return initBars(callback);
  if (type === 'forward') return olderBars(callback);
  return newerBars(callback);
}

async function initBars(callback) {
  const g = ++gen;
  series = { gen: g, raw: [], ha: [] };
  stopMarkLive();
  if (replay.phase === 'on') {
    // Bar replay: the bars up to the start bar; the rest come through subscribeMain one by one.
    series.raw = replay.full.slice(0, replay.idx + 1);
    series.ha = isHa() ? haList(series.raw) : [];
    callback(isHa() ? series.ha : series.raw.map(kOf), { forward: false, backward: false });
    setState(null);
    scheduleLegend();
    if (mark.on) bumpMark(); // next frame: the mark tag moves to the start bar's mark price
    return;
  }
  mark.map = new Map();
  mark.last = null;
  const j = jump.next && jump.next.plan; // a Go to: a window in the past, or more of the live bars
  setJumpLoading(!!jump.next);
  // The old bars stay visible under this until the answer arrives.
  setState(j && j.past ? `Loading ${formatDate({ timestamp: jump.next.t, type: 'crosshair' })}…` : 'Loading Pro chart…');
  const iv = apiInterval(view.interval);
  const span = minIntervalMs(iv);
  let want = Math.min(MAX_BARS, Math.max(INIT_BARS, pendingRange ? Math.ceil(pendingRange.ms / span) + 20 : 0));
  let to = Math.floor(Date.now() / 1000) + 5;
  if (j && j.past) {
    to = j.to / 1000;
    want = j.countBack;
  } else if (j) {
    want = Math.max(want, j.countBack);
  }
  let r;
  try {
    r = await feed.bars(Object.assign(seriesArgs(), { from: to, to, countBack: want }));
  } catch (e) {
    if (g !== gen || (e && e.name === 'AbortError')) return; // replaced, or the page is closing
    console.warn(LOG, `could not load ${market.symbol} bars:`, (e && e.message) || e);
    setJumpLoading(false);
    // jump.next is kept: Retry repeats a Go to; the floating button, Alt+R and the range buttons reload
    // live instead (offLive). The chart still shows the old bars, but series.raw is empty.
    setState(`Could not load ${market.symbol}`, () => chart.resetData());
    scheduleLegend(); // the floating button, after a failed Go to
    return; // the chart stays in its loading state until Retry resets it
  }
  if (g !== gen) return;
  setJumpLoading(false);
  if (j && j.past && r.noData) {
    leaveJump();
    notify('No bars for that date', 4000);
    chart.resetData();
    return;
  }
  const wasPast = jump.past;
  jump.past = !!(j && j.past) && r.bars.length > 0 && r.bars[r.bars.length - 1].time < periodStart(Date.now() + axisLbl.offset, iv);
  if (jump.past !== wasPast) {
    chart.setStyles(chartStyles()); // the last-price line goes (or comes back)
    syncCountdown();
  }
  series.raw = r.bars;
  series.ha = isHa() ? haList(r.bars) : [];
  const out = isHa() ? series.ha : r.bars.map(kOf);
  callback(out, { forward: !r.noData && r.bars.length >= want, backward: jump.past });
  setState(r.bars.length ? null : 'No data for this interval');
  onLoaded(g, r.bars);
}

async function olderBars(callback) {
  const g = gen;
  const oldest = series.raw[0];
  if (!oldest) return callback([], false);
  let r;
  try {
    r = await feed.bars(Object.assign(seriesArgs(), { from: oldest.time / 1000, to: oldest.time / 1000, countBack: FORWARD_BARS }));
  } catch (e) {
    if (g !== gen) return undefined;
    console.info(LOG, 'older bars unavailable, retrying on the next scroll:', (e && e.message) || e);
    await new Promise((res) => setTimeout(res, RETRY_FORWARD_MS));
    if (g === gen) callback([], { forward: true, backward: false });
    return undefined;
  }
  if (g !== gen) return undefined;
  const older = r.bars.filter((b) => b.time < oldest.time);
  series.raw = older.concat(series.raw);
  let out;
  if (isHa()) {
    const ha = haList(older);
    series.ha = ha.concat(series.ha);
    out = ha;
  } else {
    out = older.map(kOf);
  }
  callback(out, { forward: !r.noData && older.length >= FORWARD_BARS, backward: false });
  if (older.length && mark.on) loadMarkHistory(g, older[0].time, oldest.time, older.length);
  scheduleLegend();
  return undefined;
}

// A past window (Go to) scrolled to its right end: the next bars toward now; live bars resume once a
// page reaches the forming bar. A live series has nothing newer.
async function newerBars(callback) {
  const g = gen;
  const last = series.raw[series.raw.length - 1];
  if (!jump.past || !last) return callback([], { forward: true, backward: false });
  // The chart library asks at once when a window loads with its end in view, before the jump has scrolled it
  // to the target: answer later scrolls only.
  if (jump.next) return callback([], { forward: true, backward: true });
  let r;
  try {
    r = await feed.barsAfter(Object.assign(seriesArgs(), { from: last.time / 1000 + 0.001, countForward: NEWER_BARS }));
  } catch (e) {
    if (g !== gen) return undefined;
    console.info(LOG, 'newer bars unavailable, retrying on the next scroll:', (e && e.message) || e);
    await new Promise((res) => setTimeout(res, RETRY_FORWARD_MS));
    if (g === gen) callback([], { forward: true, backward: true });
    return undefined;
  }
  if (g !== gen) return undefined;
  const newer = r.bars.filter((b) => b.time > last.time);
  series.raw = series.raw.concat(newer);
  let out;
  if (isHa()) {
    for (const b of newer) series.ha.push(haBar(b, series.ha[series.ha.length - 1]));
    out = series.ha.slice(series.ha.length - newer.length);
  } else {
    out = newer.map(kOf);
  }
  const caughtUp = !r.more; // the server had fewer than asked: the forming bar is in
  callback(out, { forward: true, backward: !caughtUp });
  const span = minIntervalMs(apiInterval(view.interval));
  if (mark.on && newer.length) loadMarkHistory(g, newer[0].time, newer[newer.length - 1].time + span, newer.length);
  if (caughtUp) {
    jump.past = false;
    const live = jump.live;
    jump.live = null;
    if (live) subscribeMain({ callback: live });
    if (mark.on) startMarkLive(g);
    chart.setStyles(chartStyles());
    syncCountdown();
  }
  scheduleLegend();
  return undefined;
}

function subscribeMain({ callback }) {
  unsubscribeMain();
  const g = gen;
  if (replay.phase === 'on') {
    replay.push = (bar) => {
      if (g !== gen) return;
      const k = applyLive(bar);
      if (k) callback(k);
      onTick();
    };
    return;
  }
  if (jump.past) {
    jump.live = callback; // no live bar after old ones: newerBars subscribes once the window reaches now
    return;
  }
  try {
    mainSub = feed.subscribe(Object.assign(seriesArgs(), { onGap: () => onFeedGap(g) }), (bar) => {
      if (g !== gen) return;
      queueLive(bar, callback, g);
    });
  } catch (e) {
    console.warn(LOG, 'live bars unavailable:', (e && e.message) || e);
  }
}

function unsubscribeMain() {
  if (mainSub) feed.unsubscribe(mainSub);
  mainSub = 0;
  clearTimeout(liveQ.timer);
  liveQ.timer = 0;
  liveQ.bars = [];
}

// The feed was disconnected too long to repair the live bars one by one: reload the series (and its mark line).
function onFeedGap(g) {
  if (g !== gen || replay.phase !== 'off' || offLive()) return;
  console.info(LOG, 'chart: reloading after a long disconnect');
  reloadJump({ now: true });
}

function liveBatchMs() {
  const n = series.raw.length;
  for (const [max, ms] of LIVE_BATCH) if (n <= max) return ms;
  return 1000;
}

// A live bar to the chart: at once, or with the others of its batch (newest version of each bar, in order).
function queueLive(bar, callback, g) {
  const q = liveQ;
  if (q.gen !== g) {
    clearTimeout(q.timer);
    q.timer = 0;
    q.bars = [];
    q.gen = g;
  }
  q.callback = callback;
  const last = q.bars[q.bars.length - 1];
  if (last && last.time === bar.time) q.bars[q.bars.length - 1] = bar;
  else q.bars.push(bar);
  if (q.timer) return;
  const wait = q.lastFlush + liveBatchMs() - Date.now();
  if (wait <= 0) return flushLive();
  q.timer = setTimeout(guard(flushLive), wait);
  return undefined;
}

function flushLive() {
  const q = liveQ;
  q.timer = 0;
  q.lastFlush = Date.now();
  const bars = q.bars;
  q.bars = [];
  if (q.gen !== gen || !bars.length) return;
  let pushed = false;
  for (const bar of bars) {
    const k = applyLive(bar);
    if (!k) continue;
    q.callback(k);
    pushed = true;
  }
  if (!pushed) return;
  onTick();
  trimLive();
}

// A series grown past LIVE_MAX_BARS goes back to its newest bars, but only while the user watches the live
// edge and isn't drawing (a reload would drop what they scrolled back to, or the drawing being placed).
function trimLive() {
  if (series.raw.length <= LIVE_MAX_BARS || replay.phase !== 'off' || offLive() || draw.drawingId || draw.pointerDown) return;
  if (ui.toLatest && !ui.toLatest.hidden) return;
  console.info(LOG, `chart: ${series.raw.length} bars, reloading the newest ${INIT_BARS}`);
  reloadJump({ now: true });
}

// Folds a live bar into the series; returns what the chart gets (the bar, or its Heikin Ashi bar).
function applyLive(bar) {
  const raw = series.raw;
  const last = raw[raw.length - 1];
  if (last && bar.time < last.time) return null;
  if (last && bar.time === last.time) raw[raw.length - 1] = bar;
  else raw.push(bar);
  if (!isHa()) return kOf(bar);
  const i = raw.length - 1;
  const ha = haBar(bar, series.ha[i - 1]);
  series.ha[i] = ha;
  series.ha.length = i + 1;
  return ha;
}

function onTick() {
  updateMarkTag();
  scheduleLegend();
}

// After a full load: mark history + live, the saved layout (first load), a pending range, axis width,
// a pending Go to.
function onLoaded(g, bars) {
  if (mark.on && bars.length) {
    loadMarkHistory(g, bars[0].time, markHistoryEnd(bars), bars.length);
    if (!jump.past) startMarkLive(g);
  }
  if (!loadedOnce) {
    loadedOnce = true;
    restoreLayout().catch((e) => console.warn(LOG, 'restoring the saved chart failed', e));
  }
  if (pendingRange) {
    const r = pendingRange;
    pendingRange = null;
    applyRange(r.ms);
  }
  fitAxisWidth(bars);
  if (jump.next) {
    // Once a price-axis width change above is laid out (the chart library lays out in a microtask): the pane
    // width the jump is fitted to is final then. jump.next stays set until then (see newerBars).
    const j = jump.next;
    Promise.resolve().then(guard(() => {
      if (g !== gen || jump.next !== j) return;
      jump.next = null;
      applyJump(j, 0);
    }));
  }
  scheduleLegend();
}

// Where the mark-price history of a full load ends: a past window's last bar, else now.
function markHistoryEnd(bars) {
  return jump.past ? bars[bars.length - 1].time + minIntervalMs(apiInterval(view.interval)) : Date.now() + 60000;
}

// The price axis grows for long prices (BTC, many decimals); never narrower than 58 px.
function fitAxisWidth(bars) {
  if (!bars.length) return;
  let max = 0;
  for (const b of bars.slice(-300)) max = Math.max(max, Math.abs(b.high));
  const c = document.createElement('canvas').getContext('2d');
  c.font = `10px ${FONT}`;
  const w = Math.ceil(c.measureText(max.toFixed(market.priceDecimals) + '0').width) + 12 + 1;
  const next = Math.max(AXIS_W, w);
  if (next !== axisWidth) {
    axisWidth = next;
    chart.setStyles({ yAxis: { size: axisWidth } });
    if (bar.corner) bar.corner.style.width = `${axisWidth}px`;
    scheduleLegend();
  }
}

// ── Mark price overlay ───────────────────────────────────────────────────────────────────────

function setMarkOverlay(on) {
  if (on === mark.on) return;
  mark.on = on;
  if (on) {
    chart.createIndicator({ name: 'TL_MARK', paneId: PANE_MAIN }, true);
    const bars = series.raw;
    if (bars.length && replay.phase !== 'on') {
      loadMarkHistory(gen, bars[0].time, markHistoryEnd(bars), bars.length);
      if (!jump.past) startMarkLive(gen);
    }
  } else {
    stopMarkLive();
    chart.removeIndicator({ name: 'TL_MARK', paneId: PANE_MAIN });
    if (mark.tagId) chart.removeOverlay({ id: mark.tagId });
    mark.tagId = null;
  }
  scheduleLegend();
}

async function loadMarkHistory(g, fromMs, toMs, count) {
  if (view.interval === '1S') return; // the data source has no 1 s mark klines; the live line fills in from now
  let r;
  try {
    r = await feed.bars({ category: 'linear', symbol: market.symbol, kind: 'mark', resolution: view.interval,
      from: Math.floor(fromMs / 1000), to: Math.ceil(toMs / 1000), countBack: Math.min(MAX_BARS, count) });
  } catch (e) {
    if (!mark.warned) console.info(LOG, 'mark price history unavailable:', (e && e.message) || e);
    mark.warned = true;
    return;
  }
  if (g !== gen || !mark.on) return;
  for (const b of r.bars) if (!(mark.last && b.time === mark.last.time)) mark.map.set(b.time, b.close); // the live bar is fresher
  bumpMark();
}

function startMarkLive(g) {
  stopMarkLive();
  if (!mark.on) return;
  try {
    mark.sub = feed.subscribe({ category: 'linear', symbol: market.symbol, kind: 'mark', resolution: view.interval, onGap: () => onFeedGap(g) }, (bar) => {
      if (g !== gen || !mark.on) return;
      mark.map.set(bar.time, bar.close);
      mark.last = bar;
      bumpMark();
    });
  } catch (e) {
    console.warn(LOG, 'live mark price unavailable:', (e && e.message) || e);
  }
}

function stopMarkLive() {
  if (mark.sub && feed) feed.unsubscribe(mark.sub);
  mark.sub = 0;
}

// Recalculates the mark line (at most once per frame) and moves its axis tag.
function bumpMark() {
  if (mark.rafPending) return;
  mark.rafPending = true;
  requestAnimationFrame(() => {
    mark.rafPending = false;
    if (!mark.on || !chart) return;
    chart.overrideIndicator({ name: 'TL_MARK', paneId: PANE_MAIN, calcParams: [++mark.ver] });
    updateMarkTag();
    scheduleLegend();
  });
}

function markAt(index) {
  const list = chart.getDataList();
  const k = list[index];
  return k ? mark.map.get(k.timestamp) : undefined;
}

function updateMarkTag() {
  if (!mark.on || !chart || jump.past) return; // a past window's last bar is not the live one
  const list = chart.getDataList();
  const last = list[list.length - 1];
  let value = last ? mark.map.get(last.timestamp) : undefined;
  if (value === undefined && mark.last) value = mark.last.close;
  if (!last || value === undefined) return;
  const points = [{ timestamp: last.timestamp, value }];
  if (mark.tagId && chart.getOverlays({ id: mark.tagId }).length) {
    chart.overrideOverlay({ id: mark.tagId, points });
  } else {
    mark.tagId = chart.createOverlay({ name: 'tlAxisTag', groupId: GROUP_SYS, paneId: PANE_MAIN, lock: true, points });
  }
}

// ── Axis labels: stacked price-axis labels, bar-close countdown, drawing time labels ─────────
//
// The chart library draws its last-price label, indicator last values and a selected drawing's axis labels
// each on its own, so they pile up on one another. Those are off (chartStyles; AXIS_LABELS in
// src/draw-tools.js) and one 'tlAxisLabels' overlay per pane draws them all, laid out by layoutLabels
// (src/axis.js): sorted by y and pushed apart, the last price pinned and the others in priority order
// last price > mark price > the selected drawing's prices > indicator values. The crosshair labels stay
// the chart library's own: drawn after the overlays, they are always on top and never move; on the time axis a
// drawing's time label under the crosshair's is hidden.

const LABEL_FONT = 10;
const LABEL_H = 14; // 2 + 10 + 2, as the chart library's own labels
const LABEL_SUB_H = 12; // the countdown line under the last price
const LABEL_GAP = 1;
const TIME_LABEL_PAD = 6;
const PRIORITY = { last: 100, mark: 90, drawing: 70, indicator: 50 };
const axisLbl = {
  tick: 0, // bumps to redraw the label overlays (overrideOverlay with a new extendData)
  offset: 0, // the server's clock minus this computer's (GET /v5/market/time), ms
  timer: 0, // the countdown's timeout
  shown: null, // the countdown text drawn last
  laid: new Map(), // paneId → the labels drawn last (tests, debugging)
  time: [], // the time-axis labels drawn last
};

let measureCtx = null;
function textWidth(text, size = LABEL_FONT) {
  if (!measureCtx) measureCtx = document.createElement('canvas').getContext('2d');
  measureCtx.font = `${size}px ${FONT}`;
  return measureCtx.measureText(String(text)).width;
}

// A failing label must not take the chart's drawing down with it.
function axisFigures(build) {
  try {
    return build() || [];
  } catch (e) {
    console.warn(LOG, 'axis labels failed', e);
    return [];
  }
}

// The drawing whose prices and times the axes show: the one being dragged, else the selected one,
// else the one being placed.
function activeDrawing() {
  for (const id of [draw.movingId, draw.selected, draw.drawingId]) {
    const o = id ? overlayById(id) : null;
    if (o && o.groupId === GROUP_DRAW && o.visible && Array.isArray(o.points) && o.points.length && AXIS_LABELS[o.name]) return o;
  }
  return null;
}

function drawingColor(o) {
  const st = extOf(o).style || {};
  return /^#[0-9a-f]{6}$/i.test(st.color || '') ? st.color : DRAW_COLOR;
}

// The mark price the axis shows: tlAxisTag's point (it follows the newest mark bar).
function markTagValue() {
  const o = mark.on && mark.tagId ? chart.getOverlays({ id: mark.tagId })[0] : null;
  const p = o && o.points && o.points[0];
  return p && Number.isFinite(p.value) ? p.value : NaN;
}

function countdownNow(last) {
  if (!last || replay.phase === 'on' || jump.past) return null;
  return countdownText(view.interval, last.timestamp, Date.now() + axisLbl.offset);
}

// Text of an indicator value on its axis: price-like on the candle pane (percent / log aware).
function indicatorText(yAxis, ind, v, main) {
  if (main) return axisText(yAxis, v);
  if (ind.shouldFormatBigNumber) return axisBigNumber(v);
  return v.toFixed(Number.isInteger(ind.precision) ? Math.min(10, Math.max(0, ind.precision)) : 2);
}

// The last values of a pane's indicators as labels, in their lines' colours.
function indicatorLabels(paneId, yAxis, height, last) {
  const out = [];
  if (!cs.indicatorLabels || !last) return out;
  const main = paneId === PANE_MAIN;
  const c = colors();
  const idx = chart.getDataList().length - 1;
  for (const ind of chart.getIndicators({ paneId })) {
    if (ind.name === 'TL_TAG' || ind.name === 'TL_MARK' || ind.visible === false) continue;
    const r = (ind.result || [])[idx] || {};
    const lines = lineColors(ind);
    // Two of one indicator (MA 20 and MA 200): their labels need ids of their own.
    const tag = chart.getIndicators({ name: ind.name }).length > 1 ? `${ind.name}@${ind.id}` : ind.name;
    let line = 0;
    (ind.figures || []).forEach((f, i) => {
      const v = r[f.key];
      let color = null;
      if (isFx(ind)) color = fxOf(ind).color;
      else if (ind.name === 'TL_VOL') color = f.key === 'sma' ? SMA_TEXT : last.close >= last.open ? c.up : c.down;
      else if (f.type === 'line') color = lines[line++ % lines.length].color;
      else if (f.type === 'bar') color = v >= 0 ? c.up : c.down;
      else if (f.type === 'circle') color = v >= last.close ? c.down : c.up;
      if (!color || typeof v !== 'number' || !Number.isFinite(v)) return;
      const y = yAxis.convertToPixel(v);
      if (!(y >= 0 && y <= height)) return;
      const bg = solidColor(color);
      out.push({ id: `${tag}:${f.key}`, kind: 'indicator', pos: y, size: LABEL_H, priority: PRIORITY.indicator - i * 0.01,
        text: indicatorText(yAxis, ind, v, main), bg, fg: textOn(bg) });
    });
  }
  return out;
}

// Labels of one pane's price axis (before layout) and the selected drawing's band.
function priceAxisLabels(paneId, yAxis, height) {
  const out = [];
  let band = null;
  const list = chart.getDataList();
  const last = list[list.length - 1];
  const c = colors();
  const main = paneId === PANE_MAIN;
  if (main && last && cs.lastPriceLabel && !seriesHidden && !jump.past) {
    const sub = cs.countdown ? countdownNow(last) : null;
    const bg = last.close >= last.open ? c.up : c.down;
    out.push({ id: 'last', kind: 'last', pos: yAxis.convertToNicePixel(last.close), size: sub ? LABEL_H + LABEL_SUB_H : LABEL_H, lead: LABEL_H / 2,
      priority: PRIORITY.last, pinned: true, text: axisText(yAxis, last.close), sub, bg, fg: '#ffffff' });
  }
  if (main && mark.on && cs.markPriceLabel && !jump.past) {
    const v = markTagValue();
    const y = Number.isFinite(v) ? yAxis.convertToPixel(v) : NaN;
    if (y >= 0 && y <= height) out.push({ id: 'mark', kind: 'mark', pos: y, size: LABEL_H, priority: PRIORITY.mark, text: axisText(yAxis, v), bg: c.bg, fg: MARK, border: MARK });
  }
  const o = activeDrawing();
  if (o && (o.paneId || PANE_MAIN) === paneId && AXIS_LABELS[o.name].y) {
    const color = drawingColor(o);
    const ys = [];
    o.points.forEach((p, i) => {
      if (!Number.isFinite(p.value)) return;
      const y = yAxis.convertToPixel(p.value);
      ys.push(y);
      if (y >= 0 && y <= height) out.push({ id: `p${i}`, kind: 'drawing', pos: y, size: LABEL_H, priority: PRIORITY.drawing - i * 0.01, text: main ? axisText(yAxis, p.value) : indicatorText(yAxis, { precision: market.volumeDecimals, shouldFormatBigNumber: true }, p.value, false), bg: color, fg: textOn(color) });
    });
    if (ys.length > 1) band = { from: Math.max(0, Math.min(...ys)), to: Math.min(height, Math.max(...ys)), color: rgba(color, 0.12) };
  }
  return { labels: out.concat(indicatorLabels(paneId, yAxis, height, last)), band };
}

const labelText = (fg) => ({ style: 'fill', color: fg, size: LABEL_FONT, family: FONT, weight: 'normal', backgroundColor: 'transparent', borderSize: 0,
  borderColor: 'transparent', borderStyle: 'solid', borderDashedValue: [2, 2], borderRadius: 0, paddingLeft: 0, paddingRight: 0, paddingTop: 0, paddingBottom: 0 });
const labelRect = (bg, border) => ({ style: border ? 'stroke_fill' : 'fill', color: bg, borderColor: border || bg, borderSize: border ? 1 : 0, borderStyle: 'solid',
  borderDashedValue: [2, 2], borderRadius: 2 });

function priceAxisFigures(paneId, bounding, yAxis) {
  if (!chart || !yAxis) return [];
  const H = bounding.height;
  const W = bounding.width;
  const { labels, band } = priceAxisLabels(paneId, yAxis, H);
  const laid = layoutLabels(labels, { min: 0, max: H, gap: LABEL_GAP });
  axisLbl.laid.set(paneId, laid.map((l, i) => ({ id: l.id, kind: l.kind, text: l.text, sub: l.sub || null, want: labels[i].pos, pos: l.pos, start: l.start,
    size: l.size, hidden: l.hidden, moved: l.moved, bg: l.bg })));
  if (paneId === PANE_MAIN) {
    const lastLbl = laid.find((l) => l.id === 'last');
    axisLbl.shown = lastLbl && !lastLbl.hidden ? lastLbl.sub || null : null;
  }
  const fromZero = typeof yAxis.isFromZero === 'function' ? yAxis.isFromZero() : true;
  const tx = fromZero ? 7 : W - 7; // where the tick texts start (6 px margin + the 1 px axis line)
  const align = fromZero ? 'left' : 'right';
  const figs = [];
  if (band && band.to > band.from) figs.push({ type: 'rect', ignoreEvent: true, attrs: { x: 0, y: band.from, width: W, height: band.to - band.from }, styles: labelRect(band.color) });
  for (const l of laid) {
    if (l.hidden) continue;
    figs.push({ type: 'rect', ignoreEvent: true, attrs: { x: 0, y: l.start, width: W, height: l.size }, styles: labelRect(l.bg, l.border) });
    figs.push({ type: 'text', ignoreEvent: true, attrs: { x: tx, y: l.start + LABEL_H / 2, text: l.text, align, baseline: 'middle' }, styles: labelText(l.fg) });
    if (l.sub) figs.push({ type: 'text', ignoreEvent: true, attrs: { x: tx, y: l.start + LABEL_H + LABEL_SUB_H / 2 - 1, text: l.sub, align, baseline: 'middle' }, styles: labelText(l.fg) });
  }
  return figs;
}

// Where the chart library draws the crosshair's time label ([left, right] on the time axis), or null.
function crosshairTimeSpan(width) {
  const st = chart && typeof chart.getChartStore === 'function' ? chart.getChartStore() : null;
  const cr = st && typeof st.getCrosshair === 'function' ? st.getCrosshair() : null;
  if (!cr || typeof cr.paneId !== 'string' || !Number.isFinite(cr.timestamp) || !Number.isFinite(cr.realX)) return null;
  const w = textWidth(formatDate({ timestamp: cr.timestamp, type: 'crosshair' })) + 2 * TIME_LABEL_PAD;
  let from = cr.realX - w / 2;
  if (from < 0) from = 0;
  else if (cr.realX + w / 2 > width) from = width - w;
  return [from - 2, from + w + 2];
}

// The selected drawing's times on the time axis (and the band between them), pushed apart; one under
// the crosshair's label is hidden (the crosshair wins).
function timeAxisFigures(bounding, xAxis) {
  axisLbl.time = [];
  const o = activeDrawing();
  if (!o || !xAxis || !cs.drawingTimeLabels || !AXIS_LABELS[o.name].x) return [];
  const W = bounding.width;
  const color = drawingColor(o);
  const seen = new Set();
  const labels = [];
  const xs = [];
  o.points.forEach((p, i) => {
    if (!Number.isFinite(p.timestamp)) return;
    const x = xAxis.convertTimestampToPixel(p.timestamp);
    if (!Number.isFinite(x)) return;
    xs.push(x);
    const text = formatDate({ timestamp: p.timestamp, type: 'crosshair' });
    if (seen.has(text) || x < 0 || x > W) return; // e.g. a position's target and stop share their time
    seen.add(text);
    labels.push({ id: `t${i}`, pos: x, size: Math.ceil(textWidth(text)) + 2 * TIME_LABEL_PAD, priority: -i, text });
  });
  const cross = crosshairTimeSpan(W);
  const laid = layoutLabels(labels, { min: 0, max: W, gap: 2, blockers: cross ? [cross] : [] });
  axisLbl.time = laid.map((l, i) => ({ id: l.id, text: l.text, want: labels[i].pos, start: l.start, size: l.size, hidden: l.hidden, cross }));
  const figs = [];
  if (xs.length > 1) {
    const from = Math.max(0, Math.min(...xs));
    const to = Math.min(W, Math.max(...xs));
    if (to > from) figs.push({ type: 'rect', ignoreEvent: true, attrs: { x: from, y: 0, width: to - from, height: bounding.height }, styles: labelRect(rgba(color, 0.12)) });
  }
  const fg = textOn(color);
  for (const l of laid) {
    if (l.hidden) continue;
    figs.push({ type: 'rect', ignoreEvent: true, attrs: { x: l.start, y: 0, width: l.size, height: LABEL_H }, styles: labelRect(color) });
    figs.push({ type: 'text', ignoreEvent: true, attrs: { x: l.start + l.size / 2, y: LABEL_H / 2, text: l.text, align: 'center', baseline: 'middle' }, styles: labelText(fg) });
  }
  return figs;
}

// One tlAxisLabels overlay on every pane (indicator panes come and go); the axis widgets are marked
// for the CSS (their resize cursors win over the drawing cursors).
function syncAxisOverlays() {
  if (!chart) return;
  const panes = chart.getPaneOptions().map((p) => p.id).filter((id) => id !== PANE_XAXIS);
  const have = new Set();
  for (const o of chart.getOverlays({ groupId: GROUP_AXIS })) {
    if (!panes.includes(o.paneId) || have.has(o.paneId)) chart.removeOverlay({ id: o.id });
    else have.add(o.paneId);
  }
  for (const id of panes) {
    if (!have.has(id)) chart.createOverlay({ name: 'tlAxisLabels', groupId: GROUP_AXIS, paneId: id, lock: true, points: [{ timestamp: 0, value: 0 }] });
    const y = chart.getDom(id, 'yAxis');
    if (y && y.dataset.tlAxis !== 'y') y.dataset.tlAxis = 'y';
  }
  const x = chart.getDom(PANE_XAXIS, 'main');
  if (x && x.dataset.tlAxis !== 'x') x.dataset.tlAxis = 'x';
}

// Redraws the labels (the overlay layer only: no candles are redrawn). paneId: that pane's alone.
function bumpAxis(paneId) {
  if (!chart) return;
  chart.overrideOverlay(Object.assign({ groupId: GROUP_AXIS, extendData: ++axisLbl.tick }, paneId ? { paneId } : {}));
}

// ── Bar-close countdown: a timeout at each second of the server's clock, while the page is visible ──

function countdownWanted() {
  return !!chart && document.visibilityState !== 'hidden' && cs.countdown && cs.lastPriceLabel && view.interval !== '1S' && replay.phase !== 'on' && !jump.past;
}

function syncCountdown() {
  if (!countdownWanted()) {
    clearTimeout(axisLbl.timer);
    axisLbl.timer = 0;
    if (axisLbl.shown && document.visibilityState !== 'hidden') bumpAxis(PANE_MAIN); // take a shown countdown away
    return;
  }
  if (!axisLbl.timer) scheduleCountdown();
}

function scheduleCountdown() {
  const now = Date.now() + axisLbl.offset;
  axisLbl.timer = setTimeout(guard(countdownTick), 1000 - (((now % 1000) + 1000) % 1000) + 15);
}

// Redraws only when the text changes ("3d 04h" changes once an hour).
function countdownTick() {
  axisLbl.timer = 0;
  if (!countdownWanted()) return;
  const list = chart.getDataList();
  const text = countdownNow(list[list.length - 1]);
  if (text !== axisLbl.shown) bumpAxis(PANE_MAIN);
  scheduleCountdown();
}

// The server's clock, once per page: the countdown is to the server's bar close, not this computer's.
async function loadServerTime() {
  try {
    const sentAt = Date.now();
    const json = await getJson('/v5/market/time', {});
    axisLbl.offset = serverOffset(json, sentAt, Date.now());
    if (axisLbl.timer) {
      clearTimeout(axisLbl.timer);
      scheduleCountdown();
    }
  } catch (e) {
    console.info(LOG, 'server time unavailable, the countdown uses this computer’s clock:', (e && e.message) || e);
  }
}

// ── Legend ───────────────────────────────────────────────────────────────────────────────────

let hoverIndex = null;
let legendPending = false;
let legendCollapsed = false;

function scheduleLegend() {
  if (legendPending) return;
  legendPending = true;
  requestAnimationFrame(() => {
    legendPending = false;
    try {
      syncAxisOverlays(); // indicator panes may have come or gone
      syncRightMargin();
      renderLegend();
      syncToLatest();
    } catch (e) {
      console.warn(LOG, 'legend failed', e);
    }
  });
}

function fmtPrice(v) {
  return Number.isFinite(v) ? v.toFixed(market.priceDecimals) : '—';
}

// The line colours an indicator draws with, in the order of its line figures: its own styles (ours,
// or set in its settings dialog), else the chart's.
function lineColors(ind) {
  const own = ind && ind.styles && Array.isArray(ind.styles.lines) ? ind.styles.lines.filter((l) => l && typeof l.color === 'string') : [];
  return own.length ? own : chart.getStyles().indicator.lines;
}

function indicatorValues(ind, idx) {
  const lines = lineColors(ind);
  const r = ind.result[idx] || {};
  const close = (chart.getDataList()[idx] || {}).close;
  const out = [];
  let line = 0;
  for (const f of ind.figures || []) {
    const v = r[f.key];
    let color = lines[0].color;
    if (isFx(ind)) color = fxOf(ind).color;
    else if (f.type === 'line') color = lines[line++ % lines.length].color;
    else if (f.type === 'bar') color = v >= 0 ? colors().up : colors().down;
    else if (f.type === 'circle') color = v >= close ? colors().down : colors().up;
    else if (!f.title) continue;
    const text = v === undefined || v === null || !Number.isFinite(v) ? '—' : ind.shouldFormatBigNumber ? compact(v) : v.toFixed(ind.precision);
    out.push({ cls: 'lg-v', text, color });
  }
  return out;
}

// The legend as data: panes → rows → parts ({ cls, text, color }). Rendered by renderLegend, which
// only rebuilds the DOM when the structure changes and otherwise updates texts and colours in place
// (so hover and clicks on its buttons survive the live updates).
function legendModel() {
  const list = chart.getDataList();
  const lastIdx = list.length - 1;
  // Not hovering: the last bar, or in a past window (whose last bar is neither shown nor the price) the last one in view.
  const rest = jump.past ? Math.max(0, Math.min(lastIdx, chart.getVisibleRange().to - 1)) : lastIdx;
  const idx = hoverIndex !== null && hoverIndex >= 0 && hoverIndex <= lastIdx ? hoverIndex : rest;
  const k = list[idx];
  const panes = new Map(); // paneId → rows
  const rowsOf = (id) => (panes.has(id) ? panes.get(id) : panes.set(id, []).get(id));
  const part = (cls, text, color) => ({ cls, text, color: color || '' });

  // Row 1: "SOLUSDT Perpetual · 30  O… H… L… C… −0.050 (−0.05%)" (items per the status-line settings)
  const c = colors();
  const title = cs.legendTitle ? [part('lg-title', seriesLabel()), part('lg-dot', '·'), part('lg-title', view.interval)] : [];
  const vals = [];
  if (k) {
    const prev = list[idx - 1];
    const color = k.close >= k.open ? c.up : c.down;
    if (cs.legendOhlc) for (const [letter, v] of [['O', k.open], ['H', k.high], ['L', k.low], ['C', k.close]]) vals.push(part('lg-k', letter), part('lg-v', fmtPrice(v), color));
    const base = prev ? prev.close : k.open;
    const chg = k.close - base;
    const pct = base ? (chg / base) * 100 : 0;
    if (cs.legendChange) vals.push(part('lg-v', `${signed(chg, market.priceDecimals)} (${signed(pct, 2)}%)`, color));
  }
  if (title.length || vals.length) rowsOf(PANE_MAIN).push({ key: 'main', title, vals, hidden: seriesHidden });
  if (replay.phase === 'on') {
    const r = replay.full[replay.idx];
    rowsOf(PANE_MAIN).push({ key: 'replay', title: [part('lg-title', 'Replay')], vals: [part('lg-v', r ? formatDate({ timestamp: r.time, type: 'crosshair' }) : '—', '#ff9c2f')] });
  }

  // Row 2: ".MSOLUSDT 94.481" (mark overlay)
  if (mark.on) {
    const v = k ? markAt(idx) : undefined;
    rowsOf(PANE_MAIN).push({ key: 'mark', title: [part('lg-title', `.M${market.symbol}`)], vals: [part('lg-v', v === undefined ? '—' : fmtPrice(v), MARK)] });
  }

  for (const ind of chart.getIndicators()) {
    if (ind.name === 'TL_MARK' || ind.name === 'TL_TAG') continue;
    if (ind.name === 'TL_VOL') {
      if (!cs.legendVolume) continue;
      const r = ind.result[idx] || {};
      rowsOf(ind.paneId).push({ key: 'volume', title: [part('lg-title', `Volume SMA ${ind.calcParams[0]}`)], vals: [
        part('lg-v', r.volume === undefined ? '—' : compact(r.volume), k && k.close < k.open ? c.down : c.up),
        part('lg-v', r.sma === undefined ? '—' : compact(r.sma), SMA_TEXT),
      ] });
      continue;
    }
    if (!cs.legendIndicators) continue;
    const hidden = ind.visible === false;
    if (isFx(ind)) {
      rowsOf(ind.paneId).push({ key: 'indicator', id: ind.id, name: ind.name, paneId: ind.paneId, label: fxOf(ind).label, fx: true, hidden,
        title: [part('lg-title', fxOf(ind).label)], vals: indicatorValues(ind, idx) });
      continue;
    }
    if (!INDICATOR_NAMES.has(ind.name)) continue;
    rowsOf(ind.paneId).push({ key: 'indicator', id: ind.id, name: ind.name, paneId: ind.paneId, label: ind.shortName, hidden,
      main: ind.paneId === PANE_MAIN, title: [part('lg-title', indicatorTitle(ind))], vals: indicatorValues(ind, idx) });
  }
  return panes;
}

// "MA 5 10 30 60", "BOLL 20 2", "Supertrend 10 3".
function indicatorTitle(ind) {
  const params = (ind.calcParams || []).filter((p) => typeof p === 'number').join(' ');
  return params ? `${ind.shortName} ${params}` : ind.shortName;
}

let legendSig = '';

function renderLegend() {
  if (!chart) return;
  const panes = legendModel();
  const layout = [];
  for (const [paneId, rows] of panes) {
    const b = chart.getSize(paneId, 'main');
    if (!b || b.height <= 0) continue;
    const collapsible = paneId === PANE_MAIN && rows.length > 1;
    layout.push({ paneId, top: b.top + 4, left: b.left + 4, collapsible, rows: collapsible && legendCollapsed ? rows.slice(0, 1) : rows });
  }
  const sig = JSON.stringify(layout.map((p) => [p.paneId, p.collapsible, legendCollapsed, p.rows.map((r) => [r.key, r.id || r.name || '', !!r.hidden, r.title.length, r.vals.length])]));
  if (sig !== legendSig) {
    legendSig = sig;
    ui.legend.replaceChildren(...layout.map(buildLegendPane));
    placeFavs(); // it sits under the legend rows
  }
  // In place: pane positions, texts and colours.
  const boxes = ui.legend.children;
  layout.forEach((p, i) => {
    const box = boxes[i];
    if (!box) return;
    const top = `${p.top}px`;
    const left = `${p.left}px`;
    if (box.style.top !== top) box.style.top = top;
    if (box.style.left !== left) box.style.left = left;
    const rowEls = box.querySelectorAll(':scope > .lg-row');
    p.rows.forEach((row, j) => {
      const spans = rowEls[j] ? rowEls[j].querySelectorAll('[data-part]') : [];
      [...row.title, ...row.vals].forEach((pt, n) => {
        const sp = spans[n];
        if (!sp) return;
        if (sp.textContent !== pt.text) sp.textContent = pt.text;
        if (sp.style.color !== pt.color) sp.style.color = pt.color;
      });
    });
  });
}

function buildLegendPane(p) {
  const box = el('div', { class: 'lg-pane', 'data-pane': p.paneId });
  const sp = (pt) => el('span', { class: pt.cls, 'data-part': '' });
  const btn = (act, title, html, onclick) => el('button', { type: 'button', class: 'lg-b', 'data-act': act, title, 'aria-label': title, html, onclick });
  for (const row of p.rows) {
    const r = el('div', { class: 'lg-row' + (row.hidden ? ' is-hidden' : ''), 'data-row': row.key, 'data-name': row.name || null, 'data-id': row.id || null });
    const titles = row.title.map(sp);
    if (row.key === 'indicator' && !row.fx) {
      // The title and its parameters open the settings on the Inputs tab (inline parameter editing).
      for (const t of titles) {
        t.classList.add('lg-edit');
        t.title = `${row.label} inputs`;
        t.addEventListener('click', guard(() => openIndicatorSettings(row.id, 'inputs')));
      }
    }
    r.append(...titles);
    const vals = el('span', { class: 'lg-vals' });
    // OHLC letters and their values are pairs, the rest single values.
    for (let i = 0; i < row.vals.length; i++) {
      const pt = row.vals[i];
      if (pt.cls === 'lg-k' && row.vals[i + 1]) {
        vals.append(el('span', {}, [sp(pt), sp(row.vals[i + 1])]));
        i++;
      } else {
        vals.append(sp(pt));
      }
    }
    if (row.vals.length) r.append(vals);
    if (row.key === 'main') {
      // Shown on hover: hide the candles, the chart settings.
      r.append(el('span', { class: 'lg-btns' }, [
        btn('eye', row.hidden ? 'Show the series' : 'Hide the series', row.hidden ? BAR.eyeOff : BAR.eye, () => setSeriesHidden(!seriesHidden)),
        btn('settings', 'Chart settings', BAR.gear, () => openSettingsDialog('symbol')),
      ]));
    }
    if (row.key === 'indicator') {
      const btns = el('span', { class: 'lg-btns' }, [btn('eye', row.hidden ? `Show ${row.label}` : `Hide ${row.label}`, row.hidden ? BAR.eyeOff : BAR.eye, () => toggleIndicatorVisible(row.id))]);
      if (!row.fx) {
        btns.append(btn('settings', `${row.label} settings`, BAR.gear, () => openIndicatorSettings(row.id, 'inputs')),
          btn('more', 'More', BAR.dots, (e) => {
            const b = e.currentTarget.getBoundingClientRect();
            openMenuAt(b.left, b.bottom + 4, indicatorMenuItems(row.id), { id: 'ind-menu' });
          }));
      }
      btns.append(el('button', { type: 'button', class: 'lg-x', title: `Remove ${row.label}`, 'aria-label': `Remove ${row.label}`, html: BAR.close,
        onclick: () => removeIndicatorById(row.id) }));
      r.append(btns);
    }
    box.append(r);
  }
  if (p.collapsible) {
    box.append(el('button', { type: 'button', class: 'lg-toggle', title: legendCollapsed ? 'Show legend' : 'Hide legend',
      html: legendCollapsed ? BAR.expand : BAR.collapse, onclick: () => { legendCollapsed = !legendCollapsed; scheduleLegend(); } }));
  }
  return box;
}

// ── Indicators ───────────────────────────────────────────────────────────────────────────────
//
// A user indicator is a chart library indicator of the catalog (src/indicators.js), on the price pane or
// a pane of its own, identified by its chart library id (several of one name may be on the chart). Its
// settings dialog changes its parameters (calcParams), the colour, width and visibility of each figure
// and its precision; these are kept in its extendData.bcs ({ styles: { [figure key]: { color, width,
// hidden } }, precision }) and saved with the layout (see indicatorEntry). A hidden figure is left out of
// the indicator's figures (so neither its plot, its legend value nor its axis label shows); the full
// list is kept in indFigs.

const indFigs = new Map(); // indicator id → all its figures (also the hidden ones)

function userIndicators() {
  return chart.getIndicators().filter((i) => INDICATOR_NAMES.has(i.name)).map(indicatorEntry);
}

// The saved form of an indicator: { name, main, calcParams } (as 1.2.0 saved it), plus visible: false,
// styles and precision when they are not the defaults.
function indicatorEntry(i) {
  const out = { name: i.name, main: i.paneId === PANE_MAIN, calcParams: (i.calcParams || []).filter((p) => Number.isFinite(p)) };
  if (i.visible === false) out.visible = false;
  const m = indMeta(i);
  const keys = new Set(allFigures(i).map((f) => f.key));
  const styles = {};
  for (const [k, v] of Object.entries(m.styles || {})) if (keys.has(k) && v && Object.keys(v).length) styles[k] = Object.assign({}, v);
  if (Object.keys(styles).length) out.styles = styles;
  if (Number.isInteger(m.precision)) out.precision = m.precision;
  return out;
}

function hasIndicator(name) {
  return chart.getIndicators({ name }).length > 0;
}

function indById(id) {
  return (id && chart.getIndicators({ id })[0]) || null;
}

function userIndicatorCount() {
  return chart.getIndicators().filter((i) => INDICATOR_NAMES.has(i.name)).length;
}

// Indicator parameters from storage or a template: up to 10 finite numbers, else the defaults.
function validParams(p) {
  return Array.isArray(p) && p.length && p.length <= 10 && p.every((x) => typeof x === 'number' && Number.isFinite(x) && Math.abs(x) <= 1e4) ? p : null;
}

// Per-figure styles from storage: { key: { color '#rrggbb', width 1–4, hidden true } }.
function validFigureStyles(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const out = {};
  for (const [k, s] of Object.entries(v).slice(0, 16)) {
    if (!/^[A-Za-z0-9_]{1,24}$/.test(k) || !s || typeof s !== 'object') continue;
    const o = {};
    if (typeof s.color === 'string' && /^#[0-9a-f]{6}$/i.test(s.color)) o.color = s.color.toLowerCase();
    if (Number.isInteger(s.width) && s.width >= 1 && s.width <= 4) o.width = s.width;
    if (s.hidden === true) o.hidden = true;
    if (Object.keys(o).length) out[k] = o;
  }
  return Object.keys(out).length ? out : null;
}

function validPrecision(v) {
  return Number.isInteger(v) && v >= 0 && v <= 10 ? v : null;
}

function indMeta(ind) {
  const e = ind && ind.extendData;
  const m = e && typeof e === 'object' && e.bcs && typeof e.bcs === 'object' ? e.bcs : null;
  return { styles: (m && m.styles) || {}, precision: m && Number.isInteger(m.precision) ? m.precision : null, defPrecision: m ? m.defPrecision : undefined };
}

function allFigures(ind) {
  return indFigs.get(ind.id) || ind.figures || [];
}

// "MA5: " → "MA5"; a figure without a title by its key.
function figureLabel(f) {
  const t = String(f.title || '').replace(/[:：]\s*$/, '').trim();
  return t || String(f.key).toUpperCase();
}

// Every figure of an indicator as it looks: { key, type, label, color, width, hidden } (colour and width
// of lines only; bars and circles keep their up / down colours).
function figureLooks(ind) {
  const d = INDICATOR_BY_NAME.get(ind.name);
  const own = indMeta(ind).styles;
  const chartLines = chart.getStyles().indicator.lines;
  let line = 0;
  return allFigures(ind).map((f) => {
    const o = own[f.key] || {};
    const out = { key: f.key, type: f.type || 'line', label: figureLabel(f), hidden: o.hidden === true, color: null, width: null };
    if (out.type === 'line') {
      const cat = d && d.custom ? (d.figures.find((x) => x.key === f.key) || {}).color : null;
      out.color = o.color || cat || chartLines[line % chartLines.length].color;
      out.width = o.width || 1;
      line++;
    }
    return out;
  });
}

// Pushes an indicator's looks (extendData.bcs) to the chart library: the figures that are not hidden, their
// line styles in order, the precision. extendData is replaced (a new object) so the chart redraws.
function applyIndicatorLooks(id, meta) {
  const ind = indById(id);
  if (!ind) return;
  const m = Object.assign({}, indMeta(ind), meta || {});
  const bcs = { styles: m.styles || {}, precision: Number.isInteger(m.precision) ? m.precision : null, defPrecision: m.defPrecision };
  // figureLooks reads extendData: give it the new meta first.
  chart.overrideIndicator({ id, extendData: { bcs } });
  const cur = indById(id);
  const looks = figureLooks(cur);
  const figures = allFigures(cur).filter((f, i) => !looks[i].hidden);
  const lines = looks.filter((l) => l.type === 'line' && !l.hidden).map((l) => lineStyle(l.color, l.width));
  const opts = { id, figures, extendData: { bcs } };
  if (lines.length) opts.styles = { lines };
  if (bcs.precision !== null) opts.precision = bcs.precision;
  else if (Number.isInteger(bcs.defPrecision) && cur.precision !== bcs.defPrecision) opts.precision = bcs.defPrecision;
  chart.overrideIndicator(opts);
}

function freePaneId(name) {
  const used = new Set(chart.getPaneOptions().map((o) => o.id));
  if (!used.has(`tl_ind_${name}`)) return `tl_ind_${name}`;
  for (let k = 2; k < 100; k++) if (!used.has(`tl_ind_${name}_${k}`)) return `tl_ind_${name}_${k}`;
  return `tl_ind_${name}_${Date.now().toString(36)}`;
}

// Adds an indicator; returns its id (null when it could not be added). opts: save, calcParams, main
// (only an indicator of the price pane may go to a pane of its own and back), visible, styles,
// precision (as stored: validated here).
function addIndicator(name, opts = {}) {
  const d = INDICATOR_BY_NAME.get(name);
  if (!d) return null;
  if (userIndicatorCount() >= MAX_USER_INDICATORS) {
    notify(`At most ${MAX_USER_INDICATORS} indicators per chart: remove some first`);
    return null;
  }
  const { save = true, calcParams = null, main = null, visible = true, styles = null, precision = null } = opts;
  let params = validParams(calcParams);
  if (params && !d.repeat && params.length !== d.params.length) params = null; // saved by something else
  const onMain = d.main ? main !== false : false;
  const create = { name };
  if (params) create.calcParams = params.slice();
  if (visible === false) create.visible = false;
  let id;
  if (onMain) {
    id = chart.createIndicator(Object.assign({ paneId: PANE_MAIN }, create), true);
  } else {
    const paneId = freePaneId(name);
    id = chart.createIndicator(Object.assign({ paneId }, create));
    if (id) chart.setPaneOptions({ id: paneId, height: SUB_PANE_H, minHeight: 40 });
  }
  if (typeof id !== 'string') return null;
  const ind = indById(id);
  if (ind) {
    indFigs.set(id, (ind.figures || []).slice());
    const bcs = { styles: validFigureStyles(styles) || {}, precision: validPrecision(precision), defPrecision: ind.precision };
    if (Object.keys(bcs.styles).length || bcs.precision !== null) applyIndicatorLooks(id, bcs);
    else chart.overrideIndicator({ id, extendData: { bcs } });
  }
  if (save) saveLayoutSoon();
  scheduleLegend();
  return id;
}

// An indicator from storage or a template ({ name, main, calcParams, visible, styles, precision }).
function addIndicatorEntry(i, save = true) {
  if (!i || typeof i !== 'object' || !INDICATOR_NAMES.has(i.name)) return null;
  return addIndicator(i.name, { save, calcParams: i.calcParams, main: typeof i.main === 'boolean' ? i.main : null, visible: i.visible !== false, styles: i.styles, precision: i.precision });
}

function removeIndicatorById(id) {
  const ind = indById(id);
  if (!ind) return;
  if (dlg && dlg.id === 'indicator' && dlg.indicatorId === id) closeDialog();
  chart.removeIndicator({ id });
  indFigs.delete(id);
  saveLayoutSoon();
  scheduleLegend();
}

// The legend's eye (formulas too).
function toggleIndicatorVisible(id) {
  const ind = indById(id);
  if (!ind) return;
  chart.overrideIndicator({ id, visible: ind.visible === false });
  saveLayoutSoon();
  scheduleLegend();
  bumpAxis();
}

// New parameters (validated by the caller): the chart library recalculates; indicators with one line per
// parameter (MA 5 10 30 60) get their figures again, and the hidden ones are left out again.
function setIndicatorParams(id, params) {
  const ind = indById(id);
  if (!ind) return;
  chart.overrideIndicator({ id, calcParams: params.slice() });
  const cur = indById(id);
  if (cur && typeof cur.regenerateFigures === 'function') indFigs.set(id, (cur.figures || []).slice());
  applyIndicatorLooks(id);
  saveLayoutSoon();
  scheduleLegend();
}

// One figure's look: patch { color, width, hidden } (null resets that figure).
function setFigureLook(id, key, patch) {
  const ind = indById(id);
  if (!ind) return;
  const styles = Object.assign({}, indMeta(ind).styles);
  styles[key] = patch === null ? {} : Object.assign({}, styles[key] || {}, patch);
  if (styles[key].hidden === false) delete styles[key].hidden;
  applyIndicatorLooks(id, { styles });
  saveLayoutSoon();
  scheduleLegend();
  bumpAxis();
}

// Price pane ↔ a pane of its own (indicators of the price pane only): the same indicator again there.
function moveIndicator(id, toMain) {
  const ind = indById(id);
  if (!ind) return null;
  const entry = Object.assign(indicatorEntry(ind), { main: toMain });
  chart.removeIndicator({ id });
  indFigs.delete(id);
  const nid = addIndicatorEntry(entry, true);
  return nid;
}

function indicatorMenuItems(id) {
  const ind = indById(id);
  if (!ind) return [];
  const d = INDICATOR_BY_NAME.get(ind.name) || {};
  const items = [
    { label: 'Settings…', run: () => openIndicatorSettings(id, 'inputs') },
    { label: ind.visible === false ? 'Show' : 'Hide', run: () => toggleIndicatorVisible(id) },
  ];
  if (d.main) items.push(ind.paneId === PANE_MAIN ? { label: 'Move to new pane', run: () => moveIndicator(id, false) } : { label: 'Move to price pane', run: () => moveIndicator(id, true) });
  items.push('-', { label: 'Remove', run: () => removeIndicatorById(id) });
  return items;
}

// ── Indicators dialog: search, categories, favourites, keyboard ──

function favIndicators() {
  return (cs.favIndicators || []).filter((n) => INDICATOR_NAMES.has(n));
}

function toggleFavIndicator(name) {
  const favs = cs.favIndicators || [];
  patchChartSettings({ favIndicators: favs.includes(name) ? favs.filter((n) => n !== name) : favs.concat(name) });
}

function openIndicatorsDialog(startCat = 'all') {
  let cat = startCat;
  let active = 0;
  let shown = []; // the rows' entries: catalog entries or { fx: true, ... }
  let repaint = null;
  openDialog('indicators', 'Indicators', (body) => {
    body.classList.add('ind-body');
    const search = el('input', { type: 'text', class: 'txt ind-search', placeholder: 'Search', 'aria-label': 'Search indicators', autocomplete: 'off', spellcheck: 'false' });
    const nav = el('div', { class: 'ind-cats', role: 'tablist', 'aria-label': 'Categories' });
    const list = el('div', { class: 'ind-list', role: 'listbox', 'aria-label': 'Indicators' });
    const fxRows = () => [
      { fx: true, key: 'new', short: 'New custom formula…', full: 'Plot your own formula of open, high, low, close and volume' },
      ...chart.getIndicators().filter(isFx).map((i) => ({ fx: true, key: i.id, short: fxOf(i).label, full: fxOf(i).formula, on: true })),
    ];
    const pool = () => {
      if (cat === 'fav') return favIndicators().map((n) => INDICATOR_BY_NAME.get(n));
      if (cat === 'fx') return [];
      return cat === 'all' ? INDICATORS : INDICATORS.filter((d) => d.cat === cat);
    };
    const setActive = (i) => {
      active = Math.max(0, Math.min(shown.length - 1, i));
      list.querySelectorAll('.ind-row').forEach((r, n) => {
        r.classList.toggle('is-active', n === active);
        r.setAttribute('aria-selected', String(n === active));
      });
      const r = list.querySelectorAll('.ind-row')[active];
      if (r && typeof r.scrollIntoView === 'function') r.scrollIntoView({ block: 'nearest' });
    };
    const pick = (entry) => {
      if (!entry) return;
      if (entry.fx) {
        if (entry.key === 'new') {
          closeDialog();
          openFormulaDialog();
        }
        return;
      }
      addIndicator(entry.name);
      paint(false);
    };
    const paint = (resetActive = true) => {
      const q = search.value.trim();
      if (q && cat !== 'all' && cat !== 'fav') cat = 'all'; // typing searches every indicator
      nav.replaceChildren(...CATEGORIES.map(([k, l]) => el('button', { type: 'button', class: 'ind-cat' + (k === cat ? ' is-on' : ''), role: 'tab', 'aria-selected': String(k === cat), 'data-cat': k, text: l,
        onclick: () => { cat = k; if (k === 'fx') search.value = ''; paint(); search.focus(); } })));
      shown = cat === 'fx' ? fxRows() : q ? searchIndicators(q, pool()) : pool().slice();
      if (resetActive) active = 0;
      const favs = new Set(favIndicators());
      const rowsEls = shown.map((d, n) => {
        if (d.fx) {
          return el('div', { class: 'ind-row fx', role: 'option', 'data-fx': d.key, onclick: () => pick(d) }, [
            el('span', { class: 'ind-chk', html: d.on ? BAR.check : '' }),
            el('span', { class: 'ind-short', text: d.short }),
            el('span', { class: 'ind-full', text: d.full }),
          ]);
        }
        const on = hasIndicator(d.name);
        const fav = favs.has(d.name);
        return el('div', { class: 'ind-row' + (on ? ' is-on' : ''), role: 'option', 'data-name': d.name, title: `Add ${d.full}`, onclick: (e) => { if (!e.target.closest('.star')) { active = n; pick(d); } } }, [
          el('button', { type: 'button', class: 'star' + (fav ? ' is-on' : ''), title: fav ? 'Remove from favourites' : 'Add to favourites', 'aria-label': `Favourite ${d.short}`,
            html: fav ? TOOL_ICONS.starOn : TOOL_ICONS.star, onclick: () => { toggleFavIndicator(d.name); setTimeout(guard(() => paint(false)), 0); } }),
          el('span', { class: 'ind-chk', title: on ? 'On the chart' : null, html: on ? BAR.check : '' }),
          el('span', { class: 'ind-short', text: d.short }),
          el('span', { class: 'ind-full', text: d.full }),
          el('span', { class: 'ind-where', text: d.main ? 'price pane' : 'own pane' }),
        ]);
      });
      if (!rowsEls.length) rowsEls.push(el('div', { class: 'pop-empty', text: cat === 'fav' && !q ? 'Star indicators to keep them here' : 'No indicators match' }));
      list.replaceChildren(...rowsEls);
      setActive(active);
    };
    search.addEventListener('input', guard(() => paint()));
    search.addEventListener('keydown', guard((e) => {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        setActive(active + (e.key === 'ArrowDown' ? 1 : -1));
      } else if (e.key === 'Enter') {
        e.preventDefault();
        pick(shown[active]);
      }
    }));
    body.append(search, el('div', { class: 'ind-main' }, [nav, list]));
    paint();
    repaint = () => paint(false);
  }, { cls: 'ind' });
  if (dlg && dlg.id === 'indicators') dlg.refresh = repaint; // favourites changed on another page
}

// ── An indicator's settings dialog: Inputs (its parameters) and Style (its figures, precision) ──

function openIndicatorSettings(id, tab = 'inputs') {
  const ind0 = indById(id);
  if (!ind0 || isFx(ind0)) return;
  const def = INDICATOR_BY_NAME.get(ind0.name);
  if (!def) return;
  let current = tab;
  openDialog('indicator', `${def.short} settings`, (body, foot) => {
    const nav = el('div', { class: 'dtabs', role: 'tablist' });
    const pane = el('div', { class: 'dpane' });
    const pages = {
      inputs: () => {
        const ind = indById(id);
        const params = (ind.calcParams || []).slice();
        if (!params.length) return [el('div', { class: 'pop-empty', text: 'This indicator has no inputs' })];
        const msg = el('div', { class: 'dlg-err', role: 'alert' });
        const inputs = params.map((v, i) => {
          const p = paramDef(def, i);
          return el('input', { type: 'number', class: 'txt', value: String(v), min: String(p.min), max: String(p.max), step: p.int ? '1' : 'any', 'data-param': String(i), 'aria-label': p.label });
        });
        const apply = () => {
          const vals = inputs.map((x) => (x.value.trim() === '' ? NaN : Number(x.value)));
          let err = null;
          inputs.forEach((x, i) => {
            const e = paramError(def, i, vals[i]);
            x.classList.toggle('bad', !!e);
            if (e && !err) err = `${paramDef(def, i).label}: ${e}`;
          });
          if (!err && def.check) err = def.check(vals);
          msg.textContent = err || '';
          if (err) return;
          const cur = indById(id);
          if (cur && JSON.stringify(cur.calcParams) !== JSON.stringify(vals)) setIndicatorParams(id, vals);
        };
        for (const x of inputs) x.addEventListener('input', guard(apply));
        const rowsOut = [];
        for (let i = 0; i < inputs.length; i += 2) rowsOut.push(el('div', { class: 'fld-row' }, inputs.slice(i, i + 2).map((x, j) => field(paramDef(def, i + j).label, x))));
        if (def.repeat) {
          // One line per length (MA 5 10 30 60): lines can be added (up to 8) and removed (down to 1).
          const p0 = def.params[0];
          const add = button('Add a line', () => {
            const cur = indById(id);
            const last = cur.calcParams[cur.calcParams.length - 1] || p0.def;
            setIndicatorParams(id, cur.calcParams.concat(Math.min(p0.max, Math.max(p0.min, Math.round(last * 2)))));
            show('inputs');
          });
          const del = button('Remove the last line', () => {
            const cur = indById(id);
            setIndicatorParams(id, cur.calcParams.slice(0, -1));
            show('inputs');
          });
          add.dataset.act = 'add-line';
          del.dataset.act = 'remove-line';
          add.disabled = params.length >= 8;
          del.disabled = params.length <= 1;
          rowsOut.push(el('div', { class: 'ind-lines' }, [add, del]));
        }
        return [...rowsOut, msg];
      },
      style: () => {
        const ind = indById(id);
        const out = figureLooks(ind).map((l) => {
          const vis = el('button', { type: 'button', class: 'tgl ind-fig' + (l.hidden ? '' : ' is-on'), role: 'switch', 'aria-checked': String(!l.hidden), 'data-fig': l.key, title: l.hidden ? 'Show' : 'Hide',
            onclick: () => {
              const on = !vis.classList.contains('is-on');
              vis.classList.toggle('is-on', on);
              vis.setAttribute('aria-checked', String(on));
              setFigureLook(id, l.key, { hidden: !on });
            } }, [el('span', { class: 'switch', 'aria-hidden': 'true' }), el('span', { class: 'grow', text: l.label })]);
          const cells = [vis];
          if (l.type === 'line') {
            const color = el('input', { type: 'color', class: 'clr', value: /^#[0-9a-f]{6}$/i.test(l.color) ? l.color : '#2196f3', 'data-fig-color': l.key, 'aria-label': `${l.label} colour` });
            color.addEventListener('input', guard(() => setFigureLook(id, l.key, { color: color.value.toLowerCase() })));
            const width = el('select', { class: 'sel', 'data-fig-width': l.key, 'aria-label': `${l.label} width` }, [1, 2, 3, 4].map((w) => new Option(`${w}px`, String(w))));
            width.value = String(l.width);
            width.addEventListener('change', guard(() => setFigureLook(id, l.key, { width: Number(width.value) })));
            cells.push(color, width);
          } else {
            cells.push(el('span', { class: 'fld-h', text: l.type === 'bar' ? 'bars (up / down colours)' : 'points (up / down colours)' }));
          }
          return el('div', { class: 'ind-figrow' }, cells);
        });
        const m = indMeta(ind);
        const prec = el('select', { class: 'sel', 'data-key': 'precision', 'aria-label': 'Precision' }, [new Option('Default', ''), ...Array.from({ length: 9 }, (_, n) => new Option(String(n), String(n)))]);
        prec.value = Number.isInteger(m.precision) ? String(m.precision) : '';
        prec.addEventListener('change', guard(() => {
          applyIndicatorLooks(id, { precision: prec.value === '' ? null : Number(prec.value) });
          saveLayoutSoon();
          scheduleLegend();
          bumpAxis();
        }));
        return [...out, field('Precision (decimals)', prec)];
      },
    };
    const show = (t) => {
      current = t;
      for (const b of nav.children) b.setAttribute('aria-selected', String(b.dataset.tab === t));
      pane.replaceChildren(...pages[t]().filter(Boolean));
      pane.dataset.tab = t;
    };
    for (const [k, l] of [['inputs', 'Inputs'], ['style', 'Style']]) nav.append(el('button', { type: 'button', class: 'dtab', role: 'tab', 'data-tab': k, text: l, onclick: () => show(k) }));
    body.append(nav, pane);
    show(current);
    foot.append(
      button('Reset to defaults', () => {
        const ind = indById(id);
        if (!ind) return;
        const defs = defaultParams(ind.name);
        if (defs && defs.length) setIndicatorParams(id, defs);
        applyIndicatorLooks(id, { styles: {}, precision: null });
        saveLayoutSoon();
        scheduleLegend();
        bumpAxis();
        show(current);
      }, 'left'),
      button('OK', closeDialog, 'primary'),
    );
  }, { cls: 'wide', onClose: () => saveLayoutSoon() });
  if (dlg && dlg.id === 'indicator') dlg.indicatorId = id;
}

// ── Custom formulas ──────────────────────────────────────────────────────────────────────────

const FX_COLORS = ['#2196f3', '#ff9600', '#e11d74', '#01c5c4', '#935ebd', '#20b26c'];
const fxCache = new Map(); // source → compiled formula (or null when invalid)

function isFx(ind) {
  return /^TL_FX_\d+$/.test(ind.name);
}

function fxOf(ind) {
  const d = ind && ind.extendData;
  return d && typeof d === 'object' ? d : { formula: '', color: FX_COLORS[0], label: 'fx' };
}

function fxCompiled(src) {
  if (typeof src !== 'string') return null;
  if (!fxCache.has(src)) {
    let f = null;
    try {
      f = compileFormula(src);
    } catch {
      f = null;
    }
    if (fxCache.size > 100) fxCache.clear();
    fxCache.set(src, f);
  }
  return fxCache.get(src);
}

function userFormulas() {
  return chart.getIndicators().filter(isFx).map((i) => {
    const d = fxOf(i);
    const out = { label: d.label, formula: d.formula, color: d.color, main: i.paneId === PANE_MAIN };
    if (i.visible === false) out.visible = false;
    return out;
  });
}

// A formula from storage or a template (null when unusable).
function validFormula(f) {
  if (!f || typeof f !== 'object' || typeof f.formula !== 'string' || formulaError(f.formula)) return null;
  const label = typeof f.label === 'string' && f.label.trim() ? f.label.trim().slice(0, 30) : 'fx';
  const color = typeof f.color === 'string' && /^#[0-9a-f]{6}$/i.test(f.color) ? f.color.toLowerCase() : FX_COLORS[0];
  return { label, formula: f.formula.trim().slice(0, MAX_FORMULA_LENGTH), color, main: f.main !== false, visible: f.visible !== false };
}

// Adds a formula to the chart; returns an error message or null.
function addFormula(f, save = true) {
  const v = validFormula(f);
  if (!v) return formulaError(f && f.formula) || 'Invalid formula';
  const used = new Set(chart.getIndicators().filter(isFx).map((i) => i.name));
  let slot = -1;
  for (let i = 0; i < FX_SLOTS; i++) if (!used.has(`TL_FX_${i}`)) { slot = i; break; }
  if (slot < 0) return `At most ${FX_SLOTS} formulas per chart`;
  const name = `TL_FX_${slot}`;
  const paneId = v.main ? PANE_MAIN : `tl_fx_${slot}`;
  const opts = { name, paneId, shortName: v.label, extendData: { formula: v.formula, color: v.color, label: v.label },
    precision: v.main ? market.priceDecimals : 4 };
  if (!v.visible) opts.visible = false;
  if (v.main) chart.createIndicator(opts, true);
  else {
    chart.createIndicator(opts);
    chart.setPaneOptions({ id: paneId, height: SUB_PANE_H, minHeight: 40 });
  }
  if (save) saveLayoutSoon();
  scheduleLegend();
  return null;
}

function removeAllUserIndicators() {
  for (const i of chart.getIndicators()) {
    if (!INDICATOR_NAMES.has(i.name) && !isFx(i)) continue;
    chart.removeIndicator({ id: i.id });
    indFigs.delete(i.id);
  }
  if (dlg && dlg.id === 'indicator') closeDialog();
}

// ── Drawings ─────────────────────────────────────────────────────────────────────────────────
//
// Tools and their overlays are in src/draw-tools.js. A drawing is an overlay of GROUP_DRAW whose
// extendData is { uid, style, text, vis, lock, hide, anchor } (1.2.0's built-in text tools read their
// text from a plain-string extendData: the rest of theirs is kept in legacyExt). uid is the drawing's
// lasting id (saved as `id`; pages of the same symbol merge their changes by it). Every committed
// change (create, move, edit, style, delete, paste) records a snapshot for undo/redo and schedules
// the layout save.

const GROUP_MEASURE = 'tl-measure'; // the ruler / zoom box: never saved
const CURSOR_MODES = [['cross', 'Cross'], ['dot', 'Dot'], ['arrow', 'Arrow'], ['eraser', 'Eraser']];
const INTERVAL_GROUPS = [['seconds', 'Seconds'], ['minutes', 'Minutes'], ['hours', 'Hours'], ['days', 'Days'], ['weeks', 'Weeks'], ['months', 'Months']];
const PALETTE = ['#ffffff', '#b2b5be', '#787b86', '#131722', '#f23645', '#ff9800', '#ffeb3b', '#4caf50', '#089981', '#00bcd4', '#2962ff', '#673ab7', '#9c27b0', '#e91e63', '#20b26c', '#ef454a'];

const draw = {
  tool: 'cursor', // active tool name, or 'cursor' (then `mode` is the cursor mode)
  mode: 'cross', // 'cross' | 'dot' | 'arrow' | 'eraser'
  last: Object.fromEntries(TOOL_GROUPS.map((g) => [g.id, g.tools[0].name])), // last tool used per group
  magnet: 'normal', // 'normal' | 'weak_magnet' | 'strong_magnet'
  magnetPick: 'weak_magnet',
  locked: false, // lock all
  hidden: false, // hide all
  stay: false, // stay in drawing mode after a drawing
  drawingId: null, // overlay being drawn
  selected: null, // selected drawing id
  favs: [], // favourite tool names
  shift: false, // Shift held (constrain)
  pointerDown: false, // the main button is down on the chart
  movingId: null, // drawing the user is dragging
  silent: 0, // > 0 while we add/remove overlays ourselves (no commits)
};
const history = { list: [], pos: -1 };
let clipboard = null;
const legacyExt = new Map(); // overlay id → { uid, style, vis, lock, hide } of a 1.2.0 text drawing

const toolOf = (name) => TOOLS[name] || TEMP_TOOLS[name] || null;
const DRAWING_ID_RE = /^[a-z0-9_]{1,40}$/i;
const newUid = () => `d${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

function drawingCount() {
  return chart.getOverlays({ groupId: GROUP_DRAW }).filter((o) => o.currentStep === -1).length;
}

// Room for one more drawing (MAX_DRAWINGS per symbol); says so when there is none.
function canAddDrawing() {
  if (drawingCount() < MAX_DRAWINGS) return true;
  notify(`At most ${MAX_DRAWINGS} drawings per chart: remove some first`);
  return false;
}

// The drawing's own z-order: the chart library raises the overlay under the pointer to MAX_SAFE_INTEGER
// while it is hovered and keeps its own level aside meanwhile.
function zOf(o) {
  if (o.zLevel === Number.MAX_SAFE_INTEGER && typeof o.getPrevZLevel === 'function') return o.getPrevZLevel();
  return o.zLevel;
}

function intervalGroup(code) {
  if (code === '1S') return 'seconds';
  if (code === '1D') return 'days';
  if (code === '1W') return 'weeks';
  if (code === '1M') return 'months';
  return Number(code) >= 60 ? 'hours' : 'minutes';
}

function validVis(v) {
  const out = {};
  for (const [k] of INTERVAL_GROUPS) out[k] = !(v && typeof v === 'object' && v[k] === false);
  return out;
}

// extendData of a drawing (an object for our tools; for 1.2.0's annotation / price tag its text string
// plus what legacyExt keeps for it).
function extOf(o) {
  const e = o && o.extendData;
  if (e && typeof e === 'object') return e;
  const kept = (o && legacyExt.get(o.id)) || { style: validStyle(o ? o.name : '', null), vis: validVis(null), lock: false, hide: false };
  return Object.assign({}, kept, { text: typeof e === 'string' ? e : '', legacyText: typeof e === 'string' });
}

// The extendData to give an overlay for `ext` (1.2.0's text tools: the text; the rest into legacyExt).
function extendDataOf(o, ext) {
  if (!extOf(o).legacyText) return ext;
  const kept = Object.assign({}, ext);
  delete kept.text;
  delete kept.legacyText;
  legacyExt.set(o.id, kept);
  return ext.text || 'Text';
}

function visibleNow(ext) {
  return !draw.hidden && !ext.hide && validVis(ext.vis)[intervalGroup(view.interval)];
}

function overlayEvents() {
  return {
    onDrawEnd: ({ overlay }) => onDrawEnd(overlay),
    onPressedMoveStart: ({ overlay }) => {
      draw.movingId = overlay.id;
    },
    onPressedMoveEnd: ({ overlay }) => {
      draw.movingId = null;
      if (overlay.name === 'tlAnchoredText') updateAnchor(overlay);
      commit();
      if (draw.selected === overlay.id) showFloating(overlay.id);
    },
    onRemoved: ({ overlay }) => {
      if (draw.drawingId === overlay.id) draw.drawingId = null; // e.g. removed with its group
      if (draw.movingId === overlay.id) draw.movingId = null;
      if (hoveredId === overlay.id) hoveredId = null;
      if (draw.selected === overlay.id) deselect();
      legacyExt.delete(overlay.id);
      // The chart library calls onRemoved before it drops the overlay from its list: commit once it is gone.
      if (!draw.silent && overlay.currentStep === -1) queueMicrotask(commit);
    },
    onSelected: ({ overlay }) => {
      if (overlay.currentStep !== -1 || draw.drawingId) return; // not while it (or another) is being drawn
      if (draw.mode === 'eraser' && draw.tool === 'cursor') return;
      select(overlay.id);
    },
    onDeselected: ({ overlay }) => {
      if (draw.selected === overlay.id) deselect();
    },
    // The menus themselves open from the contextmenu event (by what is under the pointer).
    onRightClick: (e) => {
      if (e.preventDefault) e.preventDefault(); // the chart library removes the overlay otherwise
    },
    onMouseEnter: ({ overlay }) => {
      hoveredId = overlay.id;
    },
    onMouseLeave: ({ overlay }) => {
      if (hoveredId === overlay.id) hoveredId = null;
    },
    onClick: ({ overlay }) => {
      if (overlay.currentStep !== -1) return;
      if (draw.tool === 'cursor' && draw.mode === 'eraser') {
        chart.removeOverlay({ id: overlay.id });
      } else if (!draw.drawingId && draw.selected !== overlay.id) {
        // onSelected only fires when the chart library's clicked overlay changes; a click always selects.
        select(overlay.id);
      }
    },
    onDoubleClick: ({ overlay }) => {
      if (overlay.currentStep !== -1) return;
      if ((toolOf(overlay.name) || {}).text || overlay.name === 'tlArrowUp' || overlay.name === 'tlArrowDown') editText(overlay.id);
      else openDrawingSettings(overlay.id);
    },
  };
}

// Adds a drawing from its saved / copied form (see serializeOne). Returns the overlay id or null.
function addDrawing(d, { silent = true } = {}) {
  const uid = typeof d.id === 'string' && DRAWING_ID_RE.test(d.id) ? d.id : newUid();
  const ext = { uid, style: validStyle(d.name, d.style), text: typeof d.text === 'string' ? d.text.slice(0, 2000) : '', vis: validVis(d.vis), lock: d.lock === true, hide: d.hide === true };
  if ((toolOf(d.name) || {}).emoji) ext.text = validEmoji(ext.text) || EMOJI_DEFAULT;
  if (d.anchor && Number.isFinite(d.anchor.fx) && Number.isFinite(d.anchor.fy)) ext.anchor = { fx: d.anchor.fx, fy: d.anchor.fy };
  const legacyText = d.name === 'simpleAnnotation' || d.name === 'simpleTag';
  const o = Object.assign({
    name: d.name,
    groupId: GROUP_DRAW,
    paneId: d.pane === 'volume' ? PANE_VOL : PANE_MAIN,
    points: d.points.map((p) => ({ timestamp: p.timestamp, value: p.value })),
    mode: draw.magnet,
    modeSensitivity: 8,
    lock: draw.locked || ext.lock,
    visible: visibleNow(ext),
    extendData: legacyText ? ext.text || 'Text' : ext,
    styles: overlayStyles(ext.style),
  }, overlayEvents());
  if (Number.isFinite(d.z)) o.zLevel = d.z;
  if (silent) draw.silent++;
  try {
    const id = chart.createOverlay(o);
    if (typeof id !== 'string') return null;
    if (legacyText) {
      const kept = Object.assign({}, ext);
      delete kept.text;
      legacyExt.set(id, kept);
    }
    return id;
  } finally {
    if (silent) draw.silent--;
  }
}

function serializeOne(o) {
  if (!SAVABLE_TOOLS.has(o.name) || o.currentStep !== -1) return null; // unfinished drawings are not kept
  let points = (o.points || []).filter((p) => Number.isFinite(p.timestamp) && Number.isFinite(p.value)).map((p) => ({ timestamp: p.timestamp, value: p.value }));
  if (!points.length) return null;
  if (points.length > MAX_POINTS) points = downsample(points, MAX_POINTS); // what a reload would keep
  const ext = extOf(o);
  // Copies: the chart library merges a later extendData into these very objects (overrideOverlay), which
  // would change the page's saved base along with the drawing (and the change would not be saved).
  const d = { id: ext.uid, name: o.name, points, pane: o.paneId === PANE_VOL ? 'volume' : 'main', style: Object.assign({}, ext.style), vis: validVis(ext.vis) };
  const z = zOf(o);
  if (Number.isFinite(z) && z !== 0) d.z = z;
  if (ext.text) d.text = String(ext.text).slice(0, 2000);
  if (ext.lock) d.lock = true;
  if (ext.hide) d.hide = true;
  if (ext.anchor) d.anchor = { fx: ext.anchor.fx, fy: ext.anchor.fy };
  return d;
}

function serializeDrawings() {
  return chart.getOverlays({ groupId: GROUP_DRAW }).map(serializeOne).filter(Boolean).slice(0, MAX_DRAWINGS);
}

// A drawing from storage (1.2.0's {name, points, pane, text} or this version's), or null. A longer
// stroke than MAX_POINTS (saved by an earlier version) is thinned out, not dropped.
function validDrawing(d) {
  if (!d || typeof d !== 'object' || !SAVABLE_TOOLS.has(d.name) || !Array.isArray(d.points)) return null;
  if (d.points.length < 1 || d.points.length > 100000) return null;
  let points = [];
  for (const p of d.points) {
    if (!p || !Number.isFinite(p.timestamp) || !Number.isFinite(p.value)) return null;
    points.push({ timestamp: p.timestamp, value: p.value });
  }
  if (points.length > MAX_POINTS) points = downsample(points, MAX_POINTS);
  const out = { name: d.name, points, pane: d.pane === 'volume' ? 'volume' : 'main', style: validStyle(d.name, d.style), vis: validVis(d.vis) };
  if (typeof d.id === 'string' && DRAWING_ID_RE.test(d.id)) out.id = d.id;
  if (typeof d.text === 'string') out.text = d.text.slice(0, 2000);
  if (d.lock === true) out.lock = true;
  if (d.hide === true) out.hide = true;
  if (d.anchor && Number.isFinite(d.anchor.fx) && Number.isFinite(d.anchor.fy)) out.anchor = { fx: Math.min(1, Math.max(0, d.anchor.fx)), fy: Math.min(1, Math.max(0, d.anchor.fy)) };
  if (Number.isFinite(d.z) && Math.abs(d.z) < 1e9) out.z = d.z; // not the chart library's hover level (saved by mistake before)
  return out;
}

// Replaces every drawing by `list` (undo / redo / restore). A drawing being placed is dropped first.
function setDrawings(list) {
  if (draw.drawingId) setCursorMode(draw.mode);
  deselect();
  draw.silent++;
  try {
    chart.removeOverlay({ groupId: GROUP_DRAW });
    for (const d of list) addDrawing(d);
  } finally {
    draw.silent--;
  }
}

// ── Undo / redo ──

function commit() {
  if (restoring) return;
  const snap = JSON.stringify(serializeDrawings());
  if (history.list[history.pos] === snap) {
    saveLayoutSoon();
    return;
  }
  // A change that would make this symbol's layout too large to store is taken back (and said so).
  if (snap.length > DRAWINGS_MAX_CHARS && history.pos >= 0 && snap.length > history.list[history.pos].length) {
    const prev = history.list[history.pos];
    notify('This chart has too many drawing points to save: the last change was undone. Remove some drawings first.');
    setTimeout(guard(() => setDrawings(JSON.parse(prev))), 0); // after the chart library finishes its event
    return;
  }
  history.list = history.list.slice(0, history.pos + 1);
  history.list.push(snap);
  if (history.list.length > 100) history.list.shift();
  history.pos = history.list.length - 1;
  saveLayoutSoon();
}

function resetHistory() {
  history.list = [JSON.stringify(serializeDrawings())];
  history.pos = 0;
}

function undo() {
  if (history.pos <= 0) return false;
  history.pos--;
  setDrawings(JSON.parse(history.list[history.pos]));
  saveLayoutSoon();
  return true;
}

function redo() {
  if (history.pos >= history.list.length - 1) return false;
  history.pos++;
  setDrawings(JSON.parse(history.list[history.pos]));
  saveLayoutSoon();
  return true;
}

// Ctrl+Z / Ctrl+Shift+Z with a tool armed: a drawing with points placed is cancelled (that is the
// undo); an armed tool that has not started is put down for the change and picked up again.
function historyKey(back) {
  const o = draw.drawingId ? overlayById(draw.drawingId) : null;
  if (!o) {
    if (draw.drawingId) draw.drawingId = null;
    return back ? undo() : redo();
  }
  const t = toolOf(o.name) || {};
  if (o.currentStep > 1 || t.temp) {
    if (draw.stay && !t.temp) startTool(o.name);
    else setCursorMode(draw.mode);
    return true;
  }
  const tool = draw.tool;
  cancelDrawing();
  const done = back ? undo() : redo();
  if (toolOf(tool)) startTool(tool);
  return done;
}

// ── Drawing a tool ──

function cancelDrawing() {
  if (!draw.drawingId) return;
  const o = chart.getOverlays({ id: draw.drawingId })[0];
  draw.silent++;
  try {
    if (o && o.currentStep !== -1) chart.removeOverlay({ id: draw.drawingId });
  } finally {
    draw.silent--;
  }
  draw.drawingId = null;
}

function startTool(name) {
  cancelDrawing();
  closePop();
  deselect();
  const t = toolOf(name);
  if (!t) return;
  if (!t.temp && !canAddDrawing()) {
    if (draw.tool !== 'cursor') setCursorMode(draw.mode);
    return;
  }
  if (replay.phase === 'pick') exitReplay(); // the next click places the drawing, not the replay start
  if (!t.temp) {
    draw.last[t.group] = name;
    if (draw.hidden) setHidden(false);
  }
  draw.tool = name;
  const id = chart.createOverlay(newToolOverlay(name));
  draw.drawingId = typeof id === 'string' ? id : null;
  renderSide();
}

// Options of a new overlay of tool `name` (lock: "lock all" covers new drawings too).
function newToolOverlay(name) {
  const t = toolOf(name);
  const style = validStyle(name, null);
  const ext = { uid: newUid(), style, text: t && t.emoji ? emoji.last : '', vis: validVis(null), lock: false, hide: false };
  const opts = Object.assign({ name, groupId: t.temp ? GROUP_MEASURE : GROUP_DRAW, mode: draw.magnet, modeSensitivity: 8, lock: draw.locked,
    extendData: ext, styles: overlayStyles(style) }, overlayEvents());
  if (t.temp) {
    delete opts.onSelected;
    delete opts.onClick;
    delete opts.onRightClick;
    delete opts.onDoubleClick;
  }
  return opts;
}

// Ruler and zoom box: besides click, move, click, a press, drag and release draws them (the chart does
// not scroll while one is armed, see renderSide). The armed overlay is swapped for a finished one that
// follows the pointer.
let boxDrag = null; // { name, x0, y0, a, id }

function chartPointAt(clientX, clientY) {
  const r = ui.chart.getBoundingClientRect();
  const p = [].concat(chart.convertFromPixel([{ x: clientX - r.left, y: clientY - r.top }], { paneId: PANE_MAIN, absolute: true }))[0];
  return p && Number.isFinite(p.timestamp) && Number.isFinite(p.value) ? { timestamp: p.timestamp, dataIndex: p.dataIndex, value: p.value } : null;
}

function boxDragStart(e) {
  const o = draw.drawingId ? overlayById(draw.drawingId) : null;
  if (!o || (o.name !== 'tlMeasure' && o.name !== 'tlZoomBox') || o.currentStep !== 1) return;
  const r = ui.chart.getBoundingClientRect();
  const b = chart.getSize(PANE_MAIN, 'main');
  const x = e.clientX - r.left;
  const y = e.clientY - r.top;
  if (!b || x < b.left || x > b.left + b.width || y < b.top || y > b.top + b.height) return;
  boxDrag = { name: o.name, x0: e.clientX, y0: e.clientY, a: null, id: null };
}

function boxDragMove(e) {
  const d = boxDrag;
  if (!d) return;
  if (!d.id) {
    if (Math.abs(e.clientX - d.x0) + Math.abs(e.clientY - d.y0) < 5) return; // still a click
    d.a = chartPointAt(d.x0, d.y0);
    const b = chartPointAt(e.clientX, e.clientY);
    if (!d.a || !b) return;
    cancelDrawing();
    const id = chart.createOverlay(Object.assign(newToolOverlay(d.name), { points: [d.a, b] }));
    d.id = typeof id === 'string' ? id : null;
    if (!d.id) boxDrag = null;
    return;
  }
  const b = chartPointAt(e.clientX, e.clientY);
  if (b) chart.overrideOverlay({ id: d.id, points: [d.a, b] });
}

function boxDragEnd() {
  const d = boxDrag;
  boxDrag = null;
  if (!d || !d.id) return;
  const o = overlayById(d.id);
  if (d.name === 'tlZoomBox') {
    if (o) zoomToBox(o);
    setCursorMode(draw.mode);
  } else {
    draw.tool = 'cursor'; // the ruler stays until the next click or Esc
    renderSide();
  }
}

function setCursorMode(mode) {
  cancelDrawing();
  draw.tool = 'cursor';
  draw.mode = mode;
  ui.chart.dataset.cursor = mode;
  chart.setStyles(chartStyles());
  renderSide();
}

// Points of a just-finished drawing put right: a long / short position gets its stop (mirroring the
// target) and target and stop on their sides; a channel's third point goes onto its line; a freehand
// stroke is simplified (≤ MAX_POINTS, nothing visible lost).
function settleDrawing(o) {
  let points = null;
  if ((o.name === 'tlLongPosition' || o.name === 'tlShortPosition') && o.points.length === 2) {
    const [e, tg] = o.points;
    const [ev, tv, sv] = orderPosition(e.value, tg.value, e.value - (tg.value - e.value), o.name === 'tlShortPosition' ? 'short' : 'long');
    points = [{ timestamp: e.timestamp, value: ev }, { timestamp: tg.timestamp, value: tv }, { timestamp: tg.timestamp, value: sv }];
  } else if ((toolOf(o.name) || {}).settle) {
    points = o.points.map((p) => ({ timestamp: p.timestamp, value: p.value })); // its hook moves the last point
  } else if ((toolOf(o.name) || {}).clicks === 0 && o.points.length > 2) {
    const px = [].concat(chart.convertToPixel(o.points, { paneId: o.paneId || PANE_MAIN }));
    if (px.every((c) => c && Number.isFinite(c.x) && Number.isFinite(c.y))) {
      const keep = downsample(simplifyIndices(px, 0.5), MAX_POINTS);
      if (keep.length < o.points.length) points = keep.map((i) => ({ timestamp: o.points[i].timestamp, value: o.points[i].value }));
    }
  }
  if (!points) return;
  draw.silent++;
  try {
    chart.overrideOverlay({ id: o.id, points });
  } finally {
    draw.silent--;
  }
}

function onDrawEnd(o) {
  const t = toolOf(o.name);
  draw.drawingId = null;
  if (o.name === 'tlZoomBox') {
    zoomToBox(o);
    setCursorMode(draw.mode);
    return;
  }
  if (o.name === 'tlMeasure') {
    draw.tool = 'cursor';
    renderSide();
    return; // stays until the next click or Esc
  }
  settleDrawing(o);
  if (o.name === 'tlAnchoredText') updateAnchor(o);
  // A text drawing is committed once, when its editor closes with text (Esc / no text removes it).
  if (!(t && t.text)) commit();
  if (draw.stay && t && !t.text) {
    startTool(o.name);
  } else {
    draw.tool = 'cursor';
    renderSide();
    // A finished drawing is selected (the chart library already treats it as the clicked overlay, so a click
    // on it would not select it again); text tools are selected when their editor closes.
    if (t && !t.text) select(o.id);
  }
  if (t && t.text) setTimeout(guard(() => editText(o.id, true)), 0);
}

// Path / polyline: double-click, Enter or Esc ends them. The chart library adds the point that follows the
// mouse on the first move after a click; it is dropped, the points clicked are kept.
function finishMulti() {
  const o = draw.drawingId && chart.getOverlays({ id: draw.drawingId })[0];
  if (!o || o.currentStep === -1 || (toolOf(o.name) || {}).clicks !== -1) return false;
  const following = o.points.length >= o.currentStep; // points[currentStep - 1] follows the mouse
  const pts = (following ? o.points.slice(0, -1) : o.points).filter((p) => Number.isFinite(p.timestamp) && Number.isFinite(p.value));
  const out = [];
  for (const p of pts) {
    const q = out[out.length - 1];
    if (!q || q.timestamp !== p.timestamp || Math.abs(q.value - p.value) > 1e-12) out.push({ timestamp: p.timestamp, value: p.value });
  }
  const ext = extOf(o);
  cancelDrawing();
  let id = null;
  if (out.length >= 2) {
    id = addDrawing({ id: ext.uid, name: o.name, points: out, style: ext.style, pane: o.paneId === PANE_VOL ? 'volume' : 'main' }, { silent: true });
    commit();
  }
  if (draw.stay) {
    startTool(o.name);
  } else {
    draw.tool = 'cursor';
    renderSide();
    if (id) select(id);
  }
  return true;
}

// Anchored text keeps its place in the pane (fractions of its size), not a time and price.
function updateAnchor(o) {
  const b = chart.getSize(PANE_MAIN, 'main');
  const c = chart.convertToPixel(o.points[0], { paneId: PANE_MAIN });
  if (!b || !c || !Number.isFinite(c.x)) return;
  const ext = Object.assign({}, extOf(o), { anchor: { fx: Math.min(1, Math.max(0, c.x / b.width)), fy: Math.min(1, Math.max(0, c.y / b.height)) } });
  draw.silent++;
  try {
    chart.overrideOverlay({ id: o.id, extendData: ext });
  } finally {
    draw.silent--;
  }
}

// Where an anchored text is drawn now, as a chart point (null when it has no anchor).
function anchorPoint(o) {
  const a = extOf(o).anchor;
  const b = chart.getSize(PANE_MAIN, 'main');
  if (!a || !b) return null;
  const p = [].concat(chart.convertFromPixel([{ x: a.fx * b.width, y: a.fy * b.height }], { paneId: PANE_MAIN }))[0];
  return p && Number.isFinite(p.timestamp) && Number.isFinite(p.value) ? { timestamp: p.timestamp, value: p.value } : null;
}

// Before a press on the chart: each anchored text's point is moved to where the text is drawn (after a
// scroll or zoom it is elsewhere), so dragging it starts there and the text follows the pointer.
function syncAnchors() {
  for (const o of chart.getOverlays({ groupId: GROUP_DRAW, name: 'tlAnchoredText' })) {
    if (o.currentStep !== -1) continue;
    const p = anchorPoint(o);
    const q = o.points[0];
    if (!p || (q && q.timestamp === p.timestamp && Math.abs(q.value - p.value) < 1e-12)) continue;
    draw.silent++;
    try {
      chart.overrideOverlay({ id: o.id, points: [p] });
    } finally {
      draw.silent--;
    }
  }
}

function zoomToBox(o) {
  const [a, b] = o.points;
  draw.silent++;
  try {
    chart.removeOverlay({ id: o.id });
  } finally {
    draw.silent--;
  }
  if (!a || !b || !Number.isFinite(a.dataIndex) || !Number.isFinite(b.dataIndex)) return;
  const i0 = Math.min(a.dataIndex, b.dataIndex);
  const i1 = Math.max(a.dataIndex, b.dataIndex);
  const size = chart.getSize(PANE_MAIN, 'main');
  if (!size || i1 - i0 < 2) return;
  chart.setBarSpace(Math.max(1, Math.min(50, size.width / (i1 - i0 + 1))));
  chart.scrollToDataIndex(Math.round(i1));
}

function clearMeasure() {
  const list = chart.getOverlays({ groupId: GROUP_MEASURE });
  if (!list.length) return false;
  chart.removeOverlay({ groupId: GROUP_MEASURE });
  if (draw.tool === 'tlMeasure' || draw.tool === 'tlZoomBox') draw.tool = 'cursor';
  draw.drawingId = null;
  renderSide();
  return true;
}

// ── Toolbar actions on all drawings ──

function setMagnet(mode) {
  draw.magnet = mode;
  if (mode !== 'normal') draw.magnetPick = mode;
  chart.overrideOverlay({ groupId: GROUP_DRAW, mode });
  renderSide();
  saveLayoutSoon();
}

function setLocked(on) {
  draw.locked = on;
  for (const o of chart.getOverlays({ groupId: GROUP_DRAW })) chart.overrideOverlay({ id: o.id, lock: on || extOf(o).lock });
  renderSide();
  saveLayoutSoon();
}

function setHidden(on) {
  draw.hidden = on;
  refreshVisibility();
  renderSide();
  saveLayoutSoon();
}

function refreshVisibility() {
  for (const o of chart.getOverlays({ groupId: GROUP_DRAW })) {
    const v = visibleNow(extOf(o));
    if (o.visible !== v) chart.overrideOverlay({ id: o.id, visible: v });
    if (!v && draw.selected === o.id) deselect({ clearChart: true }); // nothing to see, nothing to delete
  }
}

function removeAllDrawings() {
  cancelDrawing();
  deselect();
  draw.silent++;
  try {
    chart.removeOverlay({ groupId: GROUP_DRAW });
  } finally {
    draw.silent--;
  }
  draw.tool = 'cursor';
  renderSide();
  commit();
}

function removeAllIndicators() {
  removeAllUserIndicators();
  saveLayoutSoon();
  scheduleLegend();
}

// ── One drawing: edit, style, clone, copy / paste, order ──

function overlayById(id) {
  return (id && chart.getOverlays({ id })[0]) || null;
}

// record = false: an edit of the settings dialog (recorded for undo once, when it closes); it is
// still saved soon, so a page closed with the dialog open keeps it.
function patchDrawing(id, patch, { record = true } = {}) {
  const o = overlayById(id);
  if (!o) return;
  const ext = Object.assign({}, extOf(o), patch);
  if (patch.style) ext.style = validStyle(o.name, Object.assign({}, extOf(o).style, patch.style));
  const opts = { id, extendData: extendDataOf(o, ext), styles: overlayStyles(ext.style), lock: draw.locked || ext.lock, visible: visibleNow(ext) };
  draw.silent++;
  try {
    chart.overrideOverlay(opts);
  } finally {
    draw.silent--;
  }
  if (record) commit();
  else saveLayoutSoon();
  if (draw.selected !== id) return;
  if (!opts.visible) deselect({ clearChart: true }); // hidden: no toolbar, Delete can't remove it unseen
  else renderFloating();
}

// Same drawing, `bars` bars later (paste / clone): a new drawing (new id).
function shifted(d, bars) {
  const span = minIntervalMs(apiInterval(view.interval)) * bars;
  return Object.assign({}, d, { id: undefined, points: d.points.map((p) => ({ timestamp: p.timestamp + span, value: p.value })), z: undefined });
}

function copySelected() {
  const o = overlayById(draw.selected);
  const d = o && serializeOne(o);
  if (d) clipboard = d;
  return !!d;
}

function paste() {
  if (!clipboard || !canAddDrawing()) return null;
  clipboard = shifted(clipboard, 5);
  const id = addDrawing(clipboard);
  commit();
  if (id) select(id);
  return id;
}

function cloneDrawing(id) {
  const o = overlayById(id);
  const d = o && serializeOne(o);
  if (!d || !canAddDrawing()) return null;
  const nid = addDrawing(shifted(d, 5));
  commit();
  if (nid) select(nid);
  return nid;
}

function removeDrawing(id) {
  if (!overlayById(id)) return;
  chart.removeOverlay({ id }); // onRemoved commits
}

function orderDrawing(id, front) {
  const o = overlayById(id);
  if (!o) return;
  const z = chart.getOverlays({ groupId: GROUP_DRAW }).filter((x) => x.id !== id).map((x) => zOf(x) || 0);
  const level = front ? Math.max(0, ...z) + 1 : Math.min(0, ...z) - 1;
  if (o.zLevel === Number.MAX_SAFE_INTEGER && typeof o.setPrevZLevel === 'function') {
    o.setPrevZLevel(level); // hovered: the chart library puts this level back when the pointer leaves it
  } else {
    chart.overrideOverlay({ id, zLevel: level });
  }
  commit();
}

// ── Selection and the floating toolbar ──

function select(id) {
  if (!overlayById(id)) return;
  const had = draw.selected;
  draw.selected = id;
  showFloating(id);
  bumpAxis(); // its prices and times on the axes
  redrawEmoji(had);
  redrawEmoji(id);
}

// An emoji draws a box while it is selected: redraw it when that changes (a new extendData object).
// (After the current event: a drawing being removed is gone by then.)
function redrawEmoji(id) {
  if (!id) return;
  queueMicrotask(guard(() => {
    const o = chart ? overlayById(id) : null;
    if (!o || !(toolOf(o.name) || {}).emoji || !o.extendData || typeof o.extendData !== 'object') return;
    draw.silent++;
    try {
      chart.overrideOverlay({ id, extendData: Object.assign({}, o.extendData) });
    } finally {
      draw.silent--;
    }
  }));
}

// clearChart: also the chart library's own "clicked" overlay (it draws that one's handles). Only from our side
// (Esc, hiding): when the chart library itself changes the clicked overlay it has already done so.
function deselect({ clearChart = false } = {}) {
  const had = draw.selected;
  draw.selected = null;
  if (had && chart) bumpAxis();
  if (had && chart) redrawEmoji(had);
  const f = document.getElementById('ftb');
  if (f) f.hidden = true;
  if (pop && pop.id.startsWith('ftb-')) closePop(); // its own popovers only (not a menu just opened)
  if (clearChart) clearChartClick();
}

// The chart library (10.1) has no public call to drop its clicked overlay; its store has one (vendored version).
function clearChartClick() {
  const st = chart && typeof chart.getChartStore === 'function' ? chart.getChartStore() : null;
  if (!st || typeof st.getClickOverlayInfo !== 'function' || typeof st.setClickOverlayInfo !== 'function') return;
  const info = st.getClickOverlayInfo();
  if (!info || !info.overlay) return;
  st.setClickOverlayInfo({ paneId: info.paneId, overlay: null, figureType: 'none', figureIndex: -1, figure: null }, () => false, () => false);
}

// Keeps a floating bar (toolbar, favourites) inside the chart stage, e.g. after the frame shrank.
function clampToStage(box) {
  if (!box || box.hidden) return;
  const stage = ui.chart.getBoundingClientRect();
  const left = parseFloat(box.style.left) || 0;
  const top = parseFloat(box.style.top) || 0;
  const l = Math.max(0, Math.min(stage.width - box.offsetWidth, left));
  const t = Math.max(0, Math.min(stage.height - box.offsetHeight, top));
  if (l !== left) box.style.left = `${Math.round(l)}px`;
  if (t !== top) box.style.top = `${Math.round(t)}px`;
}

// Bottom of the price pane's legend rows, in stage pixels (where the favourites bar goes by default).
function legendBottom() {
  const box = ui.legend.querySelector(`.lg-pane[data-pane="${PANE_MAIN}"]`);
  return box ? box.offsetTop + box.offsetHeight : 28;
}

function showFloating(id) {
  const f = floatingBar();
  const o = overlayById(id);
  if (!o) return;
  renderFloating();
  f.hidden = false;
  if (f.dataset.moved !== '1') {
    // Until it is dragged somewhere: top centre of the price pane, under the legend's first row (and the
    // favourites bar) and clear of the drawing and its labels.
    const stage = ui.chart.getBoundingClientRect();
    const w = f.offsetWidth || 300;
    const favs = document.getElementById('favs');
    const below = favs && favs.dataset.moved !== '1' ? favs.offsetTop + favs.offsetHeight + 6 : 0;
    f.style.left = `${Math.max(8, Math.round((stage.width - 70 - w) / 2))}px`;
    f.style.top = `${Math.max(34, below)}px`;
  }
  clampToStage(f);
}

function floatingBar() {
  let f = document.getElementById('ftb');
  if (f) return f;
  f = el('div', { id: 'ftb', class: 'ftb', role: 'toolbar', 'aria-label': 'Drawing toolbar', hidden: true });
  ui.chart.parentElement.append(f);
  // Drag by the grip.
  f.addEventListener('pointerdown', guard((e) => {
    if (!e.target.closest('.ftb-grip')) return;
    e.preventDefault();
    const r = f.getBoundingClientRect();
    const s = ui.chart.getBoundingClientRect();
    const dx = e.clientX - r.left;
    const dy = e.clientY - r.top;
    const move = (ev) => {
      f.style.left = `${Math.max(0, Math.min(s.width - r.width, ev.clientX - s.left - dx))}px`;
      f.style.top = `${Math.max(0, Math.min(s.height - r.height, ev.clientY - s.top - dy))}px`;
      f.dataset.moved = '1';
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  }));
  return f;
}

function renderFloating() {
  const f = floatingBar();
  const o = overlayById(draw.selected);
  if (!o) return;
  const t = toolOf(o.name) || {};
  const ext = extOf(o);
  const s = ext.style;
  const btn = (key, title, html, onclick, extra = {}) => el('button', Object.assign({ type: 'button', class: 'fb', 'data-fb': key, title, 'aria-label': title, html, onclick }, extra));
  const swatch = (color, a) => `<span class="sw" style="background:${rgba(color, a)}"></span>`;
  const tail = () => [
    btn('settings', 'Settings', TOOL_ICONS.gear, () => openDrawingSettings(draw.selected)),
    btn('lock', ext.lock ? 'Unlock' : 'Lock', ext.lock ? SIDE.lock.replace('width="28" height="28"', 'width="16" height="16"') : SIDE.unlock.replace('width="28" height="28"', 'width="16" height="16"'),
      () => patchDrawing(draw.selected, { lock: !ext.lock }), { 'aria-pressed': String(!!ext.lock) }),
    btn('clone', 'Clone', TOOL_ICONS.clone, () => cloneDrawing(draw.selected)),
    btn('delete', 'Remove', BAR.trash, () => removeDrawing(draw.selected)),
    btn('more', 'More', TOOL_ICONS.more, (e) => openMenuAt(e.currentTarget.getBoundingClientRect().left, e.currentTarget.getBoundingClientRect().bottom + 4, drawingMenuItems(draw.selected, true))),
  ];
  if (t.emoji) {
    // An emoji: which one and its size (no line or fill).
    const emo = el('span', { class: 'fb-emo' });
    emo.textContent = ext.text || EMOJI_DEFAULT;
    const pick = btn('emoji', 'Emoji', '', (e) => emojiPop(e.currentTarget));
    pick.append(emo);
    f.replaceChildren(el('span', { class: 'ftb-grip', title: 'Move', html: TOOL_ICONS.grip }), pick,
      btn('size', 'Size', TOOL_ICONS.textA + `<span class="fb-n">${s.size}px</span>`, (e) => emojiSizePop(e.currentTarget)), ...tail());
    return;
  }
  const items = [
    el('span', { class: 'ftb-grip', title: 'Move', html: TOOL_ICONS.grip }),
    btn('color', 'Line colour', TOOL_ICONS.segment.replace('width="28" height="28"', 'width="16" height="16"') + swatch(s.color, s.opacity), (e) => colorPop(e.currentTarget, 'color', 'opacity')),
  ];
  if (t.fill) items.push(btn('fill', 'Fill colour', TOOL_ICONS.fillBucket + swatch(s.fill, s.fillOpacity), (e) => colorPop(e.currentTarget, 'fill', 'fillOpacity')));
  if (t.text || ext.legacyText) items.push(btn('text', 'Text colour and size', TOOL_ICONS.textA + `<span class="fb-n">${s.textSize}</span>`, (e) => textPop(e.currentTarget)));
  items.push(
    btn('width', 'Line width', TOOL_ICONS.width + `<span class="fb-n">${s.width}px</span>`, (e) => widthPop(e.currentTarget)),
    btn('dash', 'Line style', TOOL_ICONS.dash, (e) => dashPop(e.currentTarget)),
    btn('settings', 'Settings', TOOL_ICONS.gear, () => openDrawingSettings(draw.selected)),
    btn('lock', ext.lock ? 'Unlock' : 'Lock', ext.lock ? SIDE.lock.replace('width="28" height="28"', 'width="16" height="16"') : SIDE.unlock.replace('width="28" height="28"', 'width="16" height="16"'),
      () => patchDrawing(draw.selected, { lock: !ext.lock }), { 'aria-pressed': String(!!ext.lock) }),
    btn('clone', 'Clone', TOOL_ICONS.clone, () => cloneDrawing(draw.selected)),
    btn('delete', 'Remove', BAR.trash, () => removeDrawing(draw.selected)),
    btn('more', 'More', TOOL_ICONS.more, (e) => openMenuAt(e.currentTarget.getBoundingClientRect().left, e.currentTarget.getBoundingClientRect().bottom + 4, drawingMenuItems(draw.selected, true))),
  );
  f.replaceChildren(...items);
}

function colorPop(anchor, key, opacityKey) {
  const id = draw.selected;
  openPop(`ftb-${key}`, anchor, (box) => {
    box.classList.add('palette');
    const s = extOf(overlayById(id)).style;
    const grid = el('div', { class: 'pal-grid' });
    for (const c of PALETTE) {
      grid.append(el('button', { type: 'button', class: 'pal' + (s[key] === c ? ' is-active' : ''), 'data-color': c, title: c, style: `background:${c}`,
        onclick: () => { patchDrawing(id, { style: { [key]: c } }); closePop(); } }));
    }
    const range = el('input', { type: 'range', min: '0', max: '100', value: String(Math.round(s[opacityKey] * 100)), class: 'pal-op', 'aria-label': 'Opacity' });
    range.addEventListener('change', guard(() => patchDrawing(id, { style: { [opacityKey]: Number(range.value) / 100 } })));
    box.append(grid, el('label', { class: 'pal-row' }, [el('span', { text: 'Opacity' }), range]));
  });
}

function widthPop(anchor) {
  const id = draw.selected;
  openPop('ftb-width', anchor, (box) => {
    const s = extOf(overlayById(id)).style;
    for (const w of [1, 2, 3, 4]) box.append(item(`${w}px`, { active: s.width === w, check: true, onclick: () => { patchDrawing(id, { style: { width: w } }); closePop(); } }));
  });
}

function dashPop(anchor) {
  const id = draw.selected;
  openPop('ftb-dash', anchor, (box) => {
    const s = extOf(overlayById(id)).style;
    for (const [k, l] of [['solid', 'Solid'], ['dashed', 'Dashed'], ['dotted', 'Dotted']]) box.append(item(l, { active: s.dash === k, check: true, onclick: () => { patchDrawing(id, { style: { dash: k } }); closePop(); } }));
  });
}

function textPop(anchor) {
  const id = draw.selected;
  openPop('ftb-text', anchor, (box) => {
    box.classList.add('palette');
    const s = extOf(overlayById(id)).style;
    const grid = el('div', { class: 'pal-grid' });
    for (const c of PALETTE) grid.append(el('button', { type: 'button', class: 'pal' + (s.textColor === c ? ' is-active' : ''), 'data-color': c, style: `background:${c}`, onclick: () => patchDrawing(id, { style: { textColor: c } }) }));
    const sizes = el('div', { class: 'pal-sizes' }, [10, 12, 14, 16, 20, 24, 28].map((n) => el('button', { type: 'button', class: 'dbtn' + (s.textSize === n ? ' primary' : ''), text: String(n), onclick: () => { patchDrawing(id, { style: { textSize: n } }); closePop(); } })));
    box.append(grid, sizes);
  });
}

// The selected emoji: another one (the picker) / its size.
function emojiPop(anchor) {
  const id = draw.selected;
  openPop('ftb-emoji', anchor, (box) => {
    box.classList.add('emoji-pop');
    buildEmojiPicker(box, (e) => {
      useEmoji(e);
      patchDrawing(id, { text: e });
      closePop();
    }, extOf(overlayById(id)).text);
  });
}

function emojiSizePop(anchor) {
  const id = draw.selected;
  openPop('ftb-size', anchor, (box) => {
    const s = extOf(overlayById(id)).style;
    for (const n of EMOJI_SIZES) box.append(item(`${n}px`, { active: s.size === n, check: true, onclick: () => { patchDrawing(id, { style: { size: n } }); closePop(); } }));
  });
}

// ── Emojis: the toolbar group's picker, the last used one and the recently used ones ──

const EMOJI_KEY = 'tl_kline_emoji_v1'; // chrome.storage.local: { last, recent: [...] }
const EMOJI_RECENT_MAX = 16;
const emoji = { last: EMOJI_DEFAULT, recent: [], tab: EMOJI_GROUPS[0].id };

async function loadEmoji() {
  try {
    const got = (await chrome.storage.local.get(EMOJI_KEY))[EMOJI_KEY];
    if (got && typeof got === 'object') {
      emoji.last = validEmoji(got.last) || EMOJI_DEFAULT;
      emoji.recent = (Array.isArray(got.recent) ? got.recent : []).map(validEmoji).filter(Boolean).filter((e, i, a) => a.indexOf(e) === i).slice(0, EMOJI_RECENT_MAX);
    }
  } catch {
    /* defaults */
  }
}

// Picking one: it becomes the last used (the toolbar button) and goes first among the recent ones.
function useEmoji(e) {
  const v = validEmoji(e);
  if (!v) return;
  emoji.last = v;
  emoji.recent = [v, ...emoji.recent.filter((x) => x !== v)].slice(0, EMOJI_RECENT_MAX);
  chrome.storage.local.set({ [EMOJI_KEY]: { last: emoji.last, recent: emoji.recent } }).catch(() => {});
  renderSide();
}

// Recently used, the category tabs and the grid of the current tab; onPick(emoji).
function buildEmojiPicker(box, onPick, current = null) {
  const cell = (e) => el('button', { type: 'button', class: 'emo-btn' + (e === current ? ' is-active' : ''), 'data-emoji': e, title: e, 'aria-label': `Emoji ${e}`, text: e, onclick: () => onPick(e) });
  if (emoji.recent.length) {
    box.append(el('div', { class: 'pop-title', text: 'Recently used' }), el('div', { class: 'emo-grid', 'data-group': 'recent' }, emoji.recent.map(cell)));
  }
  const grid = el('div', { class: 'emo-grid', 'data-group': emoji.tab });
  const tabs = el('div', { class: 'emo-tabs', role: 'tablist' });
  const label = el('div', { class: 'pop-title emo-label' });
  const show = (id) => {
    const g = EMOJI_GROUPS.find((x) => x.id === id) || EMOJI_GROUPS[0];
    emoji.tab = g.id;
    label.textContent = g.label;
    grid.dataset.group = g.id;
    grid.replaceChildren(...g.list.map(cell));
    for (const b of tabs.children) b.setAttribute('aria-selected', String(b.dataset.tab === g.id));
  };
  for (const g of EMOJI_GROUPS) tabs.append(el('button', { type: 'button', class: 'emo-tab', role: 'tab', 'data-tab': g.id, title: g.label, 'aria-label': g.label, text: g.list[0], onclick: () => show(g.id) }));
  box.append(tabs, label, grid);
  show(emoji.tab);
}

function emojiFlyout(anchor) {
  openPop('tools-emoji', anchor, (box) => {
    box.classList.add('flyout', 'emoji-pop');
    box.append(el('div', { class: 'pop-title', text: 'Emojis' }));
    buildEmojiPicker(box, (e) => {
      useEmoji(e);
      closePop();
      startTool('tlEmoji');
    }, draw.tool === 'tlEmoji' ? emoji.last : null);
  }, { side: true });
}

// ── Inline text editing (on the chart, multiline: Enter = done, Shift+Enter = new line) ──

function editText(id, fresh = false) {
  const o = overlayById(id);
  if (!o) return;
  closeTextEditor(false);
  const ext = extOf(o);
  // Over the text: an anchored text is drawn at its place in the pane, not at its point.
  const at = (o.name === 'tlAnchoredText' && anchorPoint(o)) || o.points[o.points.length > 1 && o.name === 'tlCallout' ? 1 : 0];
  const c = chart.convertToPixel(at, { paneId: o.paneId || PANE_MAIN });
  const ta = el('textarea', { class: 'txt-edit', 'aria-label': 'Drawing text', rows: '2', spellcheck: 'false' });
  ta.value = ext.text || '';
  if (!ta.value && fresh) ta.placeholder = toolOf(o.name) ? toolOf(o.name).label : 'Text';
  ta.style.left = `${Math.max(0, (c.x || 0) - 2)}px`;
  ta.style.top = `${Math.max(0, (c.y || 0) - (o.name === 'tlText' || o.name === 'tlAnchoredText' ? 2 : 14))}px`;
  ta.style.fontSize = `${ext.style.textSize}px`;
  ta.style.color = ext.style.textColor;
  ta.dataset.id = id;
  if (fresh) ta.dataset.fresh = '1';
  ui.chart.parentElement.append(ta);
  ta.addEventListener('keydown', guard((e) => {
    e.stopPropagation();
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      closeTextEditor(true);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      closeTextEditor(false);
    }
  }));
  ta.addEventListener('blur', guard(() => closeTextEditor(true)));
  setTimeout(() => {
    ta.focus();
    ta.select();
  }, 0);
}

// A new text drawing (fresh) becomes one undo step here, with its text; without text (Esc, or left
// empty) it is removed again, leaving nothing behind.
function closeTextEditor(save) {
  const ta = ui.chart.parentElement.querySelector('.txt-edit');
  if (!ta || ta.dataset.closing) return;
  ta.dataset.closing = '1';
  const id = ta.dataset.id;
  const text = ta.value.replace(/\r/g, '').slice(0, 2000);
  ta.remove();
  if (!overlayById(id)) return;
  if (ta.dataset.fresh) {
    if (!save || !text.trim()) {
      draw.silent++;
      try {
        chart.removeOverlay({ id });
      } finally {
        draw.silent--;
      }
      saveLayoutSoon();
      return;
    }
    patchDrawing(id, { text }, { record: false });
    commit();
    if (draw.selected !== id && !draw.drawingId) select(id);
    return;
  }
  if (save && text !== extOf(overlayById(id)).text) patchDrawing(id, { text });
}

// ── Menus (right-click and the toolbar's "more") ──

let hoveredId = null; // drawing under the pointer
const lastPointer = { x: 0, y: 0 };

// items: an array (or a function returning one, re-read when the menu is rebuilt) of '-' (separator),
// { title } (section heading) or { label, hint, disabled, run, checked (radio), toggle (switch), stay }.
// A `stay` item (the toggles) keeps the menu open and redraws it; the others close it.
function openMenuAt(x, y, items, { id = 'menu' } = {}) {
  closePop();
  const anchor = el('span', { class: 'menu-anchor' });
  anchor.style.left = `${x}px`;
  anchor.style.top = `${y}px`;
  ui.pops.append(anchor);
  const list = typeof items === 'function' ? items : () => items;
  openPop(id, anchor, (box) => {
    box.classList.add('ctx');
    for (const it of list()) {
      if (!it) continue;
      if (it === '-') {
        box.append(el('div', { class: 'menu-sep' }));
        continue;
      }
      if (it.title) {
        box.append(el('div', { class: 'pop-title', text: it.title }));
        continue;
      }
      const b = item(it.label, { hint: it.hint, disabled: it.disabled, active: it.checked === true, check: it.checked !== undefined,
        toggle: it.toggle === undefined ? null : !!it.toggle, onclick: () => {
          if (!it.stay) closePop();
          it.run();
          if (it.stay && pop && pop.box === box) pop.rebuild();
        } });
      if (it.key) b.dataset.key = it.key;
      if (it.toggle !== undefined || it.checked !== undefined) {
        b.setAttribute('role', it.toggle !== undefined ? 'menuitemcheckbox' : 'menuitemradio');
        b.setAttribute('aria-checked', String(!!(it.toggle !== undefined ? it.toggle : it.checked)));
      }
      box.append(b);
    }
  });
  const p = pop;
  if (p) p.cleanup = () => anchor.remove();
}

// Shortcut labels as the platform shows them (the handlers accept Ctrl or ⌘ on both; Alt is ⌥ on a Mac).
const IS_MAC = /Mac/.test(navigator.platform);
const MOD = IS_MAC ? '⌘' : 'Ctrl+';
const ALT = IS_MAC ? '⌥' : 'Alt+';

function drawingMenuItems(id, fromToolbar = false) {
  const o = overlayById(id);
  if (!o) return [];
  const ext = extOf(o);
  const items = [
    { label: 'Settings…', run: () => openDrawingSettings(id) },
    { label: 'Clone', run: () => cloneDrawing(id) },
    { label: 'Copy', hint: `${MOD}C`, run: () => { select(id); copySelected(); } },
    { label: ext.lock ? 'Unlock' : 'Lock', run: () => patchDrawing(id, { lock: !ext.lock }) },
    { label: 'Hide', run: () => patchDrawing(id, { hide: true }) },
    '-',
    { label: 'Bring to front', run: () => orderDrawing(id, true) },
    { label: 'Send to back', run: () => orderDrawing(id, false) },
    '-',
    { label: 'Remove', hint: 'Del', run: () => removeDrawing(id) },
  ];
  return fromToolbar ? items.filter((x) => x === '-' || !['Settings…', 'Clone', 'Remove'].includes(x.label)) : items;
}

function openDrawingMenu(id, x, y) {
  openMenuAt(x, y, drawingMenuItems(id));
}

function openChartMenu(x, y) {
  const hiddenOnes = chart.getOverlays({ groupId: GROUP_DRAW }).filter((o) => extOf(o).hide).length;
  openMenuAt(x, y, [
    { label: 'Paste', hint: 'Ctrl+V', disabled: !clipboard, run: paste },
    '-',
    { label: 'Remove all drawings', run: removeAllDrawings },
    { label: draw.locked ? 'Unlock all drawings' : 'Lock all drawings', run: () => setLocked(!draw.locked) },
    { label: draw.hidden ? 'Show all drawings' : 'Hide all drawings', run: () => setHidden(!draw.hidden) },
    { label: `Show hidden drawings${hiddenOnes ? ` (${hiddenOnes})` : ''}`, disabled: !hiddenOnes, run: () => { for (const o of chart.getOverlays({ groupId: GROUP_DRAW })) if (extOf(o).hide) patchDrawing(o.id, { hide: false }, { record: false }); commit(); } },
    '-',
    { label: 'Reset chart view', run: resetView },
  ]);
}

// ── Axis menus (right-click on the price or the time axis) ──

// The axis under a page point: { kind: 'y', paneId } / { kind: 'x' } / null.
function axisAt(clientX, clientY) {
  if (!chart) return null;
  const inside = (dom) => {
    if (!dom) return false;
    const r = dom.getBoundingClientRect();
    return r.width > 0 && clientX >= r.left && clientX <= r.right && clientY >= r.top && clientY <= r.bottom;
  };
  if (inside(chart.getDom(PANE_XAXIS, 'main'))) return { kind: 'x' };
  for (const p of chart.getPaneOptions()) {
    if (p.id !== PANE_XAXIS && inside(chart.getDom(p.id, 'yAxis'))) return { kind: 'y', paneId: p.id };
  }
  return null;
}

const labelToggle = (key, label, extra = {}) => Object.assign({ key, label, toggle: !!cs[key], stay: true, run: () => patchChartSettings({ [key]: !cs[key] }) }, extra);

function priceAxisMenuItems() {
  return [
    { key: 'reset', label: 'Reset price scale', hint: `${ALT}R`, run: setAuto },
    { key: 'auto', label: 'Auto (fits data to screen)', toggle: scale.auto, stay: true, run: () => setAutoScale(!scale.auto) },
    '-',
    { key: 'normal', label: 'Regular', checked: scale.mode === 'normal', run: () => setScaleMode('normal') },
    { key: 'percentage', label: 'Percent', checked: scale.mode === 'percentage', run: () => setScaleMode('percentage') },
    { key: 'logarithm', label: 'Logarithmic', checked: scale.mode === 'logarithm', run: () => setScaleMode('logarithm') },
    '-',
    { key: 'invert', label: 'Invert scale', toggle: scale.invert, stay: true, run: () => setInvert(!scale.invert) },
    '-',
    { title: 'Labels' },
    labelToggle('lastPriceLabel', 'Last price label'),
    labelToggle('markPriceLabel', 'Mark price label', { disabled: !market.linear }),
    labelToggle('indicatorLabels', 'Indicator value labels'),
    labelToggle('seriesNameTag', 'Symbol name tag'),
    labelToggle('countdown', 'Countdown to bar close', { disabled: !cs.lastPriceLabel }),
  ];
}

function subAxisMenuItems(paneId) {
  return [
    { key: 'reset', label: 'Reset scale', run: () => resetPaneScale(paneId) },
    '-',
    { title: 'Labels' },
    labelToggle('indicatorLabels', 'Indicator value labels'),
  ];
}

function timeAxisMenuItems() {
  return [
    { key: 'reset', label: 'Reset time scale', hint: `${ALT}R`, run: resetTimeScale },
    '-',
    { title: 'Labels' },
    labelToggle('drawingTimeLabels', 'Drawing time labels'),
  ];
}

function openAxisMenu(a, x, y) {
  if (a.kind === 'x') openMenuAt(x, y, timeAxisMenuItems, { id: 'axis-x' });
  else if (a.paneId === PANE_MAIN) openMenuAt(x, y, priceAxisMenuItems, { id: 'axis-y' });
  else openMenuAt(x, y, () => subAxisMenuItems(a.paneId), { id: 'axis-y-sub' });
}

// A press on an axis (a drag scales it: the chart library's own scrollZoomEnabled behaviour).
let axisDrag = null; // { kind, paneId }

function axisDragStart(e) {
  const a = axisAt(e.clientX, e.clientY);
  axisDrag = a ? { kind: a.kind, paneId: a.paneId || null } : null;
}

function axisDragEnd() {
  axisDrag = null;
}

// Alt+R, the chart menu's "Reset chart view": both axes.
function resetView() {
  resetTimeScale();
  setAuto();
}

// ── Per-drawing settings dialog: Style / Text / Coordinates / Visibility ──

// "2026-11-02 14:24", with ":28" seconds when it has any (1 s bars).
function utcText(ts) {
  const d = new Date(ts);
  const sec = d.getUTCSeconds() ? `:${pad2(d.getUTCSeconds())}` : '';
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())} ${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}${sec}`;
}

// A real date and time (no "month 13"), from 2000 on; NaN otherwise.
function parseUtc(s) {
  const m = /^\s*(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?\s*$/.exec(s);
  if (!m) return NaN;
  const f = [+m[1], +m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0), +(m[6] || 0)];
  const ts = Date.UTC(...f);
  const d = new Date(ts);
  const same = [d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds()].every((v, i) => v === f[i]);
  return same && f[0] >= 2000 ? ts : NaN;
}

// A price typed in the coordinates tab: a plain decimal (no sign, exponent or hex), > 0 on the price
// pane; NaN otherwise.
function parsePrice(s, volumePane) {
  if (!/^\s*(\d+\.?\d*|\.\d+)\s*$/.test(String(s))) return NaN;
  const v = Number(s);
  return Number.isFinite(v) && (v > 0 || (volumePane && v === 0)) ? v : NaN;
}

function openDrawingSettings(id) {
  const o = overlayById(id);
  if (!o) return;
  const t = toolOf(o.name) || { label: o.name };
  const before = JSON.stringify(serializeOne(o));
  const tabs = [['style', 'Style']];
  if ((t.text || extOf(o).legacyText) && !t.emoji) tabs.push(['text', 'Text']);
  tabs.push(['coords', 'Coordinates'], ['vis', 'Visibility']);
  openDialog('drawing', `${t.label} settings`, (body, foot) => {
    const nav = el('div', { class: 'dtabs', role: 'tablist' });
    const pane = el('div', { class: 'dpane' });
    const cur = () => extOf(overlayById(id));
    const colorIn = (key) => {
      const i = el('input', { type: 'color', class: 'clr', value: cur().style[key], 'data-key': key, 'aria-label': key });
      i.addEventListener('input', guard(() => patchDrawing(id, { style: { [key]: i.value } }, { record: false })));
      return i;
    };
    const range = (key, min, max, mult = 1) => {
      const i = el('input', { type: 'range', min: String(min), max: String(max), value: String(Math.round(cur().style[key] * mult)), 'data-key': key, 'aria-label': key });
      i.addEventListener('input', guard(() => patchDrawing(id, { style: { [key]: Number(i.value) / mult } }, { record: false })));
      return i;
    };
    const sel = (key, opts, value, onChange) => {
      const s = el('select', { class: 'sel', 'data-key': key, 'aria-label': key }, opts.map(([v, l]) => new Option(l, v)));
      s.value = String(value);
      s.addEventListener('change', guard(() => onChange(s.value)));
      return s;
    };
    // An emoji: the emoji itself (typed or pasted: its first character) and its size.
    const emojiStyle = () => {
      const input = el('input', { type: 'text', class: 'txt emo-in', maxlength: '16', value: cur().text || EMOJI_DEFAULT, 'data-key': 'emoji', 'aria-label': 'Emoji', spellcheck: 'false' });
      input.addEventListener('input', guard(() => {
        const v = validEmoji(input.value);
        input.classList.toggle('bad', !v);
        if (v && v !== cur().text) patchDrawing(id, { text: v }, { record: false });
      }));
      return [el('div', { class: 'fld-row' }, [
        field('Emoji', input),
        field('Size', sel('size', EMOJI_SIZES.map((n) => [String(n), `${n}px`]), cur().style.size, (v) => patchDrawing(id, { style: { size: Number(v) } }, { record: false }))),
      ])];
    };
    const pages = {
      style: () => (t.emoji ? emojiStyle() : [
        el('div', { class: 'fld-row' }, [field('Line colour', colorIn('color')), field('Opacity', range('opacity', 0, 100, 100))]),
        el('div', { class: 'fld-row' }, [
          field('Width', sel('width', [1, 2, 3, 4].map((w) => [String(w), `${w}px`]), cur().style.width, (v) => patchDrawing(id, { style: { width: Number(v) } }, { record: false }))),
          field('Style', sel('dash', [['solid', 'Solid'], ['dashed', 'Dashed'], ['dotted', 'Dotted']], cur().style.dash, (v) => patchDrawing(id, { style: { dash: v } }, { record: false }))),
        ]),
        t.fill ? el('div', { class: 'fld-row' }, [field('Fill / background', colorIn('fill')), field('Fill opacity', range('fillOpacity', 0, 100, 100))]) : null,
      ]),
      text: () => {
        const ta = el('textarea', { class: 'txt', rows: '4', 'data-key': 'text', 'aria-label': 'Text' });
        ta.value = cur().text || '';
        ta.addEventListener('input', guard(() => patchDrawing(id, { text: ta.value.slice(0, 2000) }, { record: false })));
        return [field('Text', ta), el('div', { class: 'fld-row' }, [field('Text colour', colorIn('textColor')),
          field('Size', sel('textSize', [10, 12, 14, 16, 20, 24, 28].map((n) => [String(n), String(n)]), cur().style.textSize, (v) => patchDrawing(id, { style: { textSize: Number(v) } }, { record: false })))])];
      },
      coords: () => overlayById(id).points.map((p, i) => {
        const price = el('input', { type: 'text', class: 'txt', value: fmtPrice(p.value), 'data-point': String(i), 'data-coord': 'price', 'aria-label': `Point ${i + 1} price` });
        const time = el('input', { type: 'text', class: 'txt', value: utcText(p.timestamp), 'data-point': String(i), 'data-coord': 'time', 'aria-label': `Point ${i + 1} time (UTC)` });
        // Only the field that changed is applied (the other shows a rounded value).
        const apply = (field) => {
          const cur2 = overlayById(id);
          if (!cur2 || !cur2.points[i]) return;
          const input = field === 'price' ? price : time;
          const v = field === 'price' ? parsePrice(price.value, cur2.paneId === PANE_VOL) : parseUtc(time.value);
          input.classList.toggle('bad', !Number.isFinite(v));
          if (!Number.isFinite(v)) return;
          const pts = cur2.points.map((q) => ({ timestamp: q.timestamp, value: q.value }));
          pts[i] = Object.assign({}, pts[i], field === 'price' ? { value: v } : { timestamp: v });
          draw.silent++;
          try {
            chart.overrideOverlay({ id, points: pts });
          } finally {
            draw.silent--;
          }
          if (cur2.name === 'tlAnchoredText') updateAnchor(overlayById(id));
          saveLayoutSoon();
        };
        price.addEventListener('change', guard(() => apply('price')));
        time.addEventListener('change', guard(() => apply('time')));
        return el('div', { class: 'fld-row' }, [field(`#${i + 1} price`, price), field('Time (UTC)', time)]);
      }),
      vis: () => INTERVAL_GROUPS.map(([k, l]) => {
        const on = validVis(cur().vis)[k];
        const b = el('button', { type: 'button', class: 'tgl' + (on ? ' is-on' : ''), role: 'switch', 'aria-checked': String(on), 'data-key': `vis-${k}`,
          onclick: () => {
            const v = Object.assign({}, validVis(cur().vis), { [k]: !b.classList.contains('is-on') });
            b.classList.toggle('is-on', v[k]);
            b.setAttribute('aria-checked', String(v[k]));
            patchDrawing(id, { vis: v }, { record: false });
          } }, [el('span', { class: 'grow', text: l }), el('span', { class: 'switch', 'aria-hidden': 'true' })]);
        return b;
      }),
    };
    const show = (tab) => {
      for (const b of nav.children) b.setAttribute('aria-selected', String(b.dataset.tab === tab));
      pane.replaceChildren(...pages[tab]().filter(Boolean));
      pane.dataset.tab = tab;
    };
    for (const [k, l] of tabs) nav.append(el('button', { type: 'button', class: 'dtab', role: 'tab', 'data-tab': k, text: l, onclick: () => show(k) }));
    body.append(nav, pane);
    show('style');
    foot.append(button('OK', closeDialog, 'primary'));
  }, { cls: 'wide', onClose: () => {
    const o2 = overlayById(id);
    if (o2 && JSON.stringify(serializeOne(o2)) !== before) commit();
  } });
}

// Texts a drawing renders now (debugging and tests): its labels, levels and P&L lines.
function figureTexts(id) {
  const o = overlayById(id);
  if (!o || typeof o.createPointFigures !== 'function') return [];
  const paneId = o.paneId || PANE_MAIN;
  const cs2 = chart.convertToPixel(o.points, { paneId });
  const coordinates = Array.isArray(cs2) ? cs2 : [cs2];
  const figs = o.createPointFigures({ chart, overlay: o, coordinates, bounding: chart.getSize(paneId, 'main'), xAxis: null, yAxis: chart.getYAxes({ paneId })[0] }) || [];
  return figs.filter((f) => f.type === 'text').flatMap((f) => [].concat(f.attrs).map((a) => a.text));
}

// ── Favourites (stars in the flyouts; a draggable bar of favourite tools) ──

const FAVS_KEY = 'tl_kline_favorites_v1';

async function loadFavs() {
  try {
    const got = await chrome.storage.local.get(FAVS_KEY);
    const v = got[FAVS_KEY];
    draw.favs = Array.isArray(v) ? v.filter((n) => TOOLS[n]).slice(0, 20) : [];
  } catch {
    draw.favs = [];
  }
}

function toggleFav(name) {
  draw.favs = draw.favs.includes(name) ? draw.favs.filter((n) => n !== name) : draw.favs.concat(name).slice(0, 20);
  chrome.storage.local.set({ [FAVS_KEY]: draw.favs }).catch(() => {});
  renderFavs();
}

function renderFavs() {
  let bar2 = document.getElementById('favs');
  if (!draw.favs.length) {
    if (bar2) bar2.remove();
    return;
  }
  if (!bar2) {
    bar2 = el('div', { id: 'favs', class: 'favs', role: 'toolbar', 'aria-label': 'Favourite drawing tools' });
    ui.chart.parentElement.append(bar2);
    bar2.addEventListener('pointerdown', guard((e) => {
      if (!e.target.closest('.ftb-grip')) return;
      e.preventDefault();
      const r = bar2.getBoundingClientRect();
      const s = ui.chart.getBoundingClientRect();
      const dx = e.clientX - r.left;
      const dy = e.clientY - r.top;
      const move = (ev) => {
        bar2.style.left = `${Math.max(0, Math.min(s.width - r.width, ev.clientX - s.left - dx))}px`;
        bar2.style.top = `${Math.max(0, Math.min(s.height - r.height, ev.clientY - s.top - dy))}px`;
        bar2.dataset.moved = '1';
      };
      const up = () => {
        window.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', up);
      };
      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', up);
    }));
  }
  bar2.replaceChildren(el('span', { class: 'ftb-grip', title: 'Move', html: TOOL_ICONS.grip }),
    ...draw.favs.map((n) => el('button', { type: 'button', class: 'fb' + (draw.tool === n ? ' is-active' : ''), 'data-tool': n, title: TOOLS[n].label, 'aria-label': TOOLS[n].label,
      html: TOOL_ICONS[n].replace('width="28" height="28"', 'width="22" height="22"'), onclick: () => startTool(n) })));
  placeFavs();
}

// Until it is dragged somewhere: centred, under the price pane's legend rows (not over the OHLC values).
function placeFavs() {
  const bar2 = document.getElementById('favs');
  if (!bar2) return;
  if (bar2.dataset.moved !== '1') {
    const stage = ui.chart.getBoundingClientRect();
    bar2.style.left = `${Math.max(0, Math.round((stage.width - AXIS_W - bar2.offsetWidth) / 2))}px`;
    bar2.style.top = `${legendBottom() + 6}px`;
  }
  clampToStage(bar2);
}

// ── Layout persistence (per symbol: drawings, indicators, scale mode, drawing-toolbar toggles) ──
//
// Nothing is saved before the saved layout has been read and applied (restoreLayout, after the first
// load of bars): a page that could not load (the server unreachable) must not replace it with its empty
// chart. Every save carries the page's base, the layout as this page last read or wrote it, so the
// store applies only this page's changes (another page of the same symbol may have saved meanwhile);
// what another page saves is shown here as soon as this page has nothing of its own pending.

const store = createLayoutStore();
let saveTimer = 0;
let restoring = false;
let layoutRestored = false;
let changedBeforeRestore = false;
let layoutBase = null;
let savesInFlight = 0;

function layoutData() {
  return Object.assign({
    v: 1,
    drawings: serializeDrawings(),
    indicators: userIndicators(),
    formulas: userFormulas(),
    scale: scale.mode,
    invert: scale.invert,
    magnet: draw.magnet,
    locked: draw.locked,
    hidden: draw.hidden,
    stay: draw.stay,
  }, seriesHidden ? { hideSeries: true } : {});
}

function saveLayoutSoon() {
  if (restoring || !chart) return;
  if (!layoutRestored) {
    changedBeforeRestore = true; // saved once the stored layout is in
    return;
  }
  clearTimeout(saveTimer);
  saveTimer = setTimeout(guard(saveLayout), SAVE_DELAY_MS);
}

function saveLayout() {
  clearTimeout(saveTimer);
  saveTimer = 0;
  if (!layoutRestored) return;
  const data = layoutData();
  savesInFlight++;
  store
    .save(market.key, data, layoutBase)
    .then(() => {
      layoutBase = data;
    }, layoutSaveFailed)
    .finally(() => {
      savesInFlight--;
    });
}

// pagehide: the write has to start now; a timer or an awaited read never finishes in a page that is
// being unloaded (tab closed, reload, the chart frame removed when the pair changes).
// Also covers a save still waiting for its read: in a page being unloaded that one never finishes.
function flushLayout() {
  if (!layoutRestored || (!saveTimer && !savesInFlight)) return;
  clearTimeout(saveTimer);
  saveTimer = 0;
  try {
    const data = layoutData();
    if (store.saveNow(market.key, data, layoutBase) === false) saveLayout();
    else layoutBase = data;
  } catch (e) {
    layoutSaveFailed(e);
  }
}

function layoutSaveFailed(e) {
  const msg = (e && e.message) || String(e);
  console.warn(LOG, 'saving the chart layout failed:', msg);
  notify(/too large/.test(msg)
    ? 'This chart\u2019s drawings are too large to save. Remove some drawings: changes are not saved until then.'
    : 'Saving this chart\u2019s drawings failed. Changes may be lost when the page closes.');
}

async function restoreLayout() {
  let data = null;
  try {
    data = await store.load(market.key);
  } catch (e) {
    // Not marked restored: a save now would replace the layout that could not be read.
    console.warn(LOG, 'reading the saved chart layout failed', e);
    notify('The saved drawings of this chart could not be read. Changes are not saved; reload the page to try again.');
    resetHistory();
    return;
  }
  if (!chart) return;
  const restored = new Set();
  if (data) {
    restoring = true;
    try {
      if (['normal', 'weak_magnet', 'strong_magnet'].includes(data.magnet)) {
        draw.magnet = data.magnet;
        if (data.magnet !== 'normal') draw.magnetPick = data.magnet;
      }
      draw.locked = data.locked === true;
      draw.hidden = data.hidden === true;
      draw.stay = data.stay === true;
      if (Array.isArray(data.indicators)) {
        // One added while the bars were loading stands for the same stored one (it was not added twice before).
        const early = chart.getIndicators().filter((x) => INDICATOR_NAMES.has(x.name)).map((x) => x.name);
        for (const i of data.indicators.slice(0, MAX_USER_INDICATORS)) {
          if (!i || !INDICATOR_NAMES.has(i.name)) continue;
          const k = early.indexOf(i.name);
          if (k >= 0) early.splice(k, 1);
          else addIndicatorEntry(i, false);
        }
      }
      if (data.hideSeries === true) setSeriesHidden(true, false);
      if (Array.isArray(data.formulas)) for (const f of data.formulas.slice(0, FX_SLOTS)) addFormula(f, false);
      if (['normal', 'percentage', 'logarithm'].includes(data.scale)) scale.mode = data.scale;
      if (typeof data.invert === 'boolean') scale.invert = data.invert;
      if (scale.mode !== 'normal' || scale.invert) setScaleMode(scale.mode, false);
      // 1.2.0's drawings ({name, points, pane, text}) load as they are, with the tools' default styles;
      // drawings saved without an id get the one the store derives for them (withDrawingIds).
      const drawings = withDrawingIds(Array.isArray(data.drawings) ? data.drawings : []).slice(0, MAX_DRAWINGS).map(validDrawing).filter(Boolean);
      for (const d of drawings) {
        const id = addDrawing(d);
        if (id) restored.add(id);
      }
    } finally {
      restoring = false;
    }
  }
  layoutRestored = true;
  // The base: what was stored (its drawings as this page serializes them). Changes made before (e.g. an
  // indicator added while the bars were loading) differ from it, so the next save keeps them.
  const now = layoutData();
  const stored = changedBeforeRestore ? Object.assign({ v: 1 }, data || {}) : now;
  layoutBase = Object.assign({}, stored, { drawings: chart.getOverlays({ groupId: GROUP_DRAW }).filter((o) => restored.has(o.id)).map(serializeOne).filter(Boolean) });
  if (changedBeforeRestore) {
    changedBeforeRestore = false;
    saveLayoutSoon();
  }
  resetHistory();
  renderSide();
  scheduleLegend();
}

// Another page of this symbol saved (or this one: then nothing differs). Its drawings are merged in
// when this page is idle; otherwise this page's next save merges them in storage, and they show here
// on the next change from there or on reload. Undo history starts over (it can't undo another page).
function onStoredLayout(theirs) {
  if (!layoutRestored || restoring || saveTimer || savesInFlight || draw.drawingId || draw.movingId || draw.pointerDown || dlg) return;
  if (ui.chart.parentElement.querySelector('.txt-edit')) return;
  const mine = layoutData();
  const merged = mergeLayout(layoutBase, mine, theirs);
  if (canonicalJson(merged.drawings) === canonicalJson(mine.drawings)) return;
  const selUid = draw.selected && overlayById(draw.selected) ? extOf(overlayById(draw.selected)).uid : null;
  setDrawings(withDrawingIds(merged.drawings).slice(0, MAX_DRAWINGS).map(validDrawing).filter(Boolean));
  layoutBase = Object.assign({}, layoutBase, { drawings: serializeDrawings() });
  resetHistory();
  if (selUid) {
    const o = chart.getOverlays({ groupId: GROUP_DRAW }).find((x) => extOf(x).uid === selUid);
    if (o) select(o.id);
  }
}

// A short message over the chart (a save that failed, a limit reached). null hides it.
let noteTimer = 0;
function notify(text, ms = 8000) {
  let n = document.getElementById('note');
  clearTimeout(noteTimer);
  if (!text) {
    if (n) n.hidden = true;
    return;
  }
  if (!n) {
    n = el('div', { id: 'note', class: 'note', role: 'status', 'aria-live': 'polite' });
    n.addEventListener('click', () => {
      n.hidden = true;
    });
    ui.chart.parentElement.append(n);
  }
  n.textContent = text;
  n.hidden = false;
  noteTimer = setTimeout(() => {
    n.hidden = true;
  }, ms);
}

// The legend's eye on the main series: candles (or line) hidden, the scale kept.
function setSeriesHidden(on, save = true) {
  seriesHidden = !!on;
  if (!chart) return;
  chart.setStyles(chartStyles());
  legendSig = '';
  scheduleLegend();
  bumpAxis();
  if (save) saveLayoutSoon();
}

// ── Price scale: % / log / auto ──────────────────────────────────────────────────────────────

const scale = { mode: 'normal', auto: true, invert: false }; // mode and invert are saved per symbol

function mainAxis() {
  return chart.getYAxes({ paneId: PANE_MAIN })[0] || null;
}

// The price axis as `scale` says (the chart library recreates it on a new name: `reverse` and createRange are
// always passed).
function applyMainAxis() {
  chart.overrideYAxis({ paneId: PANE_MAIN, name: scale.mode, reverse: scale.invert, createRange: mainRange });
}

// The price range the chart library fits the price pane to, without the indicators that should not stretch it:
// pivot levels (R3 / S3 lie far from the price) and hidden indicators. With none of
// those on the pane it is the chart library's own range.
const NO_AUTOSCALE = new Set(['TL_PIVOTS']);
function mainRange({ chart: c, defaultRange }) {
  try {
    const inds = c.getIndicators({ paneId: PANE_MAIN });
    const list = c.getDataList();
    const vr = c.getVisibleRange();
    // The Ichimoku cloud after the last bar counts too when it is in view (the chart library only sees bars).
    const pastLast = vr.realTo > list.length;
    const cloud = (i) => i.name === 'TL_ICHIMOKU' && i.visible !== false;
    if (!inds.some((i) => NO_AUTOSCALE.has(i.name) || i.visible === false || (pastLast && cloud(i)))) return defaultRange;
    const area = c.getStyles().candle.type === 'area';
    const keep = inds.filter((i) => !NO_AUTOSCALE.has(i.name) && i.visible !== false && i.figures && i.figures.length);
    let lo = Infinity;
    let hi = -Infinity;
    for (let i = Math.max(0, vr.from); i < Math.min(list.length, vr.to); i++) {
      const k = list[i];
      if (area) {
        lo = Math.min(lo, k.close);
        hi = Math.max(hi, k.close);
      } else {
        lo = Math.min(lo, k.low);
        hi = Math.max(hi, k.high);
      }
      for (const ind of keep) {
        const r = (ind.result || [])[i];
        if (!r) continue;
        for (const f of ind.figures) {
          const v = r[f.key];
          if (typeof v === 'number' && Number.isFinite(v)) {
            lo = Math.min(lo, v);
            hi = Math.max(hi, v);
          }
        }
      }
    }
    if (pastLast) {
      for (const ind of keep) {
        if (!cloud(ind)) continue;
        const keys = ind.figures.map((f) => f.key).filter((k) => k === 'spanA' || k === 'spanB');
        ichimokuAhead(list, ind.calcParams).forEach((r, k) => {
          if (list.length + k >= vr.realTo) return;
          for (const key of keys) {
            if (Number.isFinite(r[key])) {
              lo = Math.min(lo, r[key]);
              hi = Math.max(hi, r[key]);
            }
          }
        });
      }
    }
    if (!(Number.isFinite(lo) && Number.isFinite(hi))) return defaultRange;
    const d = hi - lo;
    return Object.assign({}, defaultRange, { from: lo, to: hi, range: d, realFrom: lo, realTo: hi, realRange: d, displayFrom: lo, displayTo: hi, displayRange: d });
  } catch {
    return defaultRange;
  }
}

function setScaleMode(mode, save = true) {
  scale.mode = mode;
  applyMainAxis();
  refreshAuto();
  renderBottom();
  scheduleLegend();
  if (save) saveLayoutSoon();
}

// Invert scale (the chart library's yAxis `reverse`): highs at the bottom.
function setInvert(on, save = true) {
  scale.invert = !!on;
  applyMainAxis();
  refreshAuto();
  scheduleLegend();
  if (save) saveLayoutSoon();
}

function setAuto() {
  const axis = mainAxis();
  if (axis && typeof axis.setAutoCalcTickFlag === 'function') axis.setAutoCalcTickFlag(true);
  applyMainAxis();
  refreshAuto();
}

// "Auto (fits data to screen)" off: the price range stays where it is until the axis is dragged.
function setAutoScale(on) {
  if (on) return setAuto();
  const axis = mainAxis();
  if (axis && typeof axis.setAutoCalcTickFlag === 'function') axis.setAutoCalcTickFlag(false);
  refreshAuto();
  return undefined;
}

// Auto-scale for an indicator pane's axis (double-click / its menu).
function resetPaneScale(paneId) {
  const axis = chart.getYAxes({ paneId })[0];
  if (!axis) return;
  if (typeof axis.setAutoCalcTickFlag === 'function') axis.setAutoCalcTickFlag(true);
  chart.overrideYAxis({ paneId, name: axis.name || 'normal' });
}

// Time axis: the default bar spacing, scrolled to the live bar (reloaded when a past date is shown).
function resetTimeScale() {
  chart.setBarSpace(BAR_SPACE);
  goLive();
}

// The room after the last bar when scrolled to now: 20 px, plus the Ichimoku cloud's projection (its
// d − 1 bars at the current bar spacing, up to half the pane) while one is on the candle pane.
// The chart library keeps it as a pixel distance; setting it also moves the view to now.
const RIGHT_MARGIN = 20;
const rightMargin = { px: RIGHT_MARGIN, ahead: 0 };

function barsAhead() {
  let n = 0;
  for (const i of chart.getIndicators({ paneId: PANE_MAIN })) {
    if (i.name === 'TL_ICHIMOKU' && i.visible !== false) n = Math.max(n, ichimokuAhead([], i.calcParams).length);
  }
  return n;
}

function applyRightMargin() {
  const size = chart.getSize(PANE_MAIN, 'main');
  const extra = rightMargin.ahead * chart.getBarSpace().bar;
  const px = RIGHT_MARGIN + Math.min(extra, size ? size.width / 2 : extra);
  if (Math.abs(px - rightMargin.px) < 0.5) return;
  rightMargin.px = px;
  chart.setOffsetRightDistance(px);
}

function scrollToNow(ms) {
  applyRightMargin();
  chart.scrollToRealTime(ms);
}

// With the legend (after every indicator change): when the projection's length changes, the room
// changes at once if the last bar is in view (the view moves to now), else at the next scroll to now.
function syncRightMargin() {
  if (!chart) return;
  const n = barsAhead();
  if (n === rightMargin.ahead) return;
  rightMargin.ahead = n;
  if (jump.past) return; // setting it would yank a past window to its end; applied at the next scroll to now
  const len = chart.getDataList().length;
  if (!len || chart.getVisibleRange().realTo >= len) applyRightMargin();
}

// The price axis leaves auto-scale when the user drags it.
function refreshAuto() {
  const axis = mainAxis();
  const auto = !axis || typeof axis.getAutoCalcTickFlag !== 'function' || axis.getAutoCalcTickFlag();
  if (auto !== scale.auto) {
    scale.auto = auto;
    renderBottom();
  }
}

// ── Time range buttons ───────────────────────────────────────────────────────────────────────

function pickRange(code, interval, ms) {
  closePop();
  if (view.interval !== interval) {
    pendingRange = { ms };
    savePrefs({ tvInterval: interval });
  } else if (offLive()) {
    pendingRange = { ms }; // a range of the live bars, which load first
    leaveJump();
    chart.resetData();
  } else {
    applyRange(ms);
  }
}

function applyRange(ms) {
  const size = chart.getSize(PANE_MAIN, 'main');
  if (!size) return;
  const bars = Math.max(10, Math.ceil(ms / minIntervalMs(apiInterval(view.interval))));
  chart.setBarSpace(fitSpace(bars, size.width));
  scrollToNow();
}

// ── Go to (a date, or a From–To range) ───────────────────────────────────────────────────────
//
// The bottom bar's calendar button and Alt+G open the dialog; the chart then scrolls to the bar in
// effect at that time (centred) or fits the range into the pane, at the same interval. Dates within
// MAX_BARS of now load as more of the live series; older ones load a window of JUMP_PAD bars either
// side, which pages toward now as it is scrolled (newerBars) and goes live once it gets there. Nothing
// of it is saved.

// The dialog's last Go to per tab, for this page only: date { date, time }, from / to { date, time }.
const jumpMem = { tab: 'date', date: null, from: null, to: null };
const firstBars = new Map(); // `category|symbol|kind|interval` → open time of the server's first bar

function setJumpLoading(on) {
  jump.loading = on;
  if (!bottom.goto) return;
  bottom.goto.classList.toggle('is-busy', on);
  if (on) bottom.goto.setAttribute('aria-busy', 'true');
  else bottom.goto.removeAttribute('aria-busy');
}

// The chart does not hold the live series: a past window, a Go-to load, or one that failed (jump.next
// kept for Retry, nothing loaded).
function offLive() {
  return jump.past || jump.loading || !!jump.next || !series.raw.length;
}

// The series is live again (or about to be): the last-price line, countdown and mark tag come back.
function leaveJump() {
  const was = jump.past;
  jump.next = null;
  jump.past = false;
  jump.live = null;
  if (!was) return;
  chart.setStyles(chartStyles());
  syncCountdown();
  scheduleLegend();
}

// A full reload that applies `next` once its bars are in (onLoaded).
function reloadJump(next) {
  if (replay.phase !== 'off') exitReplay(false); // reloaded right here
  pendingRange = null;
  jump.next = next;
  chart.resetData();
}

// The latest bar: in a past window it is not loaded, so the chart reloads live first.
function goLive(ms) {
  if (replay.phase === 'on' || !offLive()) return scrollToNow(ms);
  leaveJump();
  reloadJump({ now: true });
  return undefined;
}

// Open time of the server's first bar of this series (one request, cached); null when unknown (1 s bars keep
// 24 h only). The API's `start` snaps to it; the instrument's launchTime can be days off.
async function firstBarTime() {
  if (view.interval === '1S') return null;
  const key = `${market.category}|${market.symbol}|${view.source}|${view.interval}`;
  if (firstBars.has(key)) return firstBars.get(key);
  try {
    const r = await feed.barsAfter(Object.assign(seriesArgs(), { from: 0, countForward: 1 }));
    const t = r.bars.length ? r.bars[0].time : null;
    if (t !== null) firstBars.set(key, t);
    return t;
  } catch (e) {
    console.info(LOG, 'first bar unknown, going to the date anyway:', (e && e.message) || e);
    return null;
  }
}

async function goTo({ t, t2 = t, fit = t2 !== t }) {
  const seq = ++jump.seq;
  const g = gen;
  if (replay.phase === 'pick') exitReplay(false);
  const inReplay = replay.phase === 'on'; // its bars end at the replayed one: always reload
  const iv = apiInterval(view.interval);
  const now = Date.now() + axisLbl.offset; // the server's clock
  const liveBar = periodStart(now, iv);
  t = periodStart(t, iv);
  if (iv === '1s') t = Math.max(t, periodStart(now - SECONDS_BACK_MS, iv) + 1000); // the dialog checks; this is the net
  t2 = Math.min(liveBar, periodStart(Math.max(t, t2), iv));
  if (t >= liveBar) return inReplay ? reloadJump({ now: true }) : goLive(200);
  const inPlace = (raw) => !jump.loading && !inReplay && raw.length > 0 && t >= raw[0].time && (!jump.past || t2 <= raw[raw.length - 1].time);
  if (inPlace(series.raw)) return applyJump({ t, t2, fit }, 200);
  let atStart = false;
  // Before the loaded bars, or nothing loaded yet (an interval's load in flight, or one that failed).
  if (!series.raw.length || t < series.raw[0].time) {
    const first = await firstBarTime();
    if (seq !== jump.seq || g !== gen) return undefined; // another Go to or a reload came first
    if (first !== null && t < first) {
      t = first;
      t2 = Math.max(t2, first);
      fit = fit && t2 > t; // a range wholly before it: its first bar at the left edge, spacing kept
      atStart = true;
      if (inPlace(series.raw)) return applyJump({ t, t2, fit, atStart }, 200);
    }
  }
  const plan = jumpPlan({ t, t2, now, span: minIntervalMs(iv), pad: JUMP_PAD, max: MAX_BARS, init: INIT_BARS });
  reloadJump({ t, t2, fit, atStart, plan });
  return undefined;
}

// Heikin Ashi toggled away from now (a past window, or live bars scrolled back): the same bars again,
// centred on the bar in the middle of the view. null at now, or with nothing loaded (a load in flight or
// failed: its jump.next is repeated).
function keepWindow() {
  const raw = series.raw;
  const vr = chart.getVisibleRange();
  if (!raw.length || jump.loading || replay.phase !== 'off' || (!jump.past && vr.realTo >= chart.getDataList().length)) return null;
  const mid = raw[Math.max(0, Math.min(raw.length - 1, Math.floor((vr.realFrom + vr.realTo) / 2)))];
  const iv = apiInterval(view.interval);
  const plan = jumpPlan({ t: mid.time, now: Date.now() + axisLbl.offset, span: minIntervalMs(iv), pad: JUMP_PAD, max: MAX_BARS, init: INIT_BARS });
  return { t: mid.time, t2: mid.time, fit: false, atStart: false, plan };
}

// Scrolls (and for a range, spaces) the loaded bars for a jump: see jumpView (src/goto.js).
function applyJump(j, ms) {
  if (draw.tool === 'tlMeasure' || draw.tool === 'tlZoomBox') setCursorMode(draw.mode); // they hold the chart: scrolls are ignored
  if (j.now) return scrollToNow(ms);
  const raw = series.raw;
  const size = chart.getSize(PANE_MAIN, 'main');
  if (!raw.length || !size) return undefined;
  let i = indexAtOrBefore(raw, j.t);
  let i2 = i;
  if (j.fit) {
    i = indexAtOrAfter(raw, j.t);
    i2 = indexAtOrBefore(raw, j.t2);
    if (i > i2) i = i2 = indexAtOrBefore(raw, j.t); // no bar in the range: the one in effect at From
  }
  const atStart = !!j.atStart || i < 0; // before the server's history: its first bar at the left edge
  i = Math.max(0, i);
  i2 = Math.max(i, i2);
  const v = jumpView({ len: raw.length, i, i2, width: size.width, space: chart.getBarSpace().bar, live: !jump.past, marginPx: RIGHT_MARGIN,
    ahead: rightMargin.ahead, atStart: atStart && !j.fit, fit: !!j.fit });
  if (v.space !== chart.getBarSpace().bar) chart.setBarSpace(v.space);
  if (v.now) scrollToNow(ms);
  else chart.scrollToDataIndex(v.rightIndex, ms);
  if (v.cut || (j.fit && raw[0].time > j.t && !atStart)) notify(`That range has too many ${intervalLabel(view.interval)} bars to fit: showing its end. Pick a longer interval to see all of it.`, 4000);
  else if (atStart) notify(`The ${intervalLabel(view.interval)} history of ${market.symbol} starts ${formatDate({ timestamp: raw[0].time, type: 'crosshair' })}`, 4000);
  scheduleLegend();
  return undefined;
}

// The floating "Scroll to the latest bar" button: bottom right of the candle pane, while the last bar is
// out of view, a past window is shown or a Go-to load failed (not in replay: its toolbar has "Jump to
// real-time").
function syncToLatest() {
  const b = ui.toLatest;
  if (!b || !chart) return;
  const len = chart.getDataList().length;
  const show = !!len && replay.phase !== 'on' && (jump.past || (!!jump.next && !jump.loading) || chart.getVisibleRange().realTo < len);
  b.hidden = !show;
  const size = show ? chart.getSize(PANE_MAIN, 'main') : null;
  if (!size) return;
  b.style.left = `${size.left + size.width - 28 - 8}px`;
  b.style.top = `${size.top + size.height - 28 - 8}px`;
}

function openGoto() {
  if (!chart || !series.raw.length || (dlg && dlg.id === 'goto')) return; // its defaults come from the bars
  const iv = apiInterval(view.interval);
  const seconds = iv === '1s';
  const noTime = iv === 'D' || iv === 'W' || iv === 'M';
  const raw = series.raw;
  const vals = (ms) => inputValues(ms, timeParts, { seconds });
  const last = vals(raw[raw.length - 1].time);
  const vr = chart.getVisibleRange();
  const shown = [vals(raw[Math.max(0, Math.min(raw.length - 1, vr.from))].time), vals(raw[Math.max(0, Math.min(raw.length, vr.to) - 1)].time)];
  const today = inputValues(Date.now(), timeParts).date;
  // A remembered HH:MM:SS (from 1 s bars) is cut to HH:MM elsewhere.
  const memTime = (v, dflt) => (v === null || v === undefined ? dflt : seconds ? v : v.replace(/^(\d{1,2}:\d{2}):\d{2}$/, '$1'));
  // On 1 s bars a remembered time older than the data source's 24 h would only fail: the defaults instead.
  const usable = (m) => !!m && !!m.date && (!seconds || !checkGoto({ tab: 'date', date: m.date, time: m.time, interval: iv, partsAt: timeParts, now: Date.now() + axisLbl.offset }).error);
  const memDate = usable(jumpMem.date) ? jumpMem.date : null;
  const memRange = usable(jumpMem.from) ? { from: jumpMem.from, to: jumpMem.to } : null;
  let tab = jumpMem.tab;
  let panes = null;
  const box = openDialog('goto', 'Go to', (body, foot) => {
    const dateIn = (name, label, value) => el('input', { type: 'date', class: 'txt', name, 'aria-label': label, min: '2000-01-01', max: today, value });
    const timeIn = (name, label, value) => el('input', { type: 'text', class: 'txt', name, 'aria-label': label, inputmode: 'numeric', maxlength: seconds ? '8' : '5',
      placeholder: seconds ? 'HH:MM:SS' : 'HH:MM', autocomplete: 'off', value, disabled: noTime });
    const from = memRange ? memRange.from : shown[0];
    const to = memRange ? memRange.to : shown[1];
    const ins = {
      date: dateIn('date', 'Date', memDate ? memDate.date : last.date),
      time: timeIn('time', 'Time', memTime(memDate && memDate.time, last.time)),
      fromDate: dateIn('fromDate', 'From date', from.date),
      fromTime: timeIn('fromTime', 'From time', memTime(from.time, shown[0].time)),
      toDate: dateIn('toDate', 'To date', to.date),
      toTime: timeIn('toTime', 'To time', memTime(to.time, shown[1].time)),
    };
    const err = el('div', { class: 'dlg-err', role: 'alert' });
    const nav = el('div', { class: 'dtabs row', role: 'tablist' });
    panes = {
      date: el('div', { class: 'dpane', 'data-tab': 'date' }, [el('div', { class: 'fld-row' }, [field('Date', ins.date), field('Time', ins.time)])]),
      range: el('div', { class: 'dpane', 'data-tab': 'range' }, [
        el('div', { class: 'fld-row' }, [field('From', ins.fromDate), field('Time', ins.fromTime)]),
        el('div', { class: 'fld-row' }, [field('To', ins.toDate), field('Time', ins.toTime)]),
      ]),
    };
    const show = (id, focus) => {
      tab = id;
      for (const b of nav.children) b.setAttribute('aria-selected', String(b.dataset.tab === id));
      for (const [k, p] of Object.entries(panes)) p.hidden = k !== id;
      const first = focus && panes[id].querySelector('input:not([disabled])');
      if (first) first.focus();
    };
    for (const [id, label] of [['date', 'Date'], ['range', 'Custom range']]) {
      nav.append(el('button', { type: 'button', class: 'dtab', role: 'tab', 'data-tab': id, text: label, onclick: () => show(id, true) }));
    }
    const submit = () => {
      const v = (n) => ins[n].value;
      const res = checkGoto({ tab, date: v('date'), time: v('time'), from: { date: v('fromDate'), time: v('fromTime') }, to: { date: v('toDate'), time: v('toTime') },
        interval: iv, partsAt: timeParts, now: Date.now() + axisLbl.offset, fmt: (ms) => formatDate({ timestamp: ms, type: 'crosshair' }) });
      for (const i of Object.values(ins)) i.classList.remove('bad');
      if (res.error) {
        for (const n of res.fields) ins[n].classList.add('bad');
        err.textContent = res.error;
        return;
      }
      // Only the tab used: the other keeps its defaults (the latest bar, the bars in view).
      if (tab === 'range') Object.assign(jumpMem, { tab, from: { date: v('fromDate'), time: v('fromTime') }, to: { date: v('toDate'), time: v('toTime') } });
      else Object.assign(jumpMem, { tab, date: { date: v('date'), time: v('time') } });
      closeDialog();
      goTo(res).catch((e) => console.warn(LOG, 'go to failed', e));
    };
    body.append(nav, panes.date, panes.range, el('div', { class: 'fld-h', text: `Times are in ${tzLabel()}` }));
    if (noTime) body.append(el('div', { class: 'fld-h', text: 'Daily, weekly and monthly bars have no time of day' }));
    body.append(err);
    body.addEventListener('input', guard((e) => {
      e.target.classList.remove('bad');
      err.textContent = '';
    }));
    show(tab, false);
    foot.append(button('Cancel', closeDialog), button('Go to', submit, 'primary'));
    // Enter in a field goes (on a tab or button it presses that, as buttons do); Esc closes (the page's handler).
    body.addEventListener('keydown', guard((e) => {
      if (e.key !== 'Enter' || !e.target.closest('input')) return;
      e.preventDefault();
      submit();
    }));
  }, { cls: 'small' });
  // openDialog focuses the first input in the DOM, which may be in the hidden pane.
  setTimeout(guard(() => {
    const first = dlg && dlg.box === box && panes[tab].querySelector('input:not([disabled])');
    if (first) first.focus();
  }), 0);
}

// ── Popovers ─────────────────────────────────────────────────────────────────────────────────

let pop = null; // { box, anchor, id }

function closePop() {
  if (!pop) return;
  if (pop.cleanup) guard(pop.cleanup)();
  pop.box.remove();
  if (pop.anchor) pop.anchor.classList.remove('is-open');
  pop = null;
}

function openPop(id, anchor, build, { side = false } = {}) {
  if (pop && pop.id === id) return closePop();
  closePop();
  const box = el('div', { class: 'pop', role: 'menu', 'data-pop': id });
  build(box);
  ui.pops.append(box);
  const r = anchor.getBoundingClientRect();
  const W = window.innerWidth;
  const H = window.innerHeight;
  const bw = box.offsetWidth;
  const bh = box.offsetHeight;
  let left = side ? r.right + 4 : r.left;
  let top = side ? r.top : r.bottom + 4;
  left = Math.max(4, Math.min(left, W - bw - 4));
  top = Math.max(4, Math.min(top, H - bh - 4));
  box.style.left = `${left}px`;
  box.style.top = `${top}px`;
  anchor.classList.add('is-open');
  pop = { box, anchor, id, rebuild: () => box.replaceChildren() || build(box) };
}

function item(label, { active = false, disabled = false, icon = null, hint = null, onclick, check = false, toggle = null } = {}) {
  const b = el('button', { type: 'button', class: 'item' + (active ? ' is-active' : '') + (toggle === true ? ' is-on' : ''), role: 'menuitem', disabled });
  if (check) b.append(el('span', { class: 'chk', html: BAR.check }));
  if (icon) b.append(el('span', { html: icon }));
  b.append(el('span', { class: 'grow', text: label }));
  if (hint) b.append(el('span', { class: 'hint', text: hint }));
  if (toggle !== null) b.append(el('span', { class: 'switch', 'aria-hidden': 'true' }));
  if (onclick && !disabled) b.addEventListener('click', guard(onclick));
  return b;
}

// ── Top toolbar ──────────────────────────────────────────────────────────────────────────────

const bar = {}; // buttons kept between renders

function buildBar() {
  bar.more = el('button', { type: 'button', class: 'btn more', title: 'More intervals', 'aria-label': 'More intervals', html: BAR.caret,
    onclick: () => openPop('intervals', bar.more, buildIntervalPop) });
  bar.indicators = el('button', { type: 'button', class: 'btn icon', title: 'Indicators', 'aria-label': 'Indicators', html: BAR.indicators,
    onclick: () => openIndicatorsDialog() });
  bar.chartType = el('button', { type: 'button', class: 'btn icon', title: 'Chart type', 'aria-label': 'Chart type', html: BAR.chartType,
    onclick: () => openPop('chartType', bar.chartType, buildChartTypePop) });
  bar.display = el('button', { type: 'button', class: 'btn icon', title: 'Display settings', 'aria-label': 'Display settings', html: BAR.display,
    onclick: () => openPop('display', bar.display, buildDisplayPop) });
  bar.formula = el('button', { type: 'button', class: 'btn icon', title: 'Custom formula', 'aria-label': 'Custom formula', html: BAR.formula, onclick: openFormulaDialog });
  bar.settings = el('button', { type: 'button', class: 'btn icon', title: 'Chart settings', 'aria-label': 'Chart settings', html: BAR.settings, onclick: () => openSettingsDialog() });
  bar.templates = el('button', { type: 'button', class: 'btn icon', title: 'Templates', 'aria-label': 'Templates', html: BAR.templates,
    onclick: () => (pop && pop.id === 'templates' ? closePop() : openTemplates()) });
  bar.replay = el('button', { type: 'button', class: 'btn icon', title: 'Bar replay', 'aria-label': 'Bar replay', html: BAR.replay, onclick: toggleReplay });
  bar.priceText = el('span', { text: 'Last Traded Price' });
  bar.price = el('button', { type: 'button', class: 'btn price', title: 'Price source of the chart', 'aria-label': 'Price source' }, [bar.priceText, el('span', { html: BAR.caret })]);
  bar.price.addEventListener('click', guard(() => openPop('price', bar.price, buildPricePop)));
  // Toolbar order: indicators, display settings, chart type, custom formula, settings — then ours.
  ui.tools.append(bar.indicators, bar.display, bar.chartType, bar.formula, bar.settings, bar.templates, bar.replay, bar.price);
  bar.shot = el('button', { type: 'button', class: 'btn icon', title: 'Screenshot', 'aria-label': 'Screenshot', html: BAR.screenshot, onclick: screenshot });
  bar.full = el('button', { type: 'button', class: 'btn icon', title: 'Fullscreen', 'aria-label': 'Fullscreen', html: BAR.fullscreen, onclick: toggleFullscreen });
  ui.barRight.append(bar.shot, bar.full);
}

function renderBar() {
  const order = TL.TV_INTERVALS.map((i) => i.code);
  const shown = order.filter((c) => view.pinned.includes(c));
  if (!shown.includes(view.interval)) shown.push(view.interval);
  const btns = shown.map((code) =>
    el('button', { type: 'button', class: 'btn iv' + (code === view.interval ? ' is-active' : ''), 'data-code': code,
      disabled: code === '1S' && !view.secondsOk, title: code === '1S' && !view.secondsOk ? '1-second bars: perpetual last price only' : null,
      text: intervalLabel(code), onclick: () => savePrefs({ tvInterval: code }) }));
  ui.intervals.replaceChildren(...btns, bar.more);
  bar.price.hidden = !market.linear;
  bar.priceText.textContent = view.source === 'mark' ? 'Mark Price' : 'Last Traded Price';
}

function buildIntervalPop(box) {
  let editing = false;
  const grid = el('div', { class: 'grid' });
  const paint = () => {
    grid.classList.toggle('editing', editing);
    grid.replaceChildren(...TL.TV_INTERVALS.map(({ code, label }) => {
      const pinned = view.pinned.includes(code);
      return el('button', { type: 'button', class: 'chip' + (code === view.interval && !editing ? ' is-active' : '') + (pinned ? ' is-pinned' : ''),
        'data-code': code, text: label, disabled: !editing && code === '1S' && !view.secondsOk,
        onclick: () => {
          if (!editing) {
            savePrefs({ tvInterval: code });
            closePop();
            return;
          }
          const next = pinned ? view.pinned.filter((c) => c !== code) : view.pinned.concat(code);
          if (next.length) savePrefs({ tvPinned: next });
          setTimeout(paint, 0);
        } });
    }));
  };
  const edit = el('button', { type: 'button', class: 'link', text: 'Edit' });
  edit.addEventListener('click', guard(() => {
    editing = !editing;
    edit.textContent = editing ? 'Done' : 'Edit';
    paint();
  }));
  paint();
  box.append(el('div', { class: 'pop-title', text: 'Intervals' }), grid, el('div', { class: 'pop-foot' }, [el('span', { text: 'Pin intervals to the bar' }), edit]));
}

function buildChartTypePop(box) {
  for (const t of TL.TV_CHART_TYPES) {
    const ct = CHART_TYPES[t.code];
    if (!ct) continue;
    box.append(item(t.label, { active: view.chartType === t.code, icon: TYPES[ct.icon], onclick: () => { closePop(); savePrefs({ tvChartType: t.code }); } }));
  }
}

function buildDisplayPop(box) {
  const canMark = market.linear && view.source === 'last';
  box.append(el('div', { class: 'pop-title', text: 'Display settings' }));
  box.append(item('Mark Price', { toggle: view.showMark, disabled: !canMark, hint: canMark ? null : market.linear ? 'with Last Traded Price' : 'perpetuals only',
    onclick: () => savePrefs({ showMark: !settings.showMark }) }));
}

function buildPricePop(box) {
  box.append(item('Last Traded Price', { active: view.source === 'last', check: true, onclick: () => { closePop(); savePrefs({ priceSource: 'last' }); } }));
  box.append(item('Mark Price', { active: view.source === 'mark', check: true, onclick: () => { closePop(); savePrefs({ priceSource: 'mark' }); } }));
}

// ── Drawing toolbar ──────────────────────────────────────────────────────────────────────────
//
// [cursor modes] [lines] [fib & gann] [patterns] [forecasting] [shapes] [annotation] | [measure]
// [zoom in] | [magnet] [stay in drawing mode] [lock all] [hide all] [remove ▾]. A group button draws
// its last used tool; its ▸ (or a long press) opens the group's flyout with names, shortcuts and stars.

const side = {}; // buttons
const ICON22 = (svg28) => svg28.replace('width="28" height="28"', 'width="22" height="22"');

function toolButton(id, glyph, title, onclick, arrow) {
  const b = el('div', { class: 'tool', 'data-tool': id, role: 'button', tabindex: '0', title, 'aria-label': title });
  b.append(el('span', { class: 'glyph', html: glyph }));
  let pressTimer = 0;
  let longPressed = false;
  b.addEventListener('pointerdown', guard((e) => {
    if (!arrow || e.button !== 0 || e.target.closest('.arrow')) return;
    longPressed = false;
    pressTimer = setTimeout(() => {
      longPressed = true;
      arrow(b);
    }, 450);
  }));
  const stop = () => clearTimeout(pressTimer);
  b.addEventListener('pointerup', stop);
  b.addEventListener('pointerleave', stop);
  b.addEventListener('click', guard((e) => {
    if (e.target.closest('.arrow') || longPressed) return;
    onclick();
  }));
  b.addEventListener('keydown', guard((e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      onclick();
    } else if (e.key === 'ArrowRight' && arrow) {
      e.preventDefault();
      arrow(b);
    }
  }));
  if (arrow) {
    const a = el('span', { class: 'arrow', html: SIDE.chevron, title: 'More tools' });
    a.addEventListener('click', guard((e) => {
      e.stopPropagation();
      arrow(b);
    }));
    b.append(a);
  }
  return b;
}

function groupFlyout(g, anchor) {
  openPop(`tools-${g.id}`, anchor, (box) => {
    box.classList.add('flyout');
    box.append(el('div', { class: 'pop-title', text: g.label }));
    for (const t of g.tools) {
      const row = el('div', { class: 'frow', 'data-tool': t.name });
      row.append(
        el('button', { type: 'button', class: 'item grow' + (draw.tool === t.name ? ' is-active' : ''), title: t.label, onclick: () => startTool(t.name) },
          [el('span', { class: 'ficon', html: ICON22(TOOL_ICONS[t.name]) }), el('span', { class: 'grow', text: t.label }), t.shortcut ? el('span', { class: 'hint', text: shortcutText(t.shortcut) }) : null]),
        el('button', { type: 'button', class: 'star' + (draw.favs.includes(t.name) ? ' is-on' : ''), title: draw.favs.includes(t.name) ? 'Remove from favourites' : 'Add to favourites',
          'aria-label': `Favourite ${t.label}`, html: draw.favs.includes(t.name) ? TOOL_ICONS.starOn : TOOL_ICONS.star,
          onclick: (e) => {
            e.stopPropagation();
            toggleFav(t.name);
            const on = draw.favs.includes(t.name);
            e.currentTarget.classList.toggle('is-on', on);
            e.currentTarget.innerHTML = on ? TOOL_ICONS.starOn : TOOL_ICONS.star;
          } }),
      );
      box.append(row);
    }
  }, { side: true });
}

function cursorFlyout(anchor) {
  openPop('tools-cursor', anchor, (box) => {
    box.classList.add('flyout');
    box.append(el('div', { class: 'pop-title', text: 'Cursors' }));
    for (const [m, l] of CURSOR_MODES) {
      box.append(item(l, { active: draw.tool === 'cursor' && draw.mode === m, icon: ICON22(TOOL_ICONS[m]), onclick: () => { closePop(); setCursorMode(m); } }));
    }
  }, { side: true });
}


function buildSide() {
  side.cursor = toolButton('cursor', TOOL_ICONS.cross, 'Cross', () => setCursorMode(draw.mode), cursorFlyout);
  ui.side.append(side.cursor);
  side.groups = {};
  for (const g of TOOL_GROUPS) {
    // The emoji group shows the last used emoji; its ▸ opens the emoji picker.
    const isEmoji = g.id === 'emoji';
    const btn = isEmoji
      ? toolButton(g.id, '', 'Emoji', () => startTool('tlEmoji'), emojiFlyout)
      : toolButton(g.id, TOOL_ICONS[draw.last[g.id]], TOOLS[draw.last[g.id]].label, () => startTool(draw.last[g.id]), (anchor) => groupFlyout(g, anchor));
    if (isEmoji) btn.querySelector('.glyph').append(el('span', { class: 'emo-glyph', 'aria-hidden': 'true', text: emoji.last }));
    side.groups[g.id] = btn;
    ui.side.append(btn);
  }
  ui.side.append(el('div', { class: 'side-sep', 'aria-hidden': 'true' }));
  side.measure = toolButton('measure', TOOL_ICONS.measure, 'Measure (Shift+click on the chart)', () => (draw.tool === 'tlMeasure' ? setCursorMode(draw.mode) : (clearMeasure(), startTool('tlMeasure'))));
  side.zoom = toolButton('zoom', TOOL_ICONS.zoom, 'Zoom in (drag a box)', () => (draw.tool === 'tlZoomBox' ? setCursorMode(draw.mode) : startTool('tlZoomBox')));
  ui.side.append(side.measure, side.zoom, el('div', { class: 'side-sep', 'aria-hidden': 'true' }));
  side.magnet = toolButton('magnet', SIDE.magnet, 'Magnet', () => setMagnet(draw.magnet === 'normal' ? draw.magnetPick : 'normal'),
    (anchor) => openPop('magnet', anchor, (box) => {
      box.append(item('Weak magnet', { active: draw.magnet === 'weak_magnet', check: true, onclick: () => { closePop(); setMagnet('weak_magnet'); } }));
      box.append(item('Strong magnet', { active: draw.magnet === 'strong_magnet', check: true, onclick: () => { closePop(); setMagnet('strong_magnet'); } }));
      box.append(item('Off', { active: draw.magnet === 'normal', check: true, onclick: () => { closePop(); setMagnet('normal'); } }));
    }, { side: true }));
  side.stay = toolButton('stay', TOOL_ICONS.stay, 'Stay in drawing mode', () => {
    draw.stay = !draw.stay;
    renderSide();
    saveLayoutSoon();
  });
  side.lock = toolButton('lock', SIDE.unlock, 'Lock all drawings', () => setLocked(!draw.locked));
  side.hide = toolButton('hide', SIDE.eye, 'Hide all drawings', () => setHidden(!draw.hidden));
  side.remove = toolButton('remove', SIDE.trash, 'Remove', () => openRemoveMenu(side.remove), openRemoveMenu);
  ui.side.append(side.magnet, side.stay, side.lock, side.hide, side.remove);
}

function openRemoveMenu(anchor) {
  const nD = chart.getOverlays({ groupId: GROUP_DRAW }).length;
  const nI = chart.getIndicators().filter((i) => INDICATOR_NAMES.has(i.name) || isFx(i)).length;
  openPop('remove', anchor, (box) => {
    box.append(item(`Remove ${nD} drawing${nD === 1 ? '' : 's'}`, { disabled: !nD, onclick: () => { closePop(); removeAllDrawings(); } }));
    box.append(item(`Remove ${nI} indicator${nI === 1 ? '' : 's'}`, { disabled: !nI, onclick: () => { closePop(); removeAllIndicators(); } }));
    box.append(item('Remove all', { disabled: !nD && !nI, onclick: () => { closePop(); removeAllDrawings(); removeAllIndicators(); } }));
    box.append(el('div', { class: 'menu-sep' }));
    box.append(el('div', { class: 'pop-title', text: 'Keyboard' }));
    for (const [k, v] of [['Alt+T / H / J / V / C', 'trend, horizontal line / ray, vertical, cross'], ['Alt+F', 'fib retracement'], ['Alt+Shift+R', 'rectangle'], [`${ALT}R`, 'reset the price and time scales'], [`${ALT}G`, 'go to a date'],
      [`${MOD}Z / ${MOD}Shift+Z`, 'undo / redo'], [`${MOD}C / ${MOD}V`, 'copy / paste'], ['Del', 'remove selected'], ['Shift', '45° while drawing; Shift+click: measure'], ['Esc', 'cancel / finish path']]) {
      box.append(el('div', { class: 'help-row' }, [el('span', { class: 'kbd', text: k }), el('span', { text: v })]));
    }
  }, { side: true });
}

function renderSide() {
  if (!side.cursor) return;
  const onCursor = draw.tool === 'cursor';
  side.cursor.classList.toggle('is-active', onCursor);
  side.cursor.querySelector('.glyph').innerHTML = TOOL_ICONS[draw.mode];
  side.cursor.title = CURSOR_MODES.find((m) => m[0] === draw.mode)[1];
  side.cursor.setAttribute('aria-label', side.cursor.title);
  for (const g of TOOL_GROUPS) {
    const b = side.groups[g.id];
    const name = draw.last[g.id];
    if (g.id === 'emoji') {
      const e = b.querySelector('.emo-glyph');
      if (e && e.textContent !== emoji.last) e.textContent = emoji.last;
      b.title = `Emoji ${emoji.last}`;
      b.setAttribute('aria-label', 'Emoji');
    } else {
      b.querySelector('.glyph').innerHTML = TOOL_ICONS[name];
      b.title = TOOLS[name].label;
      b.setAttribute('aria-label', TOOLS[name].label);
    }
    b.dataset.current = name;
    b.classList.toggle('is-active', g.tools.some((t) => t.name === draw.tool));
  }
  side.measure.classList.toggle('is-active', draw.tool === 'tlMeasure');
  side.zoom.classList.toggle('is-active', draw.tool === 'tlZoomBox');
  side.magnet.classList.toggle('is-on', draw.magnet !== 'normal');
  side.magnet.querySelector('.glyph').innerHTML = draw.magnet === 'strong_magnet' || (draw.magnet === 'normal' && draw.magnetPick === 'strong_magnet') ? SIDE.magnetStrong : SIDE.magnet;
  side.magnet.title = draw.magnet === 'normal' ? 'Magnet' : draw.magnet === 'weak_magnet' ? 'Weak magnet (on)' : 'Strong magnet (on)';
  side.stay.classList.toggle('is-active', draw.stay);
  side.stay.setAttribute('aria-pressed', String(draw.stay));
  side.lock.classList.toggle('is-active', draw.locked);
  side.lock.querySelector('.glyph').innerHTML = draw.locked ? SIDE.lock : SIDE.unlock;
  side.lock.title = draw.locked ? 'Unlock all drawings' : 'Lock all drawings';
  side.hide.classList.toggle('is-active', draw.hidden);
  side.hide.querySelector('.glyph').innerHTML = draw.hidden ? SIDE.eyeOff : SIDE.eye;
  side.hide.title = draw.hidden ? 'Show all drawings' : 'Hide all drawings';
  ui.chart.dataset.cursor = draw.tool === 'cursor' ? draw.mode : 'draw';
  // Ruler / zoom box armed: a drag draws them instead of scrolling the chart.
  const boxTool = draw.tool === 'tlMeasure' || draw.tool === 'tlZoomBox';
  if (chart && chart.isScrollEnabled() === boxTool) chart.setScrollEnabled(!boxTool);
  renderFavs();
}

// Keyboard: shortcuts, undo/redo, copy/paste, Delete, Esc, Enter (finish a path).
function onDrawKey(e) {
  if (e.target && e.target.closest && e.target.closest('input, textarea, select, [contenteditable]')) return false;
  const mod = e.ctrlKey || e.metaKey;
  if (mod && !e.altKey && e.code === 'KeyZ') return historyKey(!e.shiftKey) || true;
  if (mod && !e.altKey && e.code === 'KeyY') return historyKey(false) || true;
  if (mod && !e.altKey && e.code === 'KeyC') return copySelected();
  if (mod && !e.altKey && e.code === 'KeyV') return !!paste();
  if ((e.key === 'Delete' || e.key === 'Backspace') && draw.selected && !mod) {
    removeDrawing(draw.selected);
    return true;
  }
  if (e.key === 'Enter' && draw.drawingId) return finishMulti();
  // Alt+R: reset the chart (both axes). Alt+Shift+R stays the rectangle tool.
  if (e.altKey && !mod && !e.shiftKey && e.code === 'KeyR') {
    resetView();
    return true;
  }
  // Alt+G: Go to (by the key's code: ⌥G types "©" on a Mac).
  if (e.altKey && !mod && !e.shiftKey && e.code === 'KeyG') {
    openGoto();
    return true;
  }
  if (e.altKey && !mod) {
    const t = Object.values(TOOLS).find((x) => x.shortcut && x.shortcut.code === e.code && !!x.shortcut.shift === e.shiftKey);
    if (t) {
      startTool(t.name);
      return true;
    }
  }
  return false;
}

// ── Bottom bar ───────────────────────────────────────────────────────────────────────────────

const bottom = {};

function buildBottom() {
  const ranges = RANGES.map(([code, interval, ms]) =>
    el('button', { type: 'button', class: 'rb', 'data-range': code, title: `${code} of ${intervalLabel(interval)} bars`, text: code,
      onclick: () => pickRange(code, interval, ms) }));
  bottom.goto = el('button', { type: 'button', class: 'rb', title: `Go to date (${ALT}G)`, 'aria-label': 'Go to date', html: BAR.goTo, onclick: () => openGoto() });
  bottom.clock = el('span', { class: 'clock' });
  bottom.pct = el('button', { type: 'button', class: 'rb', 'data-scale': 'percentage', title: 'Percent scale', text: '%',
    onclick: () => setScaleMode(scale.mode === 'percentage' ? 'normal' : 'percentage') });
  bottom.log = el('button', { type: 'button', class: 'rb', 'data-scale': 'logarithm', title: 'Logarithmic scale', text: 'log',
    onclick: () => setScaleMode(scale.mode === 'logarithm' ? 'normal' : 'logarithm') });
  bottom.auto = el('button', { type: 'button', class: 'rb', 'data-scale': 'auto', title: 'Auto-scale the price axis', text: 'auto', onclick: setAuto });
  ui.bottom.append(...ranges, el('span', { class: 'bsep' }), bottom.goto, el('span', { class: 'spacer' }), bottom.clock,
    el('span', { class: 'bsep r' }), bottom.pct, bottom.log, bottom.auto);
  tickClock();
  setInterval(guard(tickClock), 1000);
}

function tickClock() {
  if (!bottom.clock) return;
  const t = timeParts(Date.now());
  bottom.clock.textContent = `${pad2(t.h)}:${pad2(t.m)}:${pad2(t.s)} ${tzLabel()}`;
}

function renderBottom() {
  if (!bottom.pct) return;
  bottom.pct.classList.toggle('is-active', scale.mode === 'percentage');
  bottom.log.classList.toggle('is-active', scale.mode === 'logarithm');
  bottom.auto.classList.toggle('is-active', scale.auto);
}

// ── Screenshot, fullscreen ───────────────────────────────────────────────────────────────────

async function screenshot() {
  closePop();
  const bg = colors().bg;
  const url = chart.getConvertPictureUrl(true, 'png', bg);
  const img = new Image();
  img.src = url;
  await img.decode();
  const box = ui.chart.getBoundingClientRect();
  const scaleX = img.naturalWidth / box.width;
  const canvas = document.createElement('canvas');
  canvas.width = img.naturalWidth;
  canvas.height = img.naturalHeight;
  const ctx = canvas.getContext('2d');
  ctx.drawImage(img, 0, 0);
  ctx.scale(scaleX, scaleX);
  // The legend is HTML: paint its rows and their coloured text runs onto the picture.
  for (const row of ui.legend.querySelectorAll('.lg-row')) {
    const r = row.getBoundingClientRect();
    ctx.fillStyle = getComputedStyle(row).backgroundColor;
    ctx.fillRect(r.left - box.left, r.top - box.top, r.width, r.height);
    for (const s of row.querySelectorAll('span')) {
      if (s.children.length || !s.textContent) continue;
      const sr = s.getBoundingClientRect();
      const cs = getComputedStyle(s);
      ctx.font = `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
      ctx.fillStyle = cs.color;
      ctx.textBaseline = 'middle';
      ctx.fillText(s.textContent, sr.left - box.left + parseFloat(cs.paddingLeft || '0'), sr.top - box.top + sr.height / 2);
    }
  }
  const stamp = new Date().toISOString().replace(/\.\d+Z$/, 'Z').replace(/:/g, '-');
  const a = el('a', { href: canvas.toDataURL('image/png'), download: `${market.symbol}-${stamp}.png` });
  document.body.append(a);
  a.click();
  a.remove();
}

function toggleFullscreen() {
  closePop();
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  else document.documentElement.requestFullscreen().catch((e) => console.info(LOG, 'fullscreen unavailable:', (e && e.message) || e));
}

function onFullscreenChange() {
  const on = !!document.fullscreenElement;
  bar.full.innerHTML = on ? BAR.exitFullscreen : BAR.fullscreen;
  bar.full.title = on ? 'Exit fullscreen' : 'Fullscreen';
}

// ── Dialogs (our own: templates' name prompt, custom formula, chart settings) ────────────────

let dlg = null; // { back, box, id, onClose }

function closeDialog() {
  if (!dlg) return;
  const d = dlg;
  dlg = null;
  d.back.remove();
  if (d.onClose) guard(d.onClose)();
}

// A modal dialog over the chart page: head (title, ×), body built by build(body, footer), footer.
function openDialog(id, title, build, { cls = '', onClose = null } = {}) {
  closeDialog();
  closePop();
  const back = el('div', { class: 'dlg-back' });
  const box = el('div', { class: `dlg ${cls}`.trim(), role: 'dialog', 'aria-modal': 'true', 'aria-label': title, 'data-dlg': id });
  const head = el('div', { class: 'dlg-head' }, [
    el('span', { class: 'dlg-title', text: title }),
    el('button', { type: 'button', class: 'dlg-x', title: 'Close', 'aria-label': 'Close', html: BAR.close, onclick: closeDialog }),
  ]);
  const body = el('div', { class: 'dlg-body' });
  const foot = el('div', { class: 'dlg-foot' });
  build(body, foot);
  box.append(head, body);
  if (foot.childNodes.length) box.append(foot);
  back.append(box);
  back.addEventListener('pointerdown', guard((e) => {
    if (e.target === back) closeDialog();
  }));
  // Tab cycles inside the dialog: past its last control focus would leave the frame for the trading page,
  // where Esc no longer reaches the dialog and Enter / Space press the page's buttons.
  box.addEventListener('keydown', guard((e) => {
    if (e.key !== 'Tab') return;
    const all = [...box.querySelectorAll('button, input, select, textarea, [tabindex]')].filter((x) => !x.disabled && x.tabIndex >= 0 && x.getClientRects().length);
    if (!all.length) return;
    const i = all.indexOf(document.activeElement);
    const to = e.shiftKey ? (i <= 0 ? all[all.length - 1] : null) : i === all.length - 1 || i < 0 ? all[0] : null;
    if (!to) return;
    e.preventDefault();
    to.focus();
  }));
  ui.pops.append(back);
  dlg = { back, box, id, onClose };
  const first = box.querySelector('input, select, textarea, button.primary');
  if (first) setTimeout(() => first.focus(), 0);
  return box;
}

function field(label, control, hint) {
  return el('label', { class: 'fld' }, [el('span', { class: 'fld-l', text: label }), control, hint ? el('span', { class: 'fld-h', text: hint }) : null]);
}

function button(text, onclick, cls = '') {
  return el('button', { type: 'button', class: `dbtn ${cls}`.trim(), text, onclick });
}

// Name prompt (templates): resolves the trimmed name, or null when cancelled.
function askName(title, value, onOk) {
  openDialog('name', title, (body, foot) => {
    const input = el('input', { type: 'text', class: 'txt', maxlength: '40', value: value || '', 'aria-label': 'Name', placeholder: 'Template name' });
    const err = el('div', { class: 'dlg-err', role: 'alert' });
    const ok = async () => {
      const name = input.value.replace(/\s+/g, ' ').trim();
      if (!name) {
        err.textContent = 'Enter a name';
        return;
      }
      try {
        await onOk(name);
        closeDialog();
      } catch (e) {
        err.textContent = (e && e.message) || String(e);
      }
    };
    input.addEventListener('keydown', guard((e) => {
      if (e.key === 'Enter') ok();
    }));
    body.append(field('Name', input), err);
    foot.append(button('Cancel', closeDialog), button('Save', ok, 'primary'));
  }, { cls: 'small' });
}

// ── Templates (indicators with their parameters, formulas, chart type, price source, mark line,
//    scale mode and chart settings; shared by every symbol) ─────────────────────────────────────

const templates = createTemplateStore();
const STARTERS = [
  { id: 'starter-default', name: 'Default', data: { indicators: [], formulas: [], chartType: 1, priceSource: 'last', showMark: true, scale: 'normal', chart: CHART_SETTINGS_DEFAULTS } },
  { id: 'starter-trend', name: 'Trend: EMA 20/50/200 + MACD', data: { indicators: [{ name: 'EMA', main: true, calcParams: [20, 50, 200] }, { name: 'MACD', main: false }], formulas: [] } },
  { id: 'starter-momentum', name: 'Momentum: RSI 14 + KDJ', data: { indicators: [{ name: 'RSI', main: false, calcParams: [14] }, { name: 'KDJ', main: false }], formulas: [] } },
  { id: 'starter-bands', name: 'Bollinger Bands 20 2', data: { indicators: [{ name: 'BOLL', main: true, calcParams: [20, 2] }], formulas: [] } },
];

function templateData() {
  return {
    v: 1,
    indicators: userIndicators(),
    formulas: userFormulas(),
    chartType: view.chartType,
    priceSource: view.source,
    showMark: !!settings.showMark,
    scale: scale.mode,
    chart: templateChartSettings(),
  };
}

// The chart settings a template keeps: all but the indicators dialog's favourites (the user's, not a look).
function templateChartSettings() {
  const c = Object.assign({}, cs);
  delete c.favIndicators;
  return c;
}

// Applies a template (validated again here: it may come from storage).
function applyTemplate(data) {
  if (!data || typeof data !== 'object') return;
  if (replay.phase !== 'off') exitReplay();
  if (Array.isArray(data.indicators) || Array.isArray(data.formulas)) {
    removeAllUserIndicators();
    for (const i of (Array.isArray(data.indicators) ? data.indicators : []).slice(0, MAX_USER_INDICATORS)) addIndicatorEntry(i, false);
    for (const f of (Array.isArray(data.formulas) ? data.formulas : []).slice(0, FX_SLOTS)) addFormula(f, false);
  }
  if (['normal', 'percentage', 'logarithm'].includes(data.scale)) setScaleMode(data.scale, false);
  if (data.chart && typeof data.chart === 'object') {
    // Favourites stay the user's; a template saved before the baseline level existed keeps the current one.
    const next = validChartSettings(Object.assign({ baselinePct: cs.baselinePct }, data.chart));
    next.favIndicators = (cs.favIndicators || []).slice();
    setChartSettings(next, true);
  }
  const prefs = {};
  if (TL.TV_CHART_TYPES.some((t) => t.code === data.chartType)) prefs.tvChartType = data.chartType;
  if (market.linear && (data.priceSource === 'last' || data.priceSource === 'mark')) prefs.priceSource = data.priceSource;
  if (typeof data.showMark === 'boolean') prefs.showMark = data.showMark;
  if (Object.keys(prefs).length) savePrefs(prefs);
  saveLayoutSoon();
  scheduleLegend();
}

async function openTemplates() {
  let list = [];
  try {
    list = await templates.list();
  } catch (e) {
    console.warn(LOG, 'reading templates failed', e);
  }
  openPop('templates', bar.templates, (box) => {
    box.classList.add('tpl');
    box.append(item('Save template…', { onclick: () => askName('Save template', '', (name) => templates.save(name, templateData())) }));
    box.append(el('div', { class: 'pop-title', text: 'My templates' }));
    if (!list.length) box.append(el('div', { class: 'pop-empty', text: 'No saved templates yet' }));
    for (const t of list) {
      const row = el('div', { class: 'trow', 'data-template': t.name });
      row.append(
        el('button', { type: 'button', class: 'item grow', text: t.name, title: `Apply "${t.name}"`, onclick: () => { closePop(); applyTemplate(t.data); } }),
        el('button', { type: 'button', class: 'ticon', title: 'Rename', 'aria-label': `Rename ${t.name}`, html: BAR.edit,
          onclick: () => askName('Rename template', t.name, (name) => templates.rename(t.id, name)) }),
        el('button', { type: 'button', class: 'ticon', title: 'Delete', 'aria-label': `Delete ${t.name}`, html: BAR.trash,
          onclick: () => templates.remove(t.id).then(guard(() => { closePop(); openTemplates(); })) }),
      );
      box.append(row);
    }
    box.append(el('div', { class: 'pop-title', text: 'Starters' }));
    for (const t of STARTERS) box.append(item(t.name, { onclick: () => { closePop(); applyTemplate(t.data); } }));
  });
}

// ── Bar replay ───────────────────────────────────────────────────────────────────────────────
//
// 'pick': the user clicks a bar (or picks first visible / 1D / 1W ago); 'on': the chart is reloaded
// with the bars up to that one and the rest are fed through the live-bar callback one by one.
// Live bars are not subscribed meanwhile; exiting reloads the chart live.

const SPEEDS = [0.5, 1, 3, 10]; // bars per second
const replay = { phase: 'off', full: [], idx: 0, timer: 0, speed: 1, push: null };

function toggleReplay() {
  if (replay.phase === 'off') {
    if (!series.raw.length) return;
    if (draw.drawingId || draw.tool !== 'cursor') setCursorMode(draw.mode); // the pick click must not place a point
    replay.phase = 'pick';
  } else {
    exitReplay();
  }
  renderReplay();
}

function replayStartAt(index) {
  if (replay.phase !== 'pick') return;
  const raw = series.raw.slice(); // as the server sent them (not Heikin Ashi)
  const i = Math.max(1, Math.min(raw.length - 2, Math.floor(index)));
  if (!(raw.length > 2)) return;
  replay.full = raw;
  replay.idx = i;
  replay.phase = 'on';
  replay.push = null;
  stopMarkLive();
  chart.resetData(); // initBars/subscribeMain serve the replay
  renderReplay();
}

// Index of the bar under a page point (from the pointer position, else the crosshair's).
function barIndexAt(clientX, clientY) {
  try {
    const r = ui.chart.getBoundingClientRect();
    const pt = chart.convertFromPixel([{ x: clientX - r.left, y: clientY - r.top }], { paneId: PANE_MAIN, absolute: true });
    const p = Array.isArray(pt) ? pt[0] : pt;
    if (p && Number.isFinite(p.dataIndex)) return Math.round(p.dataIndex);
  } catch {
    /* fall back to the crosshair */
  }
  return hoverIndex;
}

function replayPick(which) {
  const list = series.raw;
  if (!list.length) return;
  const last = list[list.length - 1].time;
  let idx = 0;
  if (which === 'visible') idx = chart.getVisibleRange().from;
  else {
    const t = last - (which === 'week' ? 7 : 1) * 86400e3;
    idx = list.findIndex((b) => b.time >= t);
    if (idx < 0) idx = 0;
  }
  replayStartAt(idx);
}

function replayStep() {
  if (replay.phase !== 'on' || !replay.push) return false;
  if (replay.idx >= replay.full.length - 1) {
    replayPause();
    return false;
  }
  replay.idx++;
  replay.push(replay.full[replay.idx]);
  renderReplay();
  return true;
}

function replayPlay() {
  if (replay.phase !== 'on' || replay.timer) return;
  replay.timer = setInterval(guard(() => replayStep()), 1000 / replay.speed);
  renderReplay();
}

function replayPause() {
  clearInterval(replay.timer);
  replay.timer = 0;
  renderReplay();
}

function replaySpeed() {
  replay.speed = SPEEDS[(SPEEDS.indexOf(replay.speed) + 1) % SPEEDS.length];
  if (replay.timer) {
    replayPause();
    replayPlay();
  }
  renderReplay();
}

// Leaves replay (also "jump to real-time"); reload = false when the caller reloads the chart anyway.
function exitReplay(reload = true) {
  clearInterval(replay.timer);
  const was = replay.phase;
  replay.timer = 0;
  replay.phase = 'off';
  replay.full = [];
  replay.push = null;
  if (was === 'on' && reload) {
    leaveJump(); // replay always exits to the live chart
    chart.resetData();
    scrollToNow();
  }
  renderReplay();
}

function renderReplay() {
  if (!bar.replay) return;
  syncCountdown(); // none during replay
  bar.replay.classList.toggle('is-active', replay.phase !== 'off');
  bar.replay.title = replay.phase === 'off' ? 'Bar replay' : 'Exit bar replay';
  ui.chart.classList.toggle('picking', replay.phase === 'pick');
  let box = document.getElementById('replay');
  if (replay.phase === 'off') {
    if (box) box.remove();
    scheduleLegend();
    return;
  }
  if (!box) {
    box = el('div', { id: 'replay', class: 'replay', role: 'toolbar', 'aria-label': 'Bar replay' });
    ui.chart.parentElement.append(box);
  }
  const b = (cls, label, html, onclick, extra = {}) => el('button', Object.assign({ type: 'button', class: `rp ${cls}`, title: label, 'aria-label': label, html, onclick }, extra));
  if (replay.phase === 'pick') {
    box.replaceChildren(
      el('span', { class: 'rp-text', text: 'Click a bar to start replay, or' }),
      el('button', { type: 'button', class: 'rp rp-t', 'data-pick': 'visible', text: 'First visible', onclick: () => replayPick('visible') }),
      el('button', { type: 'button', class: 'rp rp-t', 'data-pick': 'day', text: '1D ago', onclick: () => replayPick('day') }),
      el('button', { type: 'button', class: 'rp rp-t', 'data-pick': 'week', text: '1W ago', onclick: () => replayPick('week') }),
      b('rp-exit', 'Cancel replay', BAR.close, () => exitReplay()),
    );
  } else {
    const cur = replay.full[replay.idx];
    box.replaceChildren(
      b('rp-play', replay.timer ? 'Pause' : 'Play', replay.timer ? BAR.pause : BAR.play, () => (replay.timer ? replayPause() : replayPlay())),
      b('rp-step', 'Step forward', BAR.stepForward, () => { replayPause(); replayStep(); }),
      el('button', { type: 'button', class: 'rp rp-t rp-speed', title: 'Speed (bars per second)', text: `${replay.speed}×`, onclick: replaySpeed }),
      el('span', { class: 'rp-text', text: cur ? formatDate({ timestamp: cur.time, type: 'crosshair' }) : '' }),
      b('rp-live', 'Jump to real-time', BAR.toLive, () => exitReplay()),
      b('rp-exit', 'Exit replay', BAR.close, () => exitReplay()),
    );
  }
  scheduleLegend();
}

// ── Custom formula dialog ────────────────────────────────────────────────────────────────────

function openFormulaDialog() {
  openDialog('formula', 'Custom formula', (body, foot) => {
    const used = chart.getIndicators().filter(isFx).length;
    const name = el('input', { type: 'text', class: 'txt', maxlength: '30', value: 'fx', 'aria-label': 'Name' });
    const src = el('input', { type: 'text', class: 'txt mono', maxlength: String(MAX_FORMULA_LENGTH), placeholder: 'e.g. ema(close, 50) - ema(close, 200)', 'aria-label': 'Formula', spellcheck: 'false' });
    const where = el('select', { class: 'sel', 'aria-label': 'Plot on' }, [new Option('Price pane', 'main'), new Option('New pane', 'sub')]);
    const color = el('input', { type: 'color', class: 'clr', value: FX_COLORS[used % FX_COLORS.length], 'aria-label': 'Colour' });
    const msg = el('div', { class: 'dlg-err', role: 'alert' });
    const check = () => {
      const e = src.value.trim() ? formulaError(src.value) : null;
      msg.textContent = e || '';
      msg.classList.toggle('ok', !e && !!src.value.trim());
      if (!e && src.value.trim()) msg.textContent = 'Formula OK';
      return e;
    };
    src.addEventListener('input', guard(check));
    const add = () => {
      if (!src.value.trim()) {
        msg.textContent = 'Type a formula';
        msg.classList.remove('ok');
        return;
      }
      if (check()) return;
      const err = addFormula({ label: name.value, formula: src.value, color: color.value, main: where.value === 'main' });
      if (err) {
        msg.textContent = err;
        msg.classList.remove('ok');
        return;
      }
      closeDialog();
    };
    src.addEventListener('keydown', guard((e) => {
      if (e.key === 'Enter') add();
    }));
    body.append(
      field('Formula', src, 'open high low close volume · + − × ÷ ^ ( ) · sma ema wma rsi stdev highest lowest ref(x, n) abs min max log sqrt'),
      msg,
      el('div', { class: 'fld-row' }, [field('Name', name), field('Plot on', where), field('Colour', color)]),
    );
    foot.append(button('Cancel', closeDialog), button('Add to chart', add, 'primary'));
  });
}

// ── Chart settings (dialog; chrome.storage.sync, shared by every symbol) ────────────────────

let csPending = 0; // > 0 while a change is waiting to be stored or being stored (storage echoes ignored)
let csChain = Promise.resolve();
let csTimer = 0;

// Applies chart settings to the chart now; save = also store them (the change of a dialog control).
// Stores are gathered: chrome.storage.sync takes 120 writes a minute, and a colour picker being dragged
// sends a change every few milliseconds. The last settings are stored CS_SAVE_DELAY_MS after the last
// change (at once when the dialog closes or the page goes away).
function setChartSettings(next, save) {
  const prev = cs;
  cs = validChartSettings(next);
  applyChartSettings(prev);
  if (!save) return;
  if (!csTimer) csPending++;
  clearTimeout(csTimer);
  csTimer = setTimeout(guard(() => flushChartSettings()), CS_SAVE_DELAY_MS);
}

// now = pagehide: the write is started synchronously (nothing awaited finishes there).
function flushChartSettings(now = false) {
  if (!csTimer) return;
  clearTimeout(csTimer);
  csTimer = 0;
  const snapshot = Object.assign({}, cs);
  if (now) {
    saveChartSettingsNow(snapshot);
    csPending--;
    return;
  }
  csChain = csChain
    .then(() => saveChartSettings(snapshot))
    .catch((e) => console.warn(LOG, 'saving chart settings failed', e))
    .finally(() => {
      csPending--;
    });
}

function patchChartSettings(patch) {
  setChartSettings(Object.assign({}, cs, patch), true);
}

function applyChartSettings(prev) {
  if (!chart) return;
  chart.setStyles(chartStyles());
  if (!prev || prev.timezone !== cs.timezone) {
    chart.setTimezone(tzName());
    tickClock();
  }
  ui.chart.style.background = cs.background || '';
  if (mark.tagId) updateMarkTag();
  legendSig = ''; // rebuild: items may have come or gone
  scheduleLegend();
  bumpAxis();
  syncCountdown();
}

function onStoredChartSettings(next) {
  if (csPending > 0) return;
  if (JSON.stringify(next) === JSON.stringify(cs)) return;
  setChartSettings(next, false);
  if (dlg && dlg.refresh) dlg.refresh(); // the settings dialog shows what another page changed
  if (pop && pop.id.startsWith('axis-')) pop.rebuild(); // … and an axis menu's toggles
}

function openSettingsDialog(tab = 'symbol') {
  const c = () => colors();
  let refresh = null;
  const tabs = [
    ['symbol', 'Symbol'],
    ['status', 'Status line'],
    ['scales', 'Scales'],
    ['canvas', 'Canvas'],
  ];
  let current = tab;
  openDialog('settings', 'Chart settings', (body, foot) => {
    const nav = el('div', { class: 'dtabs', role: 'tablist' });
    const pane = el('div', { class: 'dpane' });
    const colorIn = (key, label) => {
      const input = el('input', { type: 'color', class: 'clr', value: c()[label], 'data-key': key, 'aria-label': key });
      input.addEventListener('input', guard(() => patchChartSettings({ [key]: input.value }))); // live; stored once it rests
      input.addEventListener('change', guard(() => {
        patchChartSettings({ [key]: input.value });
        flushChartSettings();
      }));
      return input;
    };
    const toggle = (key, label, value, onChange, disabled = false) => {
      const b = el('button', { type: 'button', class: 'tgl' + (value ? ' is-on' : ''), role: 'switch', 'aria-checked': String(!!value), 'data-key': key, disabled,
        onclick: () => {
          const v = !b.classList.contains('is-on');
          b.classList.toggle('is-on', v);
          b.setAttribute('aria-checked', String(v));
          onChange(v);
        } }, [el('span', { class: 'grow', text: label }), el('span', { class: 'switch', 'aria-hidden': 'true' })]);
      return b;
    };
    const select = (key, options, value, onChange) => {
      const s = el('select', { class: 'sel', 'data-key': key, 'aria-label': key }, options.map(([v, l]) => new Option(l, v)));
      s.value = value;
      s.addEventListener('change', guard(() => onChange(s.value)));
      return s;
    };
    const csToggle = (key, label) => toggle(key, label, cs[key], (v) => patchChartSettings({ [key]: v }));
    const pages = {
      symbol: () => [
        field('Chart type', select('chartType', TL.TV_CHART_TYPES.map((t) => [String(t.code), t.label]), String(view.chartType), (v) => savePrefs({ tvChartType: Number(v) }))),
        el('div', { class: 'fld-row' }, [field('Body ▲', colorIn('upColor', 'up')), field('Body ▼', colorIn('downColor', 'down'))]),
        el('div', { class: 'fld-row' }, [field('Border ▲', colorIn('upBorderColor', 'upBorder')), field('Border ▼', colorIn('downBorderColor', 'downBorder'))]),
        el('div', { class: 'fld-row' }, [field('Wick ▲', colorIn('upWickColor', 'upWick')), field('Wick ▼', colorIn('downWickColor', 'downWick'))]),
        field('Line / area colour', colorIn('lineColor', 'line')),
        field('Baseline: base level (% of the visible price range)', (() => {
          const i = el('input', { type: 'number', class: 'txt', min: '0', max: '100', step: '1', value: String(cs.baselinePct), 'data-key': 'baselinePct', 'aria-label': 'baselinePct' });
          i.addEventListener('input', guard(() => {
            const v = i.value.trim() === '' ? NaN : Number(i.value);
            const ok = Number.isFinite(v) && v >= 0 && v <= 100;
            i.classList.toggle('bad', !ok);
            if (ok && Math.round(v) !== cs.baselinePct) patchChartSettings({ baselinePct: Math.round(v) });
          }));
          return i;
        })()),
        market.linear
          ? field('Price source', select('priceSource', [['last', 'Last Traded Price'], ['mark', 'Mark Price']], view.source, (v) => savePrefs({ priceSource: v })))
          : null,
        toggle('showMark', 'Mark price line', view.showMark, (v) => savePrefs({ showMark: v }), !(market.linear && view.source === 'last')),
      ],
      status: () => [
        csToggle('legendTitle', 'Symbol, interval and exchange'),
        csToggle('legendOhlc', 'Open, high, low, close'),
        csToggle('legendChange', 'Bar change'),
        csToggle('legendVolume', 'Volume'),
        csToggle('legendIndicators', 'Indicators and formulas'),
      ],
      // The label toggles are the price / time axis menus' too (both write the chart settings).
      scales: () => [
        field('Price scale', select('scale', [['normal', 'Regular'], ['percentage', 'Percent'], ['logarithm', 'Logarithmic']], scale.mode, (v) => setScaleMode(v))),
        toggle('invert', 'Invert scale', scale.invert, (v) => setInvert(v)),
        csToggle('lastPriceLine', 'Last price line'),
        el('div', { class: 'fld-l dsub', text: 'Labels on the scales' }),
        csToggle('lastPriceLabel', 'Last price label'),
        toggle('markPriceLabel', 'Mark price label', cs.markPriceLabel, (v) => patchChartSettings({ markPriceLabel: v }), !market.linear),
        csToggle('indicatorLabels', 'Indicator value labels'),
        csToggle('seriesNameTag', 'Symbol name tag'),
        csToggle('countdown', 'Countdown to bar close'),
        csToggle('drawingTimeLabels', 'Drawing time labels'),
        field('Timezone', select('timezone', TIMEZONES.map((z) => [z, z === 'local' ? 'This computer' : z.replace(/_/g, ' ')]), cs.timezone, (v) => patchChartSettings({ timezone: v }))),
      ],
      canvas: () => [
        field('Background', colorIn('background', 'bg')),
        el('div', { class: 'fld-row' }, [csToggle('gridVert', 'Vertical grid lines'), csToggle('gridHorz', 'Horizontal grid lines')]),
        field('Grid colour', colorIn('gridColor', 'grid')),
        field('Crosshair', select('crosshair', CROSSHAIR_STYLES.map((x) => [x, x[0].toUpperCase() + x.slice(1)]), cs.crosshair, (v) => patchChartSettings({ crosshair: v }))),
      ],
    };
    const show = (id) => {
      current = id;
      for (const b of nav.children) b.setAttribute('aria-selected', String(b.dataset.tab === id));
      pane.replaceChildren(...pages[id]().filter(Boolean));
      pane.dataset.tab = id;
    };
    for (const [id, label] of tabs) nav.append(el('button', { type: 'button', class: 'dtab', role: 'tab', 'data-tab': id, text: label, onclick: () => show(id) }));
    body.append(nav, pane);
    show(current);
    foot.append(
      button('Reset to defaults', () => {
        setChartSettings(Object.assign({}, CHART_SETTINGS_DEFAULTS, { favIndicators: (cs.favIndicators || []).slice() }), true);
        scale.invert = false;
        setScaleMode('normal');
        show(current);
      }, 'left'),
      button('OK', closeDialog, 'primary'),
    );
    refresh = () => show(current);
  }, { cls: 'wide', onClose: () => flushChartSettings() });
  if (dlg && dlg.id === 'settings') dlg.refresh = refresh;
}

// ── Settings ─────────────────────────────────────────────────────────────────────────────────

const PREF_KEYS = ['tvInterval', 'tvPinned', 'tvChartType', 'priceSource', 'showMark', 'theme'];
let pendingSaves = 0;
let saveChain = Promise.resolve();

// Saves toolbar choices into the extension's settings; the chart updates at once (the storage echo is
// ignored while saves are in flight, then the stored truth is read back).
function savePrefs(patch) {
  const clean = TL.sanitizePatch(patch, PREF_KEYS);
  if (!Object.keys(clean).length) return;
  // Mirror mode: picked here, the interval is this tab's at once (and the page sets its own chart to it); it is
  // also saved as the user's choice, as before (other tabs' charts and pages follow it).
  if (market.mirror && 'tvInterval' in clean) {
    pageInterval = clean.tvInterval;
    postToParent({ type: 'interval', code: pageInterval });
  }
  applySettings(TL.mergeSettings(Object.assign({}, settings, clean)));
  pendingSaves++;
  saveChain = saveChain
    .then(() => TL.saveSettings(clean))
    .catch((e) => console.warn(LOG, 'saving settings failed', e))
    .finally(() => {
      pendingSaves--;
      if (pendingSaves === 0) TL.loadSettings().then(guard((s) => pendingSaves === 0 && applySettings(s)));
    });
}

function onStoredSettings(s) {
  if (pendingSaves > 0) return;
  applySettings(s);
}

function applySettings(next) {
  const prev = view;
  settings = next;
  view = viewOf(next);
  if (!chart) return;
  ui.root.setAttribute('data-theme', view.theme);
  const themeChanged = prev.theme !== view.theme;
  const typeChanged = prev.chartType !== view.chartType;
  if (themeChanged || typeChanged) chart.setStyles(chartStyles());
  const haChanged = !!(CHART_TYPES[prev.chartType] || {}).ha !== isHa();
  const sourceChanged = prev.source !== view.source;
  const intervalChanged = prev.interval !== view.interval;
  if (sourceChanged || intervalChanged) {
    if (replay.phase !== 'off') exitReplay(false); // the chart reloads live for the new series
    // … so does a Go-to window or load (setSymbol / setPeriod below reload at once); a range button's stays.
    leaveJump();
    setJumpLoading(false);
    if (sourceChanged && mark.on && !view.showMark) setMarkOverlay(false);
    if (sourceChanged) chart.setSymbol(symbolInfo());
    if (intervalChanged) chart.setPeriod(periodOf(view.interval));
    if (intervalChanged) refreshVisibility(); // drawings shown only on some interval groups
  } else if (haChanged) {
    jump.next = keepWindow() || jump.next; // the same bars again, centred where they were
    chart.resetData();
  }
  setMarkOverlay(view.showMark);
  renderBar();
  scheduleLegend();
  syncCountdown();
  if (pop && pop.id === 'display') pop.rebuild();
  else if (pop && pop.id !== 'intervals') closePop();
}

function symbolInfo() {
  return { ticker: view.source === 'mark' ? `.M${market.symbol}` : market.symbol, pricePrecision: market.priceDecimals,
    volumePrecision: market.volumeDecimals, category: market.category };
}

// ── Start ────────────────────────────────────────────────────────────────────────────────────

async function start() {
  if (!market) {
    setState('No market in the page address');
    postToParent({ type: 'failed', reason: 'bad parameters' });
    return;
  }
  if (!KC || typeof KC.init !== 'function') {
    setState('The chart library did not load');
    postToParent({ type: 'failed', reason: 'chart library missing' });
    return;
  }
  // The bundled Inter (vendor/fonts, SIL OFL 1.1) must be ready before the canvases first paint.
  await Promise.race([
    Promise.all(['400', '500', '600'].map((w) => document.fonts.load(`${w} 12px Inter`))).catch(() => {}),
    new Promise((res) => setTimeout(res, 2000)),
  ]);
  settings = await TL.loadSettings();
  await loadFavs();
  await loadEmoji();
  cs = await loadChartSettings();
  view = viewOf(settings);
  ui.root.setAttribute('data-theme', view.theme);
  document.title = `${market.symbol} · TradeEyeShot`;

  // Layouts of version 1.1's widget-library chart can't be used any more.
  chrome.storage.local.remove([...TL.OBSOLETE_LOCAL_KEYS]).catch(() => {});

  feed = createFeed({ log: (...a) => console.debug(LOG, ...a) });
  registerExtensions();
  chart = KC.init(ui.chart, {
    locale: 'en-US',
    timezone: tzName(),
    styles: chartStyles(),
    formatter: { formatDate, formatBigNumber: axisBigNumber },
    thousandsSeparator: { sign: '' }, // prices print as 77974.5, not 77,974.5
    layout: { barSpaceLimit: { min: 1, max: 50 } },
  });
  if (!chart) throw new Error('chart library init returned null');
  chart.setOffsetRightDistance(RIGHT_MARGIN);
  chart.setBarSpace(BAR_SPACE);
  applyMainAxis(); // its createRange (see mainRange)
  chart.createIndicator({ name: 'TL_TAG', paneId: PANE_MAIN }, true);
  chart.createIndicator({ name: 'TL_VOL', paneId: PANE_VOL });
  chart.setPaneOptions({ id: PANE_VOL, height: VOLUME_PANE_H, minHeight: 40 });
  syncAxisOverlays();

  ui.chart.style.background = cs.background || '';
  buildBar();
  buildSide();
  buildBottom();
  // The gear in the price axis × time axis corner opens the chart settings.
  bar.corner = el('button', { type: 'button', class: 'corner', title: 'Chart settings', 'aria-label': 'Chart settings (scales)', html: BAR.settings,
    onclick: () => openSettingsDialog('scales') });
  bar.corner.style.width = `${axisWidth}px`;
  ui.chart.parentElement.append(bar.corner);
  ui.toLatest = el('button', { type: 'button', id: 'to-latest', class: 'to-latest', title: 'Scroll to the latest bar', 'aria-label': 'Scroll to the latest bar',
    html: BAR.toLive, hidden: true, onclick: () => goLive(200) });
  ui.chart.parentElement.append(ui.toLatest);
  renderBar();
  renderSide();
  renderBottom();

  chart.setSymbol(symbolInfo());
  chart.setPeriod(periodOf(view.interval));
  setMarkOverlay(view.showMark);
  chart.setDataLoader(loader); // last: one initial load for the symbol + period above

  chart.subscribeAction('onCrosshairChange', guard((c) => {
    hoverIndex = c && Number.isInteger(c.dataIndex) && c.paneId ? c.dataIndex : null;
    scheduleLegend();
  }));
  for (const a of ['onZoom', 'onScroll', 'onPaneDrag']) chart.subscribeAction(a, guard(() => scheduleLegend()));
  let downAt = null;
  ui.chart.addEventListener('pointerdown', guard((e) => {
    downAt = { x: e.clientX, y: e.clientY };
  }));
  ui.chart.addEventListener('pointerup', guard((e) => {
    // Bar replay: a click (not a drag) on a bar starts the replay there.
    if (replay.phase === 'pick' && downAt && Math.hypot(e.clientX - downAt.x, e.clientY - downAt.y) < 5) {
      const idx = barIndexAt(e.clientX, e.clientY);
      if (idx !== null) replayStartAt(idx);
    }
  }));
  ui.chart.addEventListener('wheel', guard(() => {
    closePop(); // a menu would stay over a chart that zooms or scrolls away under it
    setTimeout(guard(refreshAuto), 0);
  }), { passive: true });
  ui.side.addEventListener('scroll', guard(() => closePop()), { passive: true });
  window.addEventListener('resize', guard(() => closePop()));
  ui.chart.addEventListener('mouseleave', guard(() => {
    hoverIndex = null;
    scheduleLegend();
  }));
  new ResizeObserver(guard(() => {
    chart.resize();
    scheduleLegend();
    clampToStage(document.getElementById('ftb')); // a toolbar dragged near an edge stays reachable
    placeFavs();
  })).observe(ui.chart);

  document.addEventListener('pointerdown', guard((e) => {
    if (pop && !pop.box.contains(e.target) && !pop.anchor.contains(e.target)) closePop();
  }), true);
  document.addEventListener('keydown', guard((e) => {
    if (e.key === 'Shift') draw.shift = true;
    if (e.key !== 'Escape') {
      if (!dlg && onDrawKey(e)) e.preventDefault();
      return;
    }
    if (dlg) closeDialog();
    else if (pop) closePop();
    else if (draw.drawingId && finishMulti()) return;
    else if (draw.drawingId || (draw.tool !== 'cursor' && draw.tool !== 'tlMeasure')) setCursorMode(draw.mode);
    else if (clearMeasure()) return;
    else if (draw.selected) deselect({ clearChart: true });
    else if (replay.phase === 'pick') exitReplay();
  }));
  document.addEventListener('keyup', guard((e) => {
    if (e.key === 'Shift') draw.shift = false;
  }));
  window.addEventListener('blur', guard(() => {
    closePop();
    draw.shift = false;
  }));
  // Pointer bookkeeping for the drawing tools: Shift state, menu position, Shift+click measure.
  ui.chart.addEventListener('pointermove', guard((e) => {
    draw.shift = e.shiftKey;
    lastPointer.x = e.clientX;
    lastPointer.y = e.clientY;
  }), true);
  ui.chart.addEventListener('pointerdown', guard((e) => {
    draw.shift = e.shiftKey;
    lastPointer.x = e.clientX;
    lastPointer.y = e.clientY;
    if (e.button !== 0) return;
    axisDragStart(e);
    draw.pointerDown = true;
    closeTextEditor(true);
    syncAnchors(); // before the chart library sees the press (its mousedown follows this event)
    if (draw.tool === 'cursor' && !draw.drawingId) {
      clearMeasure();
      // Shift+press on the chart: the ruler (this press places its first point). On a drawing it is a
      // Shift-drag of that drawing (angle-constrained) instead.
      if (e.shiftKey && replay.phase !== 'pick' && !hoveredId) startTool('tlMeasure');
    }
    boxDragStart(e);
  }), true);
  window.addEventListener('pointermove', guard((e) => {
    boxDragMove(e);
    if (axisDrag && e.buttons) refreshAuto(); // "auto" goes off as soon as a price-axis drag scales it
  }), true);
  const pointerUp = guard(() => {
    draw.pointerDown = false;
    draw.movingId = null;
    boxDragEnd();
    axisDragEnd();
    setTimeout(guard(refreshAuto), 0); // a drag of the price axis left auto-scale (released anywhere)
  });
  window.addEventListener('pointerup', pointerUp, true);
  window.addEventListener('pointercancel', pointerUp, true);
  ui.chart.addEventListener('dblclick', guard((e) => {
    if (draw.drawingId) {
      finishMulti();
      return;
    }
    // Double-click on an axis: the price axis back to auto-scale, the time axis to the default bar
    // spacing at the live bar.
    const a = axisAt(e.clientX, e.clientY);
    if (!a) return;
    if (a.kind === 'x') resetTimeScale();
    else if (a.paneId === PANE_MAIN) setAuto();
    else resetPaneScale(a.paneId);
  }));
  ui.chart.addEventListener('contextmenu', guard((e) => {
    e.preventDefault();
    const x = e.clientX;
    const y = e.clientY;
    const a = axisAt(x, y);
    const id = !a && hoveredId && overlayById(hoveredId) && overlayById(hoveredId).currentStep === -1 ? hoveredId : null;
    setTimeout(guard(() => {
      if (a) {
        openAxisMenu(a, x, y);
      } else if (id && overlayById(id)) {
        select(id);
        openDrawingMenu(id, x, y);
      } else {
        openChartMenu(x, y);
      }
    }), 0);
  }), true);
  document.addEventListener('fullscreenchange', guard(onFullscreenChange));
  TL.onSettingsChanged(guard(onStoredSettings));
  window.addEventListener('message', guard(onPageMessage));
  onChartSettingsChanged(guard(onStoredChartSettings));
  store.onChange(market.key, guard(onStoredLayout));
  // Leaving (tab closed, reload, the chart frame removed when the pair changes): pending saves are
  // written at once; a text being typed is kept.
  window.addEventListener('pagehide', guard(() => {
    closeTextEditor(true);
    flushLayout();
    flushChartSettings(true);
    if (feed) feed.dispose();
  }));
  document.addEventListener('visibilitychange', guard(() => {
    syncCountdown(); // no timer while the page is hidden
    if (document.visibilityState !== 'hidden') return;
    // A reload or navigation hides the page before pagehide: write at once here too, or the async
    // save started here would take the pending change with it when the page goes.
    flushLayout();
    flushChartSettings(true);
  }));
  loadTickSize();
  loadServerTime();
  syncCountdown();

  // Debug handle for DevTools / tests (this page is the extension's own, not the site's).
  window.__tlKline = { chart, feed, market, view: () => view, scale, draw, mark, replay, cs: () => cs, templates, history, drawings: serializeDrawings, undo, redo, figureTexts,
    layoutRestored: () => layoutRestored, axisLabels: (paneId = PANE_MAIN) => axisLbl.laid.get(paneId) || [], timeLabels: () => axisLbl.time,
    axisAt, clock: () => ({ offset: axisLbl.offset, timer: !!axisLbl.timer, shown: axisLbl.shown }), setInvert, resetView,
    addIndicator: (name, opts) => addIndicator(name, Object.assign({ save: false }, opts)), // tests (tests/perf): not saved
    indicators: userIndicators, figureLooks: (id) => { const i = indById(id); return i ? figureLooks(i) : null; }, baseline: () => Object.assign({}, baseline),
    rightMargin: () => Object.assign({}, rightMargin), ichimokuAhead: (id) => { const i = indById(id); return i ? ichimokuAhead(chart.getDataList(), i.calcParams) : null; },
    seriesHidden: () => seriesHidden, emoji: () => ({ last: emoji.last, recent: emoji.recent.slice() }),
    jump: () => ({ past: jump.past, loading: jump.loading, next: !!jump.next, seq: jump.seq }), gen: () => gen, goTo: (t, t2) => goTo({ t, t2 }), openGoto,
    series: () => ({ n: series.raw.length, first: series.raw.length ? series.raw[0].time : null, last: series.raw.length ? series.raw[series.raw.length - 1].time : null }),
    toLatest: () => !!ui.toLatest && !ui.toLatest.hidden, catalog: INDICATORS.map((d) => ({ name: d.name, short: d.short, cat: d.cat, main: d.main, custom: d.custom, def: d.def })) };
  postToParent({ type: 'ready', symbol: market.symbol, category: market.category, interval: pageInterval || settings.tvInterval });
}

start().catch((e) => {
  console.warn(LOG, 'the chart could not start', e);
  setState('The chart could not start');
  postToParent({ type: 'failed', reason: String((e && e.message) || e).slice(0, 200) });
});
