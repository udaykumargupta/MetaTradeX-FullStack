// The simple chart (std.html): the Chart tab's "Standard" view. A plain candle / area chart of the same market
// as the Pro chart, with what a trader reads at a glance and nothing to set up:
//   - one interval row (1s 1m 5m 15m 30m 1h 4h D, the rest under ▾), the price source (last traded / mark price
//     on perpetuals), area or candles;
//   - a legend: O H L C, the bar's change and range (with %), the live mark price; and in the volume pane the
//     bar's volume in the base coin and in the quote currency, with the volume's MA 20;
//   - high / low marks of the visible bars, a thin line through the bars' closes under the candles, the
//     last-price line, prices with thousands separators.
// It shares the page's chart interval like the Pro chart (mirror=1&iv=…, the same messages), and keeps its own
// two settings (TL: stdChartType, stdPriceSource). Data: src/feed.js (market REST + WebSocket).

import { createFeed } from './feed.js';
import { isMarketSymbol } from './market.js';

const TL = globalThis.TL;
const LOG = (TL && TL.LOG_PREFIX) || '[TradeEyeShot]';
const KC = globalThis.klinecharts;

const UP = '#20b26c';
const DOWN = '#ef454a';
const AREA = '#1a8cf0';
const MA = '#f7a600';
const CLOSE_LINE = '#269470'; // the thin line through the bars' closes, under the candles
const FONT = 'Inter, -apple-system, "system-ui", BlinkMacSystemFont, Roboto, Arial, sans-serif';
const THEMES = {
  dark: { bg: '#101014', grid: '#1b1c20', axisLine: '#25282c', axisText: '#8b8b8e', separator: '#25282c', crossLabel: '#404347', mark: '#e6e8ea' },
  light: { bg: '#ffffff', grid: '#f3f5f7', axisLine: '#ebebeb', axisText: '#8b8b8e', separator: '#ebebeb', crossLabel: '#81858c', mark: '#121214' },
};
const PANE_MAIN = 'candle_pane';
const PANE_VOL = 'std_volume';
const VOLUME_PANE_H = 100;
const BAR_SPACE = 8.3; // px per bar, as on the simple charts of trading sites
const INIT_BARS = 500;
const OLDER_BARS = 500;
const LIVE_MAX_BARS = 10000; // past this the series is reloaded to its newest INIT_BARS (see subscribeBar)
const RETRY_MS = 3000;
const MA_N = 20;
// The interval row (as on the simple charts of trading sites); the other intervals are under ▾.
const ROW = ['1S', '1', '5', '15', '30', '60', '240', '1D'];
const LABELS = { '1D': 'D', '1W': 'W', '1M': 'M' };
const QUOTES = ['USDT', 'USDC', 'USDE', 'FDUSD', 'DAI', 'BTC', 'ETH', 'EUR', 'BRL', 'TRY', 'PLN', 'MNT', 'SOL'];
const MINUS = '\u2212';

const ICONS = {
  chevron: '<svg width="8" height="8" viewBox="0 0 8 8" aria-hidden="true"><path d="M0 2h8L4 6.5z" fill="currentColor"/></svg>',
  area: '<svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true"><path d="M2 13l4-5 3 3 5-7 2 2" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg>',
  candle: '<svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true"><path d="M5.5 2v3M5.5 12v4M12.5 2v4M12.5 13v3" stroke="currentColor" stroke-width="1.3"/><rect x="3.5" y="5" width="4" height="7" rx=".5" fill="none" stroke="currentColor" stroke-width="1.3"/><rect x="10.5" y="6" width="4" height="7" rx=".5" fill="currentColor"/></svg>',
  full: '<svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M2 6V2h4M10 2h4v4M14 10v4h-4M6 14H2v-4" fill="none" stroke="currentColor" stroke-width="1.4"/></svg>',
  exit: '<svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M6 2v4H2M14 6h-4V2M10 14v-4h4M2 10h4v4" fill="none" stroke="currentColor" stroke-width="1.4"/></svg>',
};

// ── Page parameters ──────────────────────────────────────────────────────────────────────────

