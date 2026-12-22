// TradeEyeShot — live bar feed for the "pro" chart mode (ES module, used by src/kline.js in
// the extension's own pro.html page).
//
// It answers the chart's two needs from the public market REST/WebSocket API (URLs built in
// src/market.js): history bars (`bars`) and live updates of the newest bar (`subscribe`). Every
// argument is validated (allow-lists, regexes, size caps) before anything reaches the network.
//
// Live bars: last-price bars come straight from the market kline stream; 1s bars are built from public
// trades and mark-price bars from ticker updates, both with the data source's own candle model (open =
// previous close, no skipped periods), seeded from the newest REST bar. After a WebSocket
// reconnect the newest bar of every live subscription is re-read from REST.

import {
  MarketApiError,
  MarketStream,
  KLINE_MAX_LIMIT,
  apiInterval,
  fetchBars,
  isMarketSymbol,
  minIntervalMs,
  nextPeriodStart,
  normalizeResolution,
  periodStart,
} from './market.js';

const TL = globalThis.TL;
const LOG = (TL && TL.LOG_PREFIX) || '[TradeEyeShot]';

// Request limits
const MAX_COUNT_BACK = 5000;
const MAX_BARS_PER_REQUEST = 5000; // also bounds how far back one `bars` call may page
const MAX_SUBS = 50; // live subscriptions at once
const MAX_TIME_S = 1e10; // `from`/`to` beyond this (year 2286) are rejected
const SECONDS_HISTORY_MS = 24 * 60 * 60 * 1000; // the data source keeps ~24 h of 1s klines
const HISTORY_START_MS = Date.UTC(2000, 0, 1); // barsAfter: no `start` before this
const RESYNC_BARS = 2; // newest REST bars read to seed or repair a live bar

// Live aggregation (1s bars from trades, mark bars from tickers). Trades are bucketed by their trade
// time `T` (live 1s bars matched the REST 1s klines in 460/460 seconds). The server's mark-price
// klines count a ticker update in the period containing ts − ~0.5 s: measured over 24 minute
// boundaries × 8 perps, every cut-off from +500 to +600 ms after the boundary explains all of them.
const MARK_TS_SKEW_MS = 550;
// With no event, a period is closed this long after it ends, so late events still count.
const FILL_TICK_MS = 200;
const FILL_LAG_MS = 400; // 1s bars: a new flat second should show promptly
const FILL_LAG_LONG_MS = 1500; // minute+ mark bars: a late update matters more than a prompt flat bar
// ...and only once the stream delivered a frame stamped after it ended (its watermark), so a
// stalled connection doesn't close bars whose events are still in flight: the chart can't amend a
// closed bar. 1s bars subscribe the symbol's tickers too, as a frequent heartbeat for the watermark.
// After this much silence bars close anyway.
const STALL_GIVE_UP_MS = 5000;
const MAX_FLAT_FILL = 300; // longer gaps (e.g. a sleeping tab) are skipped, not filled
const MAX_BUFFERED = 5000; // events held while a subscription is being seeded
const REPAIR_DELAY_MS = 2500; // after seeding and after a mark-bar rollover, re-read the server's newest bar once
const STREAM_IDLE_MS = 15000; // a stream with no topics closes after this (avoids churn on interval switches)

// REST pacing: the server allows 600 requests per 5 s per IP and bans the IP for 10 min beyond that.
const REST_CONCURRENCY = 4;
const REST_GAP_MS = 50;
// "Too many visits" / "IP rate limit" answers are transient (seen live while other tabs and tools
// shared the IP): back off and retry. HTTP 403 (the 10-minute ban) is never retried.
const RATE_LIMIT_CODES = [10006, 10018];
const RATE_LIMIT_BACKOFF_MS = [1000, 3000];

// ── Validation helpers ─────────────────────────────────────────────────────────────────────────

/** A call the feed refuses (bad arguments, limits). */
export class FeedError extends Error {
  constructor(message) {
    super(message);
    this.name = 'FeedError';
  }
}

function fail(message) {
  throw new FeedError(message);
}

// Plain object from any realm.
function isObj(v) {
  return Object.prototype.toString.call(v) === '[object Object]';
}

function shown(v) {
  try {
    return String(v).slice(0, 40);
  } catch {
    return typeof v; // e.g. an object whose toString is not callable
  }
}

function argCategory(v) {
  if (v !== 'linear' && v !== 'spot') fail(`bad category: ${shown(v)}`);
  return v;
}

function argSymbol(v) {
  if (!isMarketSymbol(v)) fail(`bad symbol: ${shown(v)}`);
  return v;
}

function argKind(v, category) {
  const kind = v === undefined ? 'last' : v;
  if (kind !== 'last' && kind !== 'mark') fail(`bad kind: ${shown(v)}`);
  if (kind === 'mark' && category !== 'linear') fail('mark bars exist for linear only');
  return kind;
}

