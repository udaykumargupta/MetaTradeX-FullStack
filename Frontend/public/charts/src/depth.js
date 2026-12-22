// Pro mode's Depth view (depth.html): the depth chart of a market (Chart tab → Depth). Bids to the
// left of the mid price and asks to the right, each drawn as its running total from the mid
// outwards, stepped at every price level and filled below; hovering shows the price and the running
// totals there. The book is the public market order book stream
// (orderbook.200.<symbol>: a snapshot, then deltas), so this is the same market as the Pro chart.
//
// Query: symbol, category ('linear' | 'spot'), pd / vd (price / size decimals), base, quote (coins).
// The arithmetic is exported for the unit tests; the page part runs only inside depth.html.
import { MarketStream } from './market.js';

const TL = globalThis.TL || {};
const LOG = TL.LOG_PREFIX || '[TradeEyeShot]';
export const DEPTH = 200; // levels a side (the data source offers 200 on linear and spot)

// ── Arithmetic ──────────────────────────────────────────────────────────────────────────────────

export function emptyBook() {
  return { bids: new Map(), asks: new Map(), u: 0 };
}

// Applies one orderbook message: a snapshot replaces the book, a delta sets sizes (0 removes a level).
export function applyBook(book, msg) {
  const d = msg && msg.data;
  if (!d || typeof d !== 'object') return book;
  if (msg.type === 'snapshot') {
    book.bids.clear();
    book.asks.clear();
  }
  for (const [side, rows] of [['bids', d.b], ['asks', d.a]]) {
    if (!Array.isArray(rows)) continue;
    for (const row of rows) {
      const price = Number(row && row[0]);
      const qty = Number(row && row[1]);
      if (!(price > 0) || !Number.isFinite(qty)) continue;
      if (qty <= 0) book[side].delete(price);
      else book[side].set(price, qty);
    }
  }
  if (Number.isFinite(Number(d.u))) book.u = Number(d.u);
  return book;
}

// Levels with running totals from the mid outwards: bids by falling price, asks by rising price.
// value = running total in the quote coin (Σ price × size).
export function cumulate(map, side) {
  const levels = [...map.entries()].sort((x, y) => (side === 'bids' ? y[0] - x[0] : x[0] - y[0]));
  let cum = 0;
  let value = 0;
  return levels.map(([p, q]) => {
    cum += q;
    value += p * q;
    return { p, q, cum, value };
  });
}

// The price range shown: centred on the mid price, as wide as the shorter side reaches, so both
// sides fill the chart to the same distance.
export function depthRange(bids, asks) {
  if (!bids.length || !asks.length) return null;
  const mid = (bids[0].p + asks[0].p) / 2;
  let half = Math.min(mid - bids[bids.length - 1].p, asks[asks.length - 1].p - mid);
  if (!(half > 0)) half = Math.max(mid - bids[bids.length - 1].p, asks[asks.length - 1].p - mid, mid * 0.001);
  return { mid, lo: mid - half, hi: mid + half };
}

// Running total at the range edge on each side (the largest value drawn there).
export function totalWithin(levels, side, lo, hi) {
  let best = 0;
  for (const l of levels) {
    if (side === 'bids' ? l.p < lo : l.p > hi) break;
    best = l.cum;
  }
  return best;
}

// The running total at `price`: bids at or above it (left of the mid), asks at or below it (right).
export function sumAt(bids, asks, mid, price) {
  const side = price <= mid ? 'bids' : 'asks';
  const levels = side === 'bids' ? bids : asks;
  let hit = null;
  for (const l of levels) {
    if (side === 'bids' ? l.p < price : l.p > price) break;
    hit = l;
  }
  return { side, level: hit, cum: hit ? hit.cum : 0, value: hit ? hit.value : 0 };
}

// About `count` round values between lo and hi (steps of 1, 2 or 5 × 10^n).
export function ticks(lo, hi, count) {
  const span = hi - lo;
  if (!(span > 0) || !(count > 0)) return [];
  const raw = span / count;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 5, 10].map((m) => m * mag).find((s) => s >= raw) || 10 * mag;
  const out = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi + step * 1e-9; v += step) out.push(Number(v.toPrecision(12)));
  return out;
}