function isInterval(code) {
  return typeof code === 'string' && TL.TV_INTERVALS.some((i) => i.code === code);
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
  const quote = QUOTES.find((s) => symbol.endsWith(s) && symbol.length > s.length) || '';
  return {
    symbol,
    category,
    linear: category === 'linear',
    priceDecimals: int(q.get('pd'), 2),
    volumeDecimals: int(q.get('vd'), 2),
    base: quote ? symbol.slice(0, -quote.length) : symbol,
    quote: quote || 'USDT',
    mirror: q.get('mirror') === '1',
    iv: isInterval(q.get('iv')) ? q.get('iv') : null,
  };
}

const market = readMarket();
let settings = TL.mergeSettings(null);
let pageInterval = market && market.mirror ? market.iv : null; // mirror: this tab's interval
let view = null;

function viewOf(s) {
  const source = market.linear && s.stdPriceSource === 'mark' ? 'mark' : 'last';
  const secondsOk = market.linear && source === 'last';
  const iv = pageInterval || s.tvInterval;
  return {
    theme: s.theme === 'light' ? 'light' : 'dark',
    source,
    secondsOk,
    interval: iv === '1S' && !secondsOk ? '1' : iv,
    type: s.stdChartType === 'area' ? 'area' : 'candle',
  };
}

function periodOf(code) {
  if (code === '1S') return { type: 'second', span: 1 };
  if (code === '1D') return { type: 'day', span: 1 };
  if (code === '1W') return { type: 'week', span: 1 };
  if (code === '1M') return { type: 'month', span: 1 };
  const m = Number(code);
  return m >= 60 && m % 60 === 0 ? { type: 'hour', span: m / 60 } : { type: 'minute', span: m };
}

function label(code) {
  if (LABELS[code]) return LABELS[code];
  const it = TL.TV_INTERVALS.find((i) => i.code === code);
  return it ? it.label : code;
}

// ── Numbers ──────────────────────────────────────────────────────────────────────────────────

function fmt(n, digits) {
  if (!Number.isFinite(n)) return '--';
  return n.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

// Percentages are cut, not rounded, to two decimals (0.509 % → 0.50 %), as trading sites print them.
function pct(part, whole) {
  if (!Number.isFinite(part) || !(whole > 0)) return '--';
  // (rounded to 6 places first, so 0.57 / 100 cuts to 0.57, not 0.56 through float error)
  const p = Math.trunc(Number(((part / whole) * 10000).toFixed(6))) / 100;
  return `${p > 0 ? '+' : p < 0 ? MINUS : ''}${Math.abs(p).toFixed(2)}%`;
}

function signed(n, digits) {
  return `${n > 0 ? '+' : n < 0 ? MINUS : ''}${fmt(Math.abs(n), digits)}`;
}

// ── Elements ─────────────────────────────────────────────────────────────────────────────────

const $ = (id) => document.getElementById(id);
const ui = {
  root: document.documentElement,
  intervals: $('intervals'),
  source: $('source'),
  types: $('types'),
  full: $('full'),
  chart: $('chart'),
  legend: $('legend'),
  vol: $('vol-legend'),
  state: $('state'),
  pops: $('pops'),
};

function el(tag, props = {}, children = []) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') e.className = v;
    else if (k === 'html') e.innerHTML = v;
    else if (k === 'text') e.textContent = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), guard(v));
    else if (v !== undefined && v !== null && v !== false) e.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of children) if (c) e.append(c);
  return e;
}

function guard(fn) {
  return (...a) => {
    try {
      return fn(...a);
    } catch (e) {
      console.warn(LOG, 'simple chart:', e);
      return undefined;
    }
  };
}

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

// ── Menus ────────────────────────────────────────────────────────────────────────────────────

let pop = null;

function closePop() {
  if (!pop) return;
  pop.box.remove();
  pop.anchor.classList.remove('is-open');
  pop = null;
}

function openPop(anchor, items) {
  const again = pop && pop.anchor === anchor;
  closePop();
  if (again) return;
  const box = el('div', { class: 'pop', role: 'menu' }, items.map(([text, active, onPick]) =>
    el('button', { type: 'button', role: 'menuitem', class: active ? 'is-active' : '', text, onclick: () => {
      closePop();
      onPick();
    } })));
  ui.pops.append(box);
  const a = anchor.getBoundingClientRect();
  box.style.left = `${Math.max(4, Math.min(a.left, innerWidth - box.offsetWidth - 4))}px`;
  box.style.top = `${a.bottom + 2}px`;
  anchor.classList.add('is-open');
  pop = { box, anchor };
}