function argResolution(v) {
  const code = normalizeResolution(v);
  if (!code) fail(`bad resolution: ${shown(v)}`);
  return code;
}

function argInt(v, name) {
  if (!Number.isSafeInteger(v)) fail(`bad ${name}: ${shown(v)}`);
  return v;
}

function argSeconds(v, name) {
  if (typeof v !== 'number' || !Number.isFinite(v) || Math.abs(v) > MAX_TIME_S) fail(`bad ${name}: ${shown(v)}`);
  return Math.max(0, v);
}

function errorText(e) {
  return String((e && e.message) || e || 'error').slice(0, 300);
}

const roundVolume = (v) => (v ? Number(v.toPrecision(12)) : 0); // trims float noise from summed sizes

// Wraps a callback so nothing ever throws into the stream's dispatch or a timer.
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

// ── Building blocks ──────────────────────────────────────────────────────────────────────────

// Runs async jobs with at most `max` in flight and at least `gapMs` between starts.
function createLimiter(max, gapMs) {
  const queue = [];
  let active = 0;
  let lastStart = 0;
  let timer = null;
  let closed = false;
  function pump() {
    while (!closed && active < max && queue.length) {
      const wait = lastStart + gapMs - Date.now();
      if (wait > 0) {
        if (!timer) {
          timer = setTimeout(() => {
            timer = null;
            pump();
          }, wait);
        }
        return;
      }
      const job = queue.shift();
      active++;
      lastStart = Date.now();
      Promise.resolve()
        .then(job.fn)
        .then(job.resolve, job.reject)
        .finally(() => {
          active--;
          pump();
        });
    }
  }
  const run = (fn) =>
    new Promise((resolve, reject) => {
      if (closed) return reject(new DOMException('Aborted', 'AbortError'));
      queue.push({ fn, resolve, reject });
      pump();
    });
  run.close = () => {
    closed = true;
    clearTimeout(timer);
    for (const job of queue.splice(0)) job.reject(new DOMException('Aborted', 'AbortError'));
  };
  return run;
}

function klineBar(d) {
  if (!isObj(d)) return null;
  const bar = { time: Number(d.start), open: +d.open, high: +d.high, low: +d.low, close: +d.close, volume: +d.volume };
  if (!Object.values(bar).every(Number.isFinite)) return null;
  bar.turnover = Number.isFinite(+d.turnover) ? +d.turnover : 0; // the quote currency's volume
  return bar;
}

function tradeEvent(t) {
  if (!isObj(t)) return null;
  const ev = { time: Number(t.T), price: Number(t.p), size: Number(t.v) };
  return Number.isFinite(ev.time) && ev.price > 0 && Number.isFinite(ev.price) && ev.size >= 0 && Number.isFinite(ev.size)
    ? ev
    : null;
}

// Bars being aggregated carry bookkeeping next to OHLCV (push() sends OHLCV only): `live` = an event
// was applied since the bar was opened or replaced by the server's; evHigh/evLow = extremes of those events
// (or of the server's bar); restOpen = the open is the server's, not our previous close.
const flatBar = (time, price) => ({
  time,
  open: price,
  high: price,
  low: price,
  close: price,
  volume: 0,
  turnover: 0,
  live: false,
  evHigh: -Infinity,
  evLow: Infinity,
  restOpen: false,
});
const restBar = (bar) => Object.assign({}, bar, { live: false, evHigh: bar.high, evLow: bar.low, restOpen: true });

function touch(touched, bar) {
  if (touched[touched.length - 1] !== bar) touched.push(bar);
}

// ── The feed ─────────────────────────────────────────────────────────────────────────────────

/**
 * Market data for one chart page.
 * @param {{log?: (...args) => void}} [options] log: optional verbose logger (warnings always go to console.warn).
 * @returns {{
 *   bars(args: {category, symbol, kind?, resolution, from, to, countBack?}): Promise<{bars: Array, noData: boolean}>,
 *   barsAfter(args: {category, symbol, kind?, resolution, from, countForward}): Promise<{bars: Array, noData: boolean, more: boolean}>,
 *   subscribe(args: {category, symbol, kind?, resolution}, onBar: (bar) => void): number,
 *   unsubscribe(subId: number): void,
 *   ticker(category: string, symbol: string): object|null,
 *   dispose(): void,
 *   state(): object,
 * }}
 *   bars: getBars-style semantics — every bar with from ≤ time < to (seconds), and at least
 *   countBack bars ending before `to` when the server has them; ascending, de-duplicated, time in ms.
 *   barsAfter: the bars that open at or after `from` (seconds), OLDEST FIRST, at most countForward
 *   (1…1000: one request); more = the server had that many (there may be newer ones).
 *   subscribe: calls onBar({time /*ms*\/, open, high, low, close, volume}) for every update of the
 *   newest bar (never an older one); returns the subscription id for unsubscribe.
 */