export function formatNum(v, decimals) {
  if (!Number.isFinite(v)) return '';
  return v.toLocaleString('en-US', { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
}

// Axis labels: 1,234 · 12.3K · 4.56M.
export function compact(v) {
  const a = Math.abs(v);
  if (a >= 1e9) return `${(v / 1e9).toFixed(2)}B`;
  if (a >= 1e6) return `${(v / 1e6).toFixed(2)}M`;
  if (a >= 1e4) return `${(v / 1e3).toFixed(1)}K`;
  if (a >= 100) return v.toFixed(0);
  return String(Number(v.toPrecision(3)));
}

// ── The page ────────────────────────────────────────────────────────────────────────────────────

const PAD = { top: 40, right: 64, bottom: 24, left: 0 };
const COLORS = {
  dark: { up: '#20b26c', down: '#ef454a', grid: '#202124', text: '#6a6e72', strong: '#ffffff', cross: '#6a6e72' },
  light: { up: '#20b26c', down: '#ef454a', grid: '#f3f5f7', text: '#81858c', strong: '#121214', cross: '#81858c' },
};

function start() {
  const q = new URLSearchParams(location.search);
  const symbol = (q.get('symbol') || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  const category = q.get('category') === 'spot' ? 'spot' : 'linear';
  const intIn = (v, d) => (Number.isInteger(Number(v)) && Number(v) >= 0 && Number(v) <= 16 ? Number(v) : d);
  const pd = intIn(q.get('pd'), 2);
  const vd = intIn(q.get('vd'), 3);
  const coin = (v, d) => (/^[A-Z0-9]{1,30}$/.test(v || '') ? v : d);
  const base = coin(q.get('base'), symbol.replace(/USDT$/, ''));
  const quote = coin(q.get('quote'), 'USDT');

  const canvas = document.getElementById('depth');
  const tip = document.getElementById('tip');
  const stateEl = document.getElementById('state');
  const ctx = canvas.getContext('2d');
  let theme = 'dark';
  const book = emptyBook();
  let view = null; // the last drawn { bids, asks, range, x(), y(), plot }
  let hoverX = null;
  let frame = 0;
  let drawn = 0;

  function applyTheme(s) {
    theme = s && s.theme === 'light' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', theme);
    schedule();
  }

  function schedule() {
    if (!frame) frame = requestAnimationFrame(draw);
  }

  function draw() {
    frame = 0;
    const dpr = window.devicePixelRatio || 1;
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    if (!w || !h) return;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    const C = COLORS[theme];
    const bids = cumulate(book.bids, 'bids');
    const asks = cumulate(book.asks, 'asks');
    const range = depthRange(bids, asks);
    if (!range) {
      view = null;
      return;
    }
    const plot = { l: PAD.left, r: w - PAD.right, t: PAD.top, b: h - PAD.bottom };
    const top = Math.max(totalWithin(bids, 'bids', range.lo, range.hi), totalWithin(asks, 'asks', range.lo, range.hi)) * 1.12 || 1;
    const x = (p) => plot.l + ((p - range.lo) / (range.hi - range.lo)) * (plot.r - plot.l);
    const y = (c) => plot.b - (c / top) * (plot.b - plot.t);
    ctx.font = "400 11px 'TL Inter', Inter, -apple-system, system-ui, sans-serif";

    // grid and size axis (right)
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    for (const v of ticks(0, top, Math.max(2, Math.floor((plot.b - plot.t) / 60)))) {
      const yy = Math.round(y(v)) + 0.5;
      if (yy < plot.t) continue;
      ctx.strokeStyle = C.grid;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(plot.l, yy);
      ctx.lineTo(plot.r, yy);
      ctx.stroke();
      ctx.fillStyle = C.text;
      if (v > 0) ctx.fillText(compact(v), plot.r + 8, yy);
    }
    // price axis (bottom)
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    const xt = ticks(range.lo, range.hi, Math.max(2, Math.floor((plot.r - plot.l) / 110)));
    const xd = xt.length > 1 ? Math.min(pd, Math.max(0, Math.ceil(-Math.log10(xt[1] - xt[0]) - 1e-9))) : pd;
    for (const v of xt) {
      const xx = x(v);
      if (xx < plot.l + 24 || xx > plot.r - 24) continue;
      ctx.fillStyle = C.text;
      ctx.fillText(formatNum(v, xd), xx, plot.b + 6);
    }

    // the two sides: stepped running totals from the best price outwards, filled to the axis
    const side = (levels, dir, color) => {
      if (!levels.length) return;
      const edge = dir < 0 ? plot.l : plot.r;
      ctx.beginPath();
      ctx.moveTo(x(levels[0].p), plot.b);
      let last = 0;
      for (const l of levels) {
        const xx = x(l.p);
        if (dir < 0 ? xx < plot.l : xx > plot.r) break;
        ctx.lineTo(xx, y(last));
        ctx.lineTo(xx, y(l.cum));
        last = l.cum;
      }
      ctx.lineTo(edge, y(last));
      const outline = new Path2D();
      ctx.lineTo(edge, plot.b);
      ctx.closePath();
      const grad = ctx.createLinearGradient(0, plot.t, 0, plot.b);
      grad.addColorStop(0, color + '4d');
      grad.addColorStop(1, color + '0d');
      ctx.fillStyle = grad;
      ctx.fill();
      // the line on top (same path without the closing edges)
      outline.moveTo(x(levels[0].p), plot.b);
      last = 0;
      for (const l of levels) {
        const xx = x(l.p);
        if (dir < 0 ? xx < plot.l : xx > plot.r) break;
        outline.lineTo(xx, y(last));
        outline.lineTo(xx, y(l.cum));
        last = l.cum;
      }
      outline.lineTo(edge, y(last));
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.5;
      ctx.stroke(outline);
    };
    ctx.save();
    ctx.beginPath();
    ctx.rect(plot.l, 0, plot.r - plot.l, h);
    ctx.clip();
    side(bids, -1, C.up);
    side(asks, 1, C.down);
    ctx.restore();

    // mid price, centred at the top
    ctx.textAlign = 'center';
    ctx.textBaseline = 'alphabetic';
    ctx.fillStyle = C.text;
    ctx.fillText('Mid Price', x(range.mid), 16);
    ctx.font = "500 13px 'TL Inter', Inter, -apple-system, system-ui, sans-serif";
    ctx.fillStyle = C.strong;
    // the mid of two prices can fall half a tick between them: one more decimal then
    const onTick = Math.abs(range.mid * 10 ** pd - Math.round(range.mid * 10 ** pd)) < 1e-6;
    ctx.fillText(formatNum(range.mid, onTick ? pd : Math.min(16, pd + 1)), x(range.mid), 32);

    view = { bids, asks, range, x, y, plot };
    drawn++;
    drawHover();
  }

  function drawHover() {
    if (!view || hoverX === null || hoverX < view.plot.l || hoverX > view.plot.r) {
      tip.hidden = true;
      return;
    }
    const { bids, asks, range, plot, y } = view;
    const C = COLORS[theme];
    const price = range.lo + ((hoverX - plot.l) / (plot.r - plot.l)) * (range.hi - range.lo);
    const s = sumAt(bids, asks, range.mid, price);
    const yy = y(s.cum);
    ctx.save();
    ctx.setLineDash([4, 4]);
    ctx.strokeStyle = C.cross;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(Math.round(hoverX) + 0.5, plot.t);
    ctx.lineTo(Math.round(hoverX) + 0.5, plot.b);
    ctx.stroke();
    ctx.restore();
    if (s.level) {
      ctx.fillStyle = s.side === 'bids' ? C.up : C.down;
      ctx.beginPath();
      ctx.arc(hoverX, yy, 3.5, 0, Math.PI * 2);
      ctx.fill();
    }
    const lines = [
      ['Price', formatNum(price, pd)],
      [`Sum (${base})`, formatNum(s.cum, vd)],
      [`Sum (${quote})`, formatNum(s.value, 2)],
    ];
    tip.replaceChildren(...lines.map(([k, v]) => {
      const row = document.createElement('div');
      const a = document.createElement('span');
      const b = document.createElement('span');
      a.textContent = k;
      b.textContent = v;
      row.append(a, b);
      return row;
    }));
    tip.hidden = false;
    const tw = tip.offsetWidth;
    const th = tip.offsetHeight;
    const left = hoverX + 12 + tw > plot.r ? hoverX - 12 - tw : hoverX + 12;
    tip.style.left = `${Math.max(4, left)}px`;
    tip.style.top = `${Math.min(Math.max(plot.t, yy - th / 2), plot.b - th)}px`;
  }

  canvas.addEventListener('mousemove', (e) => {
    hoverX = e.offsetX;
    schedule();
  });
  canvas.addEventListener('mouseleave', () => {
    hoverX = null;
    schedule();
  });
  new ResizeObserver(schedule).observe(canvas);

  const stream = new MarketStream({
    category,
    topics: [`orderbook.${DEPTH}.${symbol}`],
    onMessage(msg) {
      applyBook(book, msg);
      if (book.bids.size && book.asks.size) stateEl.hidden = true;
      schedule();
    },
    onStatus(s) {
      if (s === 'reconnecting' && !(book.bids.size && book.asks.size)) {
        stateEl.hidden = false;
        stateEl.textContent = 'Reconnecting…';
      }
    },
  });
  if (!symbol) {
    stateEl.textContent = 'No market';
    return;
  }
  stream.start();
  window.addEventListener('pagehide', () => stream.stop());

  if (typeof TL.loadSettings === 'function') {
    TL.loadSettings().then(applyTheme, () => applyTheme(null));
    TL.onSettingsChanged(applyTheme);
  } else applyTheme(null);

  // for the live tests
  globalThis.__tlDepth = {
    info: () => (view ? { bids: view.bids.length, asks: view.asks.length, mid: view.range.mid, lo: view.range.lo, hi: view.range.hi, drawn, theme } : { bids: 0, asks: 0, drawn, theme }),
    hover: (px) => {
      hoverX = px;
      draw();
      return tip.hidden ? null : tip.innerText;
    },
    sumAt: (price) => (view ? sumAt(view.bids, view.asks, view.range.mid, price) : null),
  };
  console.info(LOG, 'depth chart for', symbol);
}

if (typeof document !== 'undefined' && document.getElementById('depth')) start();