// ── Toolbar ──────────────────────────────────────────────────────────────────────────────────

function renderBar() {
  const shown = ROW.filter((c) => c !== '1S' || view.secondsOk);
  const extra = TL.TV_INTERVALS.map((i) => i.code).filter((c) => !ROW.includes(c));
  const pickedExtra = extra.includes(view.interval);
  const more = el('button', { type: 'button', class: `btn more${pickedExtra ? ' is-active' : ''}`, title: 'More intervals',
    'aria-label': 'More intervals', 'aria-haspopup': 'menu', html: (pickedExtra ? `<span class="iv">${label(view.interval)}</span>` : '') + ICONS.chevron,
    onclick: () => openPop(more, extra.map((c) => [label(c), c === view.interval, () => pickInterval(c)])) });
  ui.intervals.replaceChildren(...shown.map((c) => el('button', { type: 'button', class: `btn iv${c === view.interval ? ' is-active' : ''}`,
    'data-code': c, 'aria-pressed': String(c === view.interval), text: label(c), onclick: () => pickInterval(c) })), more);

  ui.source.replaceChildren();
  if (market.linear) {
    const name = view.source === 'mark' ? 'Mark Price' : 'Last Traded Price';
    const btn = el('button', { type: 'button', class: 'btn price', 'aria-haspopup': 'menu', html: `<span>${name}</span>${ICONS.chevron}`,
      onclick: () => openPop(btn, [
        ['Last Traded Price', view.source === 'last', () => save({ stdPriceSource: 'last' })],
        ['Mark Price', view.source === 'mark', () => save({ stdPriceSource: 'mark' })],
      ]) });
    ui.source.append(btn);
  }

  ui.types.replaceChildren(...[['area', 'Area'], ['candle', 'Candles']].map(([t, name]) =>
    el('button', { type: 'button', class: `btn type${view.type === t ? ' is-active' : ''}`, 'data-type': t, title: name, 'aria-label': name,
      'aria-pressed': String(view.type === t), html: ICONS[t], onclick: () => save({ stdChartType: t }) })));

  ui.full.innerHTML = document.fullscreenElement ? ICONS.exit : ICONS.full;
  ui.full.title = document.fullscreenElement ? 'Exit full screen' : 'Full screen';
}

// An interval picked here: this tab's at once; the page sets its own chart to it (and saves it as the choice).
function pickInterval(code) {
  // against the interval asked for, not the one shown (1s on a spot page shows as 1m: 1m must still be settable)
  if (!isInterval(code) || code === (pageInterval || settings.tvInterval)) return;
  if (market.mirror) {
    pageInterval = code;
    postToParent({ type: 'interval', code });
    apply(settings);
  } else {
    save({ tvInterval: code });
  }
}

// Saves one after another (each reads, merges and writes the stored settings, so overlapping ones could lose a
// change); the storage echo is ignored while they are in flight, then the stored truth is read back (it may hold
// a change made elsewhere meanwhile, e.g. the popup's theme).
let pendingSaves = 0;
let saveChain = Promise.resolve();
function save(patch) {
  const clean = TL.sanitizePatch(patch, ['tvInterval', 'stdChartType', 'stdPriceSource']);
  if (!Object.keys(clean).length) return;
  apply(TL.mergeSettings(Object.assign({}, settings, clean)));
  pendingSaves++;
  saveChain = saveChain
    .then(() => TL.saveSettings(clean))
    .catch((e) => console.warn(LOG, 'saving settings failed', e))
    .finally(() => {
      pendingSaves--;
      if (pendingSaves === 0) TL.loadSettings().then(guard((s) => pendingSaves === 0 && apply(s)));
    });
}

// ── Chart ────────────────────────────────────────────────────────────────────────────────────

let chart = null;
let feed = null;
let gen = 0;
let series = []; // the bars on the chart, oldest first (as the feed gives them: time in ms)
let liveSub = 0;
let hoverIndex = null;