export function createFeed({ log } = {}) {
  const debug = typeof log === 'function' ? guard(log) : () => {};

  const abort = new AbortController(); // cancels in-flight REST on dispose
  const rest = createLimiter(REST_CONCURRENCY, REST_GAP_MS);
  const subs = new Map(); // subId -> sub
  const topicSubs = new Map(); // `${category}|${topic}` -> Set<sub>  (the topic refcount)
  const streams = new Map(); // category -> { stream, idleTimer }
  const downSince = new Map(); // category -> ms its stream went down (until it reconnects)
  const tickers = new Map(); // `${category}:${symbol}` -> ticker fields merged from snapshot + deltas
  let nextSubId = 1;
  let fillTimer = null;
  let disposed = false;

  // One REST call through the pacing limiter, retried with backoff when the server says "too many visits".
  async function restCall(fn) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await rest(fn);
      } catch (e) {
        const limited = e instanceof MarketApiError && RATE_LIMIT_CODES.includes(e.retCode);
        if (!limited || attempt >= RATE_LIMIT_BACKOFF_MS.length || disposed) throw e;
        console.info(LOG, `feed: rate limit (retCode ${e.retCode}), retrying in ${RATE_LIMIT_BACKOFF_MS[attempt]} ms`); // handled
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, RATE_LIMIT_BACKOFF_MS[attempt]);
          abort.signal.addEventListener('abort', () => (clearTimeout(timer), resolve()), { once: true });
        });
        if (disposed) throw new DOMException('Aborted', 'AbortError');
      }
    }
  }

  function checkAlive() {
    if (disposed) throw new DOMException('Aborted', 'AbortError');
  }

  // ── bars ──

  async function bars(args) {
    checkAlive();
    if (!isObj(args)) fail('bad args');
    const category = argCategory(args.category);
    const symbol = argSymbol(args.symbol);
    const kind = argKind(args.kind, category);
    const resolution = argResolution(args.resolution);
    const from = argSeconds(args.from, 'from');
    const to = argSeconds(args.to, 'to');
    const countBack = args.countBack === undefined || args.countBack === null ? 0 : argInt(args.countBack, 'countBack');
    if (countBack < 0 || countBack > MAX_COUNT_BACK) fail(`bad countBack: ${countBack}`);
    return loadBars({
      category,
      symbol,
      kind,
      interval: apiInterval(resolution),
      fromMs: Math.min(from, to) * 1000,
      toMs: to * 1000,
      countBack,
    });
  }

  // Every bar in [from, to), and at least countBack bars ending before `to` when the server has them.
  // The server pages newest-first, so walk back from `to` with `end`.
  async function loadBars({ category, symbol, kind, interval, fromMs, toMs, countBack }) {
    const none = { bars: [], noData: true };
    if (interval === '1s') {
      // 1s klines exist for linear last price only, and only for the last ~24 h.
      if (category !== 'linear' || kind !== 'last' || toMs <= Date.now() - SECONDS_HISTORY_MS) return none;
    }
    const need = Math.max(countBack, 1); // at least the bar before `to`: an empty result means "no older data"
    const span = minIntervalMs(interval);
    const pages = []; // oldest page first
    let have = 0;
    let endMs = Math.floor(toMs) - 1; // `to` is exclusive, the API's `end` inclusive
    while (have < MAX_BARS_PER_REQUEST) {
      const oldest = pages.length ? pages[0][0].time : endMs + 1;
      const toReachFrom = oldest > fromMs ? Math.ceil((oldest - fromMs) / span) : 0;
      const limit = Math.min(KLINE_MAX_LIMIT, MAX_BARS_PER_REQUEST - have, Math.max(need - have, toReachFrom, 1));
      let page;
      try {
        page = await restCall(() => fetchBars({ category, symbol, kind, interval, end: endMs, limit, signal: abort.signal }));
      } catch (e) {
        if (interval !== '1s' || (e && e.name === 'AbortError')) throw e;
        console.warn(LOG, `feed: 1s history for ${symbol} unavailable:`, errorText(e)); // undocumented interval
        break;
      }
      if (!page.length) break; // start of the server's history (or of the 24 h 1s window)
      pages.unshift(page);
      have += page.length;
      endMs = page[0].time - 1;
      if (page.length < limit) break; // the server had fewer: history starts here
      if (have >= need && page[0].time <= fromMs) break;
    }
    const byTime = new Map(); // de-duplicate defensively (pages don't overlap by construction)
    for (const page of pages) for (const b of page) if (b.time < toMs) byTime.set(b.time, b);
    const list = [...byTime.values()].sort((a, b) => a.time - b.time);
    let first = list.findIndex((b) => b.time >= fromMs);
    if (first < 0) first = list.length;
    const out = list.slice(Math.min(first, Math.max(0, list.length - need)));
    return out.length ? { bars: out, noData: false } : none;
  }

  async function barsAfter(args) {
    checkAlive();
    if (!isObj(args)) fail('bad args');
    const category = argCategory(args.category);
    const symbol = argSymbol(args.symbol);
    const kind = argKind(args.kind, category);
    const interval = apiInterval(argResolution(args.resolution));
    const from = argSeconds(args.from, 'from');
    const limit = argInt(args.countForward, 'countForward');
    if (limit < 1 || limit > KLINE_MAX_LIMIT) fail(`bad countForward: ${limit}`);
    const none = { bars: [], noData: true, more: false };
    // The server ignores a `start` near 0 (it answers the newest bars); it lists nothing before 2000.
    let start = Math.max(Math.ceil(from * 1000), HISTORY_START_MS);
    if (interval === '1s') {
      // 1s klines: linear last price, the last ~24 h; a `start` before that answers nothing (no snapping).
      if (category !== 'linear' || kind !== 'last') return none;
      start = Math.max(start, Date.now() - SECONDS_HISTORY_MS);
    }
    const page = await restCall(() => fetchBars({ category, symbol, kind, interval, start, limit, signal: abort.signal }));
    const out = page.filter((b) => b.time >= start);
    return out.length ? { bars: out, noData: false, more: page.length >= limit } : none;
  }

  // ── subscribe / unsubscribe ──

  function subscribe(args, onBar) {
    checkAlive();
    if (!isObj(args)) fail('bad args');
    if (typeof onBar !== 'function') fail('subscribe needs an onBar callback');
    if (subs.size >= MAX_SUBS) fail(`too many subscriptions (max ${MAX_SUBS})`);
    const category = argCategory(args.category);
    const symbol = argSymbol(args.symbol);
    const kind = argKind(args.kind, category);
    const interval = apiInterval(argResolution(args.resolution));
    // kline: the market kline stream as-is · trades: 1s bars from publicTrade · mark: bars from tickers
    const mode = kind === 'mark' ? 'mark' : interval === '1s' ? 'trades' : 'kline';
    const topic =
      mode === 'kline' ? `kline.${interval}.${symbol}` : mode === 'trades' ? `publicTrade.${symbol}` : `tickers.${symbol}`;
    // trades: + tickers as watermark heartbeat · kline (last price): + tickers, whose last price moves the
    // current bar between the kline stream's pushes (about one a second; tickers come about ten a second)
    const topics = mode === 'kline' || mode === 'trades' ? [topic, `tickers.${symbol}`] : [topic];
    const sub = {
      subId: nextSubId++,
      onBar,
      category,
      symbol,
      kind,
      interval,
      mode,
      topic, // the data topic
      topics, // every topic the subscription holds a reference on
      lastTime: -Infinity, // newest bar time pushed (the chart ignores older)
      lastPushAt: 0,
      skew: mode === 'mark' ? MARK_TS_SKEW_MS : 0, // event time → bar time offset
      cur: null, // aggregated modes: the bar being built
      lastEventT: -Infinity, // aggregated modes: newest event time accounted for (applied, folded or in a REST read)
      buffer: null, // aggregated modes: events held while seeding
      repairTimer: null,
      closed: false,
      onGap: typeof args.onGap === 'function' ? args.onGap : null, // a disconnect too long to repair bar by bar
      hold: null, // kline mode: stream bars held while a backfill is read (so it can still amend the bar it ends on)
      kbar: null, // kline mode: the newest bar pushed (OHLCV)
      tick: null, // kline mode: the newest ticker last price applied to it, { time (bar), price, ts }
      kline: null, // kline mode: the newest kline-stream push of the newest bar, { time (bar), ts, final }
    };
    subs.set(sub.subId, sub);
    addTopic(sub);
    if (mode !== 'kline') {
      seed(sub);
      if (!fillTimer) fillTimer = setInterval(guard(onFillTick), FILL_TICK_MS);
    }
    debug(`feed: +sub ${sub.subId} ${category} ${topic}${mode === 'kline' ? '' : ` → ${kind} ${interval} bars`}`);
    return sub.subId;
  }

  function unsubscribe(subId) {
    const sub = subs.get(subId);
    if (sub) closeSub(sub); // idempotent
  }

  function closeSub(sub) {
    sub.closed = true;
    sub.buffer = null;
    clearTimeout(sub.repairTimer);
    subs.delete(sub.subId);
    removeTopic(sub);
    debug(`feed: -sub ${sub.subId} ${sub.category} ${sub.topic}`);
  }

  function push(sub, bar) {
    if (disposed || sub.closed || !(bar.time >= sub.lastTime)) return;
    sub.lastTime = bar.time;
    if (sub.mode === 'kline') sub.kbar = { time: bar.time, open: bar.open, high: bar.high, low: bar.low, close: bar.close, volume: bar.volume, turnover: bar.turnover || 0 };
    sub.lastPushAt = Date.now();
    try {
      sub.onBar({ time: bar.time, open: bar.open, high: bar.high, low: bar.low, close: bar.close, volume: roundVolume(bar.volume), turnover: roundVolume(bar.turnover || 0) });
    } catch (e) {
      console.warn(LOG, 'feed: bar handler failed', e);
    }
  }

  // ── Topics and streams (one WebSocket per category, topics refcounted by subscriptions) ──

  function addTopic(sub) {
    for (const topic of sub.topics) {
      const key = `${sub.category}|${topic}`;
      let set = topicSubs.get(key);
      if (!set) {
        topicSubs.set(key, (set = new Set()));
        streamFor(sub.category).subscribe([topic]);
      }
      set.add(sub);
    }
  }

  function removeTopic(sub) {
    for (const topic of sub.topics) {
      const key = `${sub.category}|${topic}`;
      const set = topicSubs.get(key);
      if (!set || !set.delete(sub) || set.size) continue;
      topicSubs.delete(key);
      if (topic.startsWith('tickers.')) tickers.delete(`${sub.category}:${sub.symbol}`);
      const entry = streams.get(sub.category);
      if (entry) entry.stream.unsubscribe([topic]);
    }
    const entry = streams.get(sub.category);
    if (!entry || entry.stream.topicSet.size) return;
    clearTimeout(entry.idleTimer);
    entry.idleTimer = setTimeout(() => {
      if (disposed || streams.get(sub.category) !== entry || entry.stream.topicSet.size) return;
      streams.delete(sub.category);
      entry.stream.stop();
      debug(`feed: ${sub.category} stream closed (idle)`);
    }, STREAM_IDLE_MS);
  }

  function streamFor(category) {
    let entry = streams.get(category);
    if (!entry) {
      const stream = new MarketStream({
        category,
        onMessage: (msg) => onStreamMessage(category, msg),
        onStatus: (status, info) => onStreamStatus(category, status, info),
      });
      entry = { stream, idleTimer: null };
      streams.set(category, entry);
      stream.start();
    }
    clearTimeout(entry.idleTimer);
    entry.idleTimer = null;
    return entry.stream;
  }

  function serverNow(category) {
    const entry = streams.get(category);
    return entry ? entry.stream.serverNow() : Date.now();
  }

  function onStreamStatus(category, status, info) {
    if (disposed) return;
    if (status === 'reconnecting') {
      if (!downSince.has(category)) downSince.set(category, Date.now());
      return;
    }
    if (status !== 'open' || !(info && info.reconnect)) return;
    const downMs = Date.now() - (downSince.get(category) || Date.now());
    downSince.delete(category);
    // Pushes may have been missed while disconnected: repair each live bar from REST.
    debug(`feed: ${category} stream reconnected after ${downMs} ms, resyncing live bars`);
    for (const sub of subs.values()) {
      if (sub.category !== category) continue;
      // Aggregated bars (1 s from trades, mark) closed while disconnected were filled flat: past a bar or
      // two the subscriber reloads them from REST.
      if (sub.mode !== 'kline' && sub.onGap && downMs >= 2 * minIntervalMs(sub.interval)) gap(sub);
      else {
        // A kline bar may have closed while disconnected: hold the stream's bars until the backfill is in, or the
        // stream's next bar would come first and the chart could no longer take the closed bar's final values.
        if (sub.mode === 'kline' && Number.isFinite(sub.lastTime) && periodStart(serverNow(category), sub.interval) > sub.lastTime) sub.hold = [];
        resync(sub);
      }
    }
  }

  function gap(sub) {
    if (sub.closed || disposed || !sub.onGap) return;
    try {
      sub.onGap();
    } catch (e) {
      console.warn(LOG, 'feed: gap handler failed', e);
    }
  }

  // A disconnect spanned a bar boundary: the bars since the last one pushed, from REST and in order (the last
  // pushed bar gets its final values, the missed ones are appended). Past one REST page, the subscriber reloads.
  async function backfill(sub, now) {
    const n = Math.ceil((now - sub.lastTime) / minIntervalMs(sub.interval)) + 1;
    if (n > KLINE_MAX_LIMIT) {
      releaseHold(sub);
      return gap(sub);
    }
    let page = [];
    try {
      page = await restCall(() =>
        fetchBars({ category: sub.category, symbol: sub.symbol, kind: sub.kind, interval: sub.interval, limit: Math.max(RESYNC_BARS, n), signal: abort.signal }),
      );
    } catch (e) {
      if (!disposed && !sub.closed && !(e && e.name === 'AbortError')) console.warn(LOG, `feed: backfill of ${sub.topic} failed:`, errorText(e));
    }
    if (sub.closed || disposed) return undefined;
    if (page.length) debug(`feed: backfilled ${sub.topic} from ${new Date(sub.lastTime).toISOString()} (${page.length} bars read)`);
    for (const bar of page) if (bar.time >= sub.lastTime) push(sub, bar);
    releaseHold(sub); // then the stream's bars that came meanwhile (older ones are dropped by push)
    return undefined;
  }

  function releaseHold(sub) {
    const held = sub.hold || [];
    sub.hold = null;
    for (const bar of held) push(sub, bar);
  }

  function onStreamMessage(category, msg) {
    if (disposed || typeof msg.topic !== 'string') return;
    const topic = msg.topic;
    if (topic.startsWith('tickers.')) mergeTicker(category, msg);
    const set = topicSubs.get(`${category}|${topic}`);
    if (!set || !set.size) return;
    if (topic.startsWith('kline.')) {
      const rows = (Array.isArray(msg.data) ? msg.data : []).map((d) => [klineBar(d), d]).filter((r) => r[0]);
      const list = rows.map((r) => r[0]);
      for (const sub of set) {
        if (sub.hold) sub.hold.push(...list);
        else {
          for (const [bar, d] of rows) {
            push(sub, withNewerTick(sub, bar, d, msg.ts)); // closed bar, then the new one
            // what a later ticker is checked against: a bar the stream closed is final, and a ticker sent before
            // this push is older than its close
            const ts = Number.isFinite(Number(d.timestamp)) ? Number(d.timestamp) : msg.ts;
            if (sub.kbar && sub.kbar.time === bar.time) sub.kline = { time: bar.time, ts: Number.isFinite(ts) ? ts : -Infinity, final: d.confirm === true };
          }
        }
      }
    } else if (topic.startsWith('publicTrade.')) {
      const events = (Array.isArray(msg.data) ? msg.data : []).map(tradeEvent).filter(Boolean);
      feed(set, events.sort((a, b) => a.time - b.time));
    } else if (topic.startsWith('tickers.')) {
      const d = msg.data;
      if (isObj(d) && d.lastPrice !== undefined && d.lastPrice !== null && d.lastPrice !== '') {
        for (const sub of set) if (sub.mode === 'kline') applyTick(sub, Number(d.lastPrice), msg.ts);
      }
      // Linear deltas carry only changed fields: no markPrice means the mark is unchanged.
      if (!isObj(d) || d.markPrice === undefined || d.markPrice === null || d.markPrice === '') return;
      const price = Number(d.markPrice);
      const time = Number.isFinite(msg.ts) ? msg.ts : serverNow(category);
      const markSubs = [...set].filter((sub) => sub.mode === 'mark'); // 1s subs hold it as a heartbeat only
      if (price > 0 && Number.isFinite(price)) feed(markSubs, [{ time, price, size: 0 }]);
    }
  }

  // A ticker's last price on the bar being built (kline mode): close, and high/low if it goes past them.
  // Only inside the newest bar's period (a new bar waits for the kline stream, which brings its open and
  // volume), only newer than the last one applied and than the kline stream's own newest close of the bar, never
  // on a bar the stream has closed (confirm), and not while a backfill holds the stream's bars.
  function applyTick(sub, price, ts) {
    const bar = sub.kbar;
    if (!bar || sub.hold || sub.closed || !(price > 0) || !Number.isFinite(price) || !Number.isFinite(ts)) return;
    const time = periodStart(ts, sub.interval);
    if (time !== bar.time || (sub.tick && ts <= sub.tick.ts)) return;
    // not on a bar the stream has closed, nor older than the stream's newest close of it
    const k = sub.kline;
    if (k && k.time === bar.time && (k.final || ts <= k.ts)) return;
    sub.tick = { time, price, ts };
    if (price === bar.close) return;
    push(sub, { time, open: bar.open, high: Math.max(bar.high, price), low: Math.min(bar.low, price), close: price, volume: bar.volume, turnover: bar.turnover });
  }

  // A kline push made before the newest ticker applied to its bar keeps that ticker's price, so the chart
  // doesn't step back to an older one. A closed bar (confirm) is final and taken as sent.
  function withNewerTick(sub, bar, d, msgTs) {
    const t = sub.tick;
    if (!t || t.time !== bar.time || d.confirm === true) return bar;
    const ts = Number.isFinite(Number(d.timestamp)) ? Number(d.timestamp) : msgTs;
    if (!(t.ts > ts)) return bar;
    return { time: bar.time, open: bar.open, high: Math.max(bar.high, t.price), low: Math.min(bar.low, t.price), close: t.price, volume: bar.volume, turnover: bar.turnover };
  }

  function mergeTicker(category, msg) {
    if (!isObj(msg.data)) return;
    const key = `${category}:${msg.topic.slice('tickers.'.length)}`;
    if (!topicSubs.has(`${category}|${msg.topic}`)) return;
    const known = tickers.get(key);
    if (msg.type === 'snapshot' || !known) tickers.set(key, Object.assign({}, msg.data));
    else Object.assign(known, msg.data);
  }

  // ── Aggregated bars (1s from trades, mark from tickers) ──

  function feed(set, events) {
    if (!events.length) return;
    for (const sub of set) {
      if (sub.buffer) {
        if (sub.buffer.length + events.length <= MAX_BUFFERED) sub.buffer.push(...events);
        continue;
      }
      const touched = [];
      for (const ev of events) applyEvent(sub, ev, touched);
      for (const bar of touched) push(sub, bar);
    }
  }

  // The data source's candle model (verified against its own 1s and mark klines): O = previous close, H/L
  // include O, C = last price, V = Σ trade size; a period without events is flat with V = 0.
  function applyEvent(sub, { time, price, size }, touched) {
    const start = periodStart(time - sub.skew, sub.interval);
    let cur = sub.cur;
    if (cur && start < cur.time) return foldLate(sub, time, price, touched);
    if (!cur) cur = sub.cur = flatBar(start, price);
    else if (start > cur.time) cur = rollTo(sub, start, touched);
    cur.evHigh = Math.max(cur.evHigh, price);
    cur.evLow = Math.min(cur.evLow, price);
    cur.high = Math.max(cur.high, price);
    cur.low = Math.min(cur.low, price);
    cur.close = price;
    cur.volume += size;
    cur.turnover = (cur.turnover || 0) + size * price;
    cur.live = true;
    sub.lastEventT = Math.max(sub.lastEventT, time);
    touch(touched, cur);
  }

  // An event that arrives after its bar was closed (a delivery stall) can't change that bar any more —
  // the chart only updates its newest bar. But when it is newer than everything accounted for, the
  // bars since then were flat and its price is the current bar's open (open = previous close).
  function foldLate(sub, time, price, touched) {
    const cur = sub.cur;
    if (time < sub.lastEventT || cur.restOpen) return;
    sub.lastEventT = time;
    cur.open = price;
    if (!cur.live) cur.close = price;
    cur.high = Math.max(cur.open, cur.close, cur.evHigh);
    cur.low = Math.min(cur.open, cur.close, cur.evLow);
    touch(touched, cur);
  }

  // Closes the current bar and opens the one starting at `start`, adding flat bars for the periods
  // in between. Returns the new current bar.
  function rollTo(sub, start, touched) {
    let prev = sub.cur;
    let t = nextPeriodStart(prev.time, sub.interval);
    for (let n = 0; t < start && n < MAX_FLAT_FILL; n++) {
      prev = flatBar(t, prev.close);
      touch(touched, prev);
      t = nextPeriodStart(t, sub.interval);
    }
    sub.cur = flatBar(start, prev.close);
    if (sub.mode === 'mark' && sub.interval !== '1s') scheduleRepair(sub);
    return sub.cur;
  }

  function scheduleRepair(sub) {
    clearTimeout(sub.repairTimer);
    sub.repairTimer = setTimeout(() => {
      sub.repairTimer = null;
      resync(sub);
    }, REPAIR_DELAY_MS);
  }

  // Opens the next bar on time even when no event arrives (quiet market, unchanged mark price).
  function onFillTick() {
    let aggregating = false;
    for (const sub of subs.values()) {
      if (sub.mode === 'kline') continue;
      aggregating = true;
      if (!sub.cur || sub.buffer) continue;
      const lag = sub.interval === '1s' ? FILL_LAG_MS : FILL_LAG_LONG_MS;
      let start = periodStart(serverNow(sub.category) - sub.skew - lag, sub.interval);
      if (start <= sub.cur.time) continue;
      const entry = streams.get(sub.category);
      if (entry && Date.now() - entry.stream.lastFrameAt < STALL_GIVE_UP_MS) {
        start = Math.min(start, periodStart(entry.stream.watermark - sub.skew, sub.interval));
        if (start <= sub.cur.time) continue; // nothing delivered past this bar yet: it may still get events
      }
      const touched = [];
      touch(touched, rollTo(sub, start, touched));
      for (const bar of touched) push(sub, bar);
    }
    if (!aggregating) {
      clearInterval(fillTimer);
      fillTimer = null;
    }
  }

  // REST has the bars for linear last price at every interval and for mark price above 1s.
  function hasRestBars(sub) {
    return sub.interval !== '1s' || (sub.category === 'linear' && sub.kind === 'last');
  }

  function newestRestBar(sub) {
    return restCall(() =>
      fetchBars({
        category: sub.category,
        symbol: sub.symbol,
        kind: sub.kind,
        interval: sub.interval,
        limit: RESYNC_BARS,
        signal: abort.signal,
      }),
    ).then((page) => page[page.length - 1] || null);
  }

  // Aggregated bars start from the server's newest REST bar (the forming one), so open/high/low/volume
  // match the server's from the first push; events arriving meanwhile are buffered and replayed.
  async function seed(sub) {
    sub.buffer = [];
    let bar = null;
    if (hasRestBars(sub)) {
      try {
        const rb = await newestRestBar(sub);
        bar = rb && restBar(rb);
        if (bar) sub.lastEventT = Math.max(sub.lastEventT, serverNow(sub.category)); // events up to now are in it
      } catch (e) {
        if (!disposed && !sub.closed && !(e && e.name === 'AbortError')) {
          console.warn(LOG, `feed: could not seed ${sub.topic} ${sub.interval}:`, errorText(e));
        }
      }
    } else if (sub.mode === 'mark') {
      // Mark 1s has no REST history: start from the last streamed mark price, if any.
      const t = tickers.get(`${sub.category}:${sub.symbol}`);
      const mp = t ? Number(t.markPrice) : NaN;
      if (mp > 0) bar = flatBar(periodStart(serverNow(sub.category) - sub.skew, sub.interval), mp);
    }
    if (sub.closed || disposed) return;
    if (bar && (!sub.cur || bar.time >= sub.cur.time)) sub.cur = bar;
    const buffered = sub.buffer || [];
    sub.buffer = null;
    const touched = [];
    for (const ev of buffered) applyEvent(sub, ev, touched);
    for (const b of touched) push(sub, b);
    // An event between the REST snapshot and the topic going live would be missed (wrong close
    // until the next event): re-read the server's newest bar once shortly after.
    if (hasRestBars(sub)) scheduleRepair(sub);
  }

  // Re-reads the server's newest bar and folds it in: after a reconnect (pushes may have been missed; the
  // chart only takes updates to its newest bar, so only that one is repaired) and shortly after a
  // mark-bar rollover (our open may differ from the server's by a missed update).
  async function resync(sub) {
    if (sub.closed || disposed || !hasRestBars(sub)) return;
    if (sub.mode === 'kline' && Number.isFinite(sub.lastTime)) {
      const now = serverNow(sub.category);
      if (periodStart(now, sub.interval) > sub.lastTime) return backfill(sub, now);
    }
    releaseHold(sub);
    const startedAt = Date.now();
    let bar;
    try {
      bar = await newestRestBar(sub);
    } catch (e) {
      if (!disposed && !sub.closed && !(e && e.name === 'AbortError')) {
        console.warn(LOG, `feed: resync of ${sub.topic} failed:`, errorText(e));
      }
      return;
    }
    if (!bar || sub.closed || disposed) return;
    if (bar.time === sub.lastTime && sub.lastPushAt > startedAt && sub.mode === 'kline') return; // stream was fresher
    if (sub.mode === 'kline') return push(sub, bar);
    if (sub.buffer) return; // still seeding from an even newer read
    const cur = sub.cur;
    if (!cur || bar.time > cur.time || (bar.time === cur.time && !cur.live)) {
      sub.cur = restBar(bar); // nothing streamed into ours: the server's bar as-is
    } else if (bar.time === cur.time) {
      // The server's bar is authoritative up to the read (our open may be a missed update off); our
      // close and the extremes of our events are the live part.
      cur.open = bar.open;
      cur.restOpen = true;
      cur.evHigh = Math.max(cur.evHigh, bar.high);
      cur.evLow = Math.min(cur.evLow, bar.low);
      cur.high = Math.max(cur.open, cur.close, cur.evHigh);
      cur.low = Math.min(cur.open, cur.close, cur.evLow);
      if (sub.mode === 'trades') {
        cur.volume = Math.max(cur.volume, bar.volume);
        cur.turnover = Math.max(cur.turnover || 0, bar.turnover || 0);
      }
    } else {
      return; // REST is behind the stream
    }
    sub.lastEventT = Math.max(sub.lastEventT, serverNow(sub.category)); // older late events are in the server's bar
    push(sub, sub.cur);
  }

  // Latest merged ticker fields of a symbol whose tickers topic is subscribed (mark subs, 1s subs).
  function ticker(category, symbol) {
    const t = tickers.get(`${category}:${symbol}`);
    return t ? Object.assign({}, t) : null;
  }

  // ── Lifecycle ──

  function dispose() {
    if (disposed) return;
    disposed = true;
    abort.abort();
    rest.close();
    clearInterval(fillTimer);
    fillTimer = null;
    for (const sub of subs.values()) {
      sub.closed = true;
      clearTimeout(sub.repairTimer);
    }
    subs.clear();
    topicSubs.clear();
    tickers.clear();
    for (const { stream, idleTimer } of streams.values()) {
      clearTimeout(idleTimer);
      stream.stop();
    }
    streams.clear();
    debug('feed: disposed');
  }

  // Debug snapshot (also used by the tests).
  function state() {
    return {
      disposed,
      subs: [...subs.values()].map((s) => ({ subId: s.subId, category: s.category, topics: s.topics, mode: s.mode, interval: s.interval })),
      topics: [...topicSubs.entries()].map(([k, set]) => ({ key: k, refs: set.size })),
      streams: [...streams.entries()].map(([category, e]) => ({ category, topics: e.stream.topics, opens: e.stream.opens, running: e.stream.running })),
    };
  }

  return { bars, barsAfter, subscribe, unsubscribe, ticker, dispose, state };
}