function symbolInfo() {
  return { ticker: view.source === 'mark' ? `.M${market.symbol}` : market.symbol, pricePrecision: market.priceDecimals,
    volumePrecision: market.volumeDecimals };
}

function styles() {
  const t = THEMES[view.theme];
  const text = (size, color) => ({ show: true, color, size, family: FONT, weight: 'normal' });
  const tag = { show: true, style: 'fill', color: '#ffffff', size: 11, family: FONT, weight: 'normal', borderStyle: 'solid', borderDashedValue: [2, 2],
    borderSize: 0, borderColor: 'transparent', borderRadius: 2, paddingLeft: 4, paddingRight: 4, paddingTop: 3, paddingBottom: 3 };
  const crossLine = { show: true, style: 'dashed', dashedValue: [4, 4], size: 1, color: '#6a6e72' };
  const axis = (size) => ({ show: true, size, axisLine: { show: true, color: t.axisLine, size: 1 }, tickLine: { show: false, size: 1, length: 3, color: t.axisLine } });
  return {
    grid: {
      show: true,
      horizontal: { show: true, size: 1, color: t.grid, style: 'dashed', dashedValue: [2, 2] },
      vertical: { show: true, size: 1, color: t.grid, style: 'dashed', dashedValue: [2, 2] },
    },
    candle: {
      type: view.type === 'area' ? 'area' : 'candle_solid',
      bar: { compareRule: 'current_open', upColor: UP, downColor: DOWN, noChangeColor: UP, upBorderColor: UP, downBorderColor: DOWN,
        noChangeBorderColor: UP, upWickColor: UP, downWickColor: DOWN, noChangeWickColor: UP },
      area: {
        lineSize: 2,
        lineColor: AREA,
        smooth: false,
        value: 'close',
        backgroundColor: [{ offset: 0, color: 'rgba(26, 140, 240, 0.01)' }, { offset: 1, color: 'rgba(26, 140, 240, 0.16)' }],
        point: { show: true, color: AREA, radius: 4, rippleColor: 'rgba(26, 140, 240, 0.3)', rippleRadius: 8, animation: true, animationDuration: 1000 },
      },
      priceMark: {
        show: true,
        high: { show: view.type === 'candle', color: t.mark, textOffset: 5, textSize: 10, textFamily: FONT, textWeight: 'normal' },
        low: { show: view.type === 'candle', color: t.mark, textOffset: 5, textSize: 10, textFamily: FONT, textWeight: 'normal' },
        last: {
          show: true,
          compareRule: 'current_open',
          upColor: UP,
          downColor: DOWN,
          noChangeColor: UP,
          line: { show: true, style: 'solid', dashedValue: [4, 4], size: 1 },
          text: Object.assign({}, tag, { show: true }),
          extendTexts: [],
        },
      },
      tooltip: { showRule: 'none' },
    },
    indicator: {
      ohlc: { compareRule: 'current_open', upColor: UP, downColor: DOWN, noChangeColor: UP },
      lastValueMark: { show: false },
      tooltip: { showRule: 'none' },
    },
    xAxis: Object.assign(axis(26), { tickText: Object.assign(text(11, t.axisText), { marginStart: 7, marginEnd: 6 }) }),
    yAxis: Object.assign(axis(70), { tickText: Object.assign(text(10, t.axisText), { marginStart: 6, marginEnd: 6 }) }),
    separator: { size: 1, color: t.separator, fill: true, activeBackgroundColor: 'rgba(255, 156, 47, 0.08)' },
    crosshair: {
      show: true,
      horizontal: { show: true, line: crossLine, text: Object.assign({}, tag, { backgroundColor: t.crossLabel, borderColor: t.crossLabel }), features: [] },
      vertical: { show: true, line: Object.assign({}, crossLine), text: Object.assign({}, tag, { backgroundColor: t.crossLabel, borderColor: t.crossLabel }) },
    },
  };
}

function registerCloseLine() {
  // A thin line joining the bars' closes, drawn under the candles (zLevel < 0): the trend reads at a glance.
  KC.registerIndicator({
    name: 'STD_CLOSE',
    shortName: 'Close',
    series: 'price',
    figures: [{ key: 'close', title: '', type: 'line', styles: () => ({ color: CLOSE_LINE, size: 1, style: 'solid' }) }],
    calc: (list) => list.map((k) => ({ close: k.close })),
  });
}

function syncCloseLine() {
  chart.overrideIndicator({ name: 'STD_CLOSE', paneId: PANE_MAIN, visible: view.type === 'candle' });
}

function registerVolume() {
  // Volume bars (up / down at 40 %) with their MA 20; the legend above the pane is ours (drawLegend).
  KC.registerIndicator({
    name: 'STD_VOL',
    shortName: 'Volume',
    series: 'volume',
    calcParams: [MA_N],
    precision: market.volumeDecimals,
    shouldFormatBigNumber: true,
    minValue: 0,
    figures: [
      { key: 'volume', title: '', type: 'bar', baseValue: 0,
        styles: ({ data }) => ({ color: data.current && data.current.up === false ? 'rgba(239, 69, 74, 0.4)' : 'rgba(32, 178, 108, 0.4)' }) },
      { key: 'ma', title: '', type: 'line', styles: () => ({ color: MA, size: 1, style: 'solid' }) },
    ],
    calc: (list) => {
      let sum = 0;
      return list.map((k, i) => {
        const v = Number(k.volume) || 0;
        sum += v;
        if (i >= MA_N) sum -= Number(list[i - MA_N].volume) || 0;
        return { volume: v, ma: i >= MA_N - 1 ? sum / MA_N : undefined, up: k.close >= k.open };
      });
    },
  });
}

const kOf = (b) => ({ timestamp: b.time, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume, turnover: b.turnover || 0 });

function seriesArgs() {
  return { category: market.category, symbol: market.symbol, kind: view.source, resolution: view.interval };
}

const loader = {
  getBars: (p) => {
    getBars(p).catch((e) => console.warn(LOG, 'simple chart: loading bars failed', e));
  },
  subscribeBar: ({ callback }) => {
    unsubscribe();
    const g = gen;
    try {
      liveSub = feed.subscribe(Object.assign(seriesArgs(), { onGap: () => g === gen && chart.resetData() }), (bar) => {
        if (g !== gen) return;
        const last = series[series.length - 1];
        if (last && bar.time === last.time) series[series.length - 1] = bar;
        else if (!last || bar.time > last.time) series.push(bar);
        // a long-running series (1s bars: 3,600 an hour) is reloaded to its newest bars while the live edge is in
        // view: every update recomputes the indicators over the whole series
        if (series.length > LIVE_MAX_BARS && atLiveEdge()) {
          chart.resetData();
          return;
        }
        callback(kOf(bar));
        if (!ui.state.hidden && !ui.state.querySelector('button')) setState(null); // "No data…" before the first bar
        scheduleLegend();
      });
    } catch (e) {
      console.warn(LOG, 'simple chart: live bars unavailable', (e && e.message) || e);
    }
  },
  unsubscribeBar: () => unsubscribe(),
};

function atLiveEdge() {
  const r = chart.getVisibleRange();
  return !r || r.realTo >= chart.getDataList().length - 1;
}

function unsubscribe() {
  if (liveSub) feed.unsubscribe(liveSub);
  liveSub = 0;
}

async function getBars({ type, callback }) {
  if (type === 'init') {
    const g = ++gen;
    series = [];
    setState('Loading chart…');
    const to = Math.floor(Date.now() / 1000) + 5;
    let r;
    try {
      r = await feed.bars(Object.assign(seriesArgs(), { from: to, to, countBack: INIT_BARS }));
    } catch (e) {
      if (g !== gen || (e && e.name === 'AbortError')) return;
      console.warn(LOG, `could not load ${market.symbol} bars:`, (e && e.message) || e);
      setState(`Could not load ${market.symbol}`, () => chart.resetData());
      return;
    }
    if (g !== gen) return;
    series = r.bars.slice();
    callback(r.bars.map(kOf), { forward: !r.noData && r.bars.length >= INIT_BARS, backward: false });
    setState(r.bars.length ? null : 'No data for this interval');
    scheduleLegend();
    return;
  }
  if (type !== 'forward') {
    callback([], { forward: true, backward: false });
    return;
  }
  // older bars, on a scroll to the left end
  const g = gen;
  const oldest = series[0];
  if (!oldest) {
    callback([], { forward: false, backward: false });
    return;
  }
  let r;
  try {
    r = await feed.bars(Object.assign(seriesArgs(), { from: oldest.time / 1000, to: oldest.time / 1000, countBack: OLDER_BARS }));
  } catch (e) {
    if (g !== gen) return;
    console.info(LOG, 'simple chart: older bars unavailable, retrying on the next scroll:', (e && e.message) || e);
    await new Promise((res) => setTimeout(res, RETRY_MS));
    if (g === gen) callback([], { forward: true, backward: false });
    return;
  }
  if (g !== gen) return;
  const older = r.bars.filter((b) => b.time < oldest.time);
  series = older.concat(series);
  callback(older.map(kOf), { forward: !r.noData && older.length >= OLDER_BARS, backward: false });
}

// ── Legend ───────────────────────────────────────────────────────────────────────────────────

let legendQueued = false;
function scheduleLegend() {
  if (legendQueued) return;
  legendQueued = true;
  requestAnimationFrame(() => {
    legendQueued = false;
    guard(drawLegend)();
  });
}

function item(name, value, cls) {
  return el('span', {}, [document.createTextNode(name), el('span', { class: cls, text: value })]);
}

function drawLegend() {
  if (!chart) return;
  const list = chart.getDataList();
  const i = hoverIndex !== null && list[hoverIndex] ? hoverIndex : list.length - 1;
  const k = list[i];
  const pd = market.priceDecimals;
  if (!k) {
    ui.legend.replaceChildren();
    ui.vol.replaceChildren();
    return;
  }
  const dir = k.close >= k.open ? 'up' : 'down';
  const change = k.close - k.open;
  const range = k.high - k.low;
  const rows = [el('div', { class: `row ${dir}` }, [
    el('span', { text: `O=${fmt(k.open, pd)}` }),
    el('span', { text: `H=${fmt(k.high, pd)}` }),
    el('span', { text: `L=${fmt(k.low, pd)}` }),
    el('span', { text: `C=${fmt(k.close, pd)}` }),
    el('span', { text: `Change=${signed(change, pd)} (${pct(change, k.open)})` }),
    el('span', { text: `Range=${fmt(range, pd)} (${pct(range, k.open).replace(/^\+/, '')})` }),
  ])];
  if (market.linear && view.source === 'last') {
    const t = feed && feed.ticker('linear', market.symbol);
    const mp = t ? Number(t.markPrice) : NaN;
    rows.push(el('div', { class: 'row' }, [item(`.M${market.symbol}  `, fmt(mp, pd), 'mark')]));
  }
  ui.legend.replaceChildren(...rows);

  // the volume pane's legend, at its top
  const size = chart.getSize(PANE_VOL);
  if (size) ui.vol.style.top = `${Math.round(size.top) + 4}px`;
  const ind = chart.getIndicators({ paneId: PANE_VOL, name: 'STD_VOL' });
  const vind = Array.isArray(ind) ? ind[0] : ind && typeof ind.values === 'function' ? [...ind.values()][0] : null;
  const ma = vind && vind.result && vind.result[i] ? vind.result[i].ma : undefined;
  const mark = view.source === 'mark';
  ui.vol.replaceChildren(el('div', { class: 'row' }, [
    item(`Volume(${market.base}) `, mark ? '--' : fmt(k.volume, market.volumeDecimals), dir),
    item(`Volume(${market.quote}) `, mark ? '--' : fmt(k.turnover, 2), dir),
    item(`MA${MA_N} `, mark || ma === undefined ? '--' : fmt(ma, market.volumeDecimals), 'ma'),
  ]));
}

// ── Settings ─────────────────────────────────────────────────────────────────────────────────

function apply(next) {
  const prev = view;
  settings = next;
  view = viewOf(next);
  ui.root.setAttribute('data-theme', view.theme);
  renderBar();
  if (!chart) return;
  if (prev.theme !== view.theme || prev.type !== view.type) chart.setStyles(styles());
  if (prev.type !== view.type) syncCloseLine();
  if (prev.source !== view.source) chart.setSymbol(symbolInfo());
  if (prev.interval !== view.interval) chart.setPeriod(periodOf(view.interval));
  scheduleLegend();
}

// Mirror mode: the page's chart changed interval (or another view picked one).
function onPageMessage(e) {
  if (!market || !market.mirror || e.source !== window.parent) return;
  const d = e.data;
  if (!d || typeof d !== 'object' || d.source !== 'tl-content' || d.type !== 'interval' || !isInterval(d.code)) return;
  if (d.code === pageInterval) return;
  pageInterval = d.code;
  apply(settings);
}

function toggleFullscreen() {
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  else ui.root.requestFullscreen().catch((e) => console.info(LOG, 'full screen refused:', (e && e.message) || e));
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
  await Promise.race([
    Promise.all(['400', '500'].map((w) => document.fonts.load(`${w} 12px Inter`))).catch(() => {}),
    new Promise((res) => setTimeout(res, 2000)),
  ]);
  settings = await TL.loadSettings();
  view = viewOf(settings);
  ui.root.setAttribute('data-theme', view.theme);
  document.title = `${market.symbol} · TradeEyeShot`;
  feed = createFeed({ log: (...a) => console.debug(LOG, ...a) });
  registerVolume();
  registerCloseLine();
  chart = KC.init(ui.chart, {
    locale: 'en-US',
    styles: styles(),
    thousandsSeparator: { sign: ',' }, // 45,152.00
    layout: { barSpaceLimit: { min: 1, max: 50 } },
  });
  if (!chart) throw new Error('chart library init returned null');
  chart.setBarSpace(BAR_SPACE);
  chart.setOffsetRightDistance(60);
  chart.createIndicator({ name: 'STD_CLOSE', paneId: PANE_MAIN, zLevel: -1 }, true);
  chart.createIndicator({ name: 'STD_VOL', paneId: PANE_VOL });
  chart.setPaneOptions({ id: PANE_VOL, height: VOLUME_PANE_H, minHeight: 40 });
  syncCloseLine();
  renderBar();
  chart.setSymbol(symbolInfo());
  chart.setPeriod(periodOf(view.interval));
  chart.setDataLoader(loader);

  chart.subscribeAction('onCrosshairChange', guard((c) => {
    hoverIndex = c && Number.isInteger(c.dataIndex) && c.paneId ? c.dataIndex : null;
    scheduleLegend();
  }));
  for (const a of ['onZoom', 'onScroll', 'onPaneDrag']) chart.subscribeAction(a, guard(() => scheduleLegend()));
  ui.chart.addEventListener('mouseleave', guard(() => {
    hoverIndex = null;
    scheduleLegend();
  }));
  new ResizeObserver(guard(() => {
    chart.resize();
    scheduleLegend();
  })).observe(ui.chart);
  ui.full.addEventListener('click', guard(toggleFullscreen));
  document.addEventListener('fullscreenchange', guard(renderBar));
  document.addEventListener('pointerdown', guard((e) => {
    if (pop && !pop.box.contains(e.target) && !pop.anchor.contains(e.target)) closePop();
  }), true);
  document.addEventListener('keydown', guard((e) => {
    if (e.key === 'Escape') closePop();
  }));
  window.addEventListener('blur', guard(closePop));
  window.addEventListener('resize', guard(closePop));
  TL.onSettingsChanged(guard((s) => {
    if (pendingSaves > 0) return; // our own saves: already applied
    apply(s);
  }));
  window.addEventListener('message', guard(onPageMessage));
  setInterval(guard(() => {
    if (market.linear && view.source === 'last' && document.visibilityState === 'visible') scheduleLegend(); // the live mark price
  }), 500);
  window.addEventListener('pagehide', guard(() => feed && feed.dispose()));

  // Debug handle for DevTools / tests (this page is the extension's own).
  window.__tlStd = { chart, feed, market, view: () => view, series: () => series.length };
  postToParent({ type: 'ready', symbol: market.symbol, category: market.category, interval: pageInterval || settings.tvInterval });
}

start().catch((e) => {
  console.warn(LOG, 'the simple chart could not start', e);
  setState('The chart could not start');
  postToParent({ type: 'failed', reason: String((e && e.message) || e).slice(0, 200) });
});
