// One market's live order book, trades and ticker, read straight from the exchange's public WebSocket stream
// (no backend in between). A port of the old MarketData service (MarketData/internal/book/book.go and
// MarketData/internal/bybit/feed.go) to the browser, producing the same values the trade screen read from it:
//
//   meta   — { category, symbol, base, quote, tickSize, priceDecimals, sizeDecimals }
//   status — connecting | live | reconnecting | offline, with error (a message, or null)
//   book   — { u, ts, step, bids, asks, bestBid, bestAsk }: up to 30 [price, size] rows a side, best first,
//            prices grouped in steps of `group` ticks (bids rounded down, asks up), sizes with sizeDecimals
//   trades — newest first, up to 60 { i, p, q, s: Buy | Sell, t }
//   ticker — the 24 h ticker fields listed in TICKER_KEYS, as strings
//
// Prices are exact decimals held as whole numbers of 10^-priceDecimals, so grouping and comparing never meet
// float rounding. Sizes are plain numbers: they are only summed and shown.
//
// Nothing here touches React: MarketFeed calls onUpdate(patch) at most every 100 ms with the parts that changed.

export const REST_HOSTS = {
  live: "https://api.bybit.com",
  testnet: "https://api-testnet.bybit.com",
};
export const STREAM_HOSTS = {
  live: "wss://stream.bybit.com/v5/public",
  testnet: "wss://stream-testnet.bybit.com/v5/public",
};

export const BOOK_DEPTH = 30; // rows a side handed to the order book
export const KEEP_TRADES = 60;
// The exchange's order-book stream depth. 1000 (as the old MarketData service used) rather than 50/200: the coarse
// 50x/100x price steps need that many levels to fill BOOK_DEPTH grouped rows. The cost is a larger snapshot per tab.
export const STREAM_BOOK_LEVELS = 1000;
export const PUBLISH_MS = 100;
export const PING_MS = 20000;
export const DIAL_TIMEOUT_MS = 10000;
export const READ_TIMEOUT_MS = 45000;
export const FIRST_BACKOFF_MS = 500;
export const MAX_BACKOFF_MS = 30000;
export const OFFLINE_AFTER = 3; // failed attempts in a row (never live) before the status says offline
export const MAX_GROUP = 100000;

// The ticker fields passed on; the rest of the exchange's ticker is dropped.
export const TICKER_KEYS = new Set([
  "lastPrice",
  "prevPrice24h",
  "price24hPcnt",
  "highPrice24h",
  "lowPrice24h",
  "volume24h",
  "turnover24h",
  "markPrice",
  "indexPrice",
  "fundingRate",
  "nextFundingTime",
  "openInterest",
  "openInterestValue",
  "usdIndexPrice",
]);

const SYMBOL_RE = /^[A-Z0-9]{2,30}$/;
export const validCategory = (c) => c === "linear" || c === "spot";
export const validSymbol = (s) => typeof s === "string" && SYMBOL_RE.test(s);

// ---- exact decimal prices ----

// The decimals a step like "0.010" really uses (2): trailing zeros don't count.
export function decimals(step) {
  const s = String(step ?? "");
  const i = s.indexOf(".");
  if (i < 0) return 0;
  return s.slice(i + 1).replace(/0+$/, "").length;
}

// Reads a decimal string exactly into whole units of 10^-pd. Digits past pd must be zeros.
export function parsePrice(str, pd) {
  let s = String(str ?? "").trim();
  const neg = s.startsWith("-");
  if (neg) s = s.slice(1);
  const dot = s.indexOf(".");
  const intPart = dot < 0 ? s : s.slice(0, dot);
  let frac = dot < 0 ? "" : s.slice(dot + 1);
  if (intPart === "" && frac === "") throw new Error("book: empty price");
  if (!/^\d*$/.test(intPart) || !/^\d*$/.test(frac)) throw new Error(`book: bad price ${str}`);
  if (frac.length > pd) {
    if (/[^0]/.test(frac.slice(pd))) throw new Error(`book: price ${str} finer than the market's tick`);
    frac = frac.slice(0, pd);
  }
  frac += "0".repeat(pd - frac.length);
  const digits = (intPart + frac).replace(/^0+(?=\d)/, "") || "0";
  const v = Number(digits);
  if (!Number.isSafeInteger(v)) throw new Error(`book: price ${str} out of range`);
  return neg && v !== 0 ? -v : v;
}

// Writes v (whole units of 10^-pd) with exactly pd decimals.
export function formatPrice(v, pd) {
  const neg = v < 0;
  let s = String(Math.abs(v));
  if (pd > 0) {
    if (s.length <= pd) s = "0".repeat(pd - s.length + 1) + s;
    s = `${s.slice(0, s.length - pd)}.${s.slice(s.length - pd)}`;
  }
  return neg ? `-${s}` : s;
}

// ---- the order book ----

export class NotReadyError extends Error {
  constructor() {
    super("book: delta before snapshot");
    this.name = "NotReadyError";
  }
}

// One market's book from snapshot and delta messages.
export class OrderBook {
  constructor(pd) {
    this.pd = pd;
    this.bids = new Map(); // price units → size
    this.asks = new Map();
    this.ready = false; // a snapshot has been applied
    this.updateID = 0; // the exchange's update id of the last applied message
  }

  // Empties the book; deltas are ignored until the next snapshot.
  reset() {
    this.bids.clear();
    this.asks.clear();
    this.ready = false;
    this.updateID = 0;
  }

  // Applies one message. A snapshot replaces the book; a delta sets each level's size, size 0 removing it. A
  // delta whose update id is not newer than the last applied one is skipped as stale (returns false). Throws
  // NotReadyError for a delta before any snapshot, and an Error for a malformed level.
  apply(snapshot, bids, asks, updateID) {
    if (snapshot) {
      this.bids.clear();
      this.asks.clear();
      this.ready = true;
    } else {
      if (!this.ready) throw new NotReadyError();
      if (updateID !== 0 && updateID <= this.updateID) return false;
    }
    this.#set(this.bids, bids);
    this.#set(this.asks, asks);
    this.updateID = updateID;
    return true;
  }

  #set(side, levels) {
    for (const l of levels || []) {
      if (!Array.isArray(l) || l.length < 2) throw new Error("book: bad level");
      const p = parsePrice(l[0], this.pd);
      const sz = Number(l[1]);
      if (typeof l[1] !== "string" || l[1].trim() === "" || !Number.isFinite(sz)) {
        throw new Error(`book: bad size ${l[1]}`);
      }
      if (sz <= 0) side.delete(p);
      else side.set(p, sz);
    }
  }

  // The best bid and ask levels as [price, size], or null while either side is empty.
  best() {
    let bid = null;
    for (const [p, s] of this.bids) if (bid === null || p > bid[0]) bid = [p, s];
    if (bid === null) return null;
    let ask = null;
    for (const [p, s] of this.asks) if (ask === null || p < ask[0]) ask = [p, s];
    if (ask === null) return null;
    return { bid, ask };
  }

  // Up to depth levels a side, best first, as [price units, size], with prices merged into steps of step units.
  // Bids round down to their step and asks up, so a grouped book never crosses and each row holds the whole
  // size that sits at or beyond its price within the step.
  grouped(step, depth) {
    const st = step >= 1 ? step : 1;
    return { bids: group(this.bids, st, depth, true), asks: group(this.asks, st, depth, false) };
  }
}

function group(side, step, depth, isBid) {
  const prices = [...side.keys()].sort(isBid ? (a, b) => b - a : (a, b) => a - b);
  const out = [];
  for (const p of prices) {
    const r = p % step; // exact: whole numbers within the safe range
    let bucket = p - r;
    if (r < 0) bucket -= step; // floor for a negative price
    if (!isBid && bucket !== p) bucket += step; // asks round up
    const last = out[out.length - 1];
    if (last && last[0] === bucket) {
      last[1] += side.get(p);
      continue;
    }
    if (out.length === depth) break;
    out.push([bucket, side.get(p)]);
  }
  return out;
}

// The book as the order-book panel reads it, grouped in steps of step units.
export function bookView(book, step, pd, vd, ts) {
  const { bids, asks } = book.grouped(step, BOOK_DEPTH);
  const enc = (levels) => levels.map(([p, s]) => [formatPrice(p, pd), s.toFixed(vd)]);
  const view = { u: book.updateID, ts, step: formatPrice(step, pd), bids: enc(bids), asks: enc(asks) };
  const best = book.best(); // the real top of the book, whatever the grouping
  if (best) {
    view.bestBid = formatPrice(best.bid[0], pd);
    view.bestAsk = formatPrice(best.ask[0], pd);
  }
  return view;
}

// ---- market rules ----

// The meta of a market already looked up by lib/chartMarket's findMarket ({ category, symbol, base, quote, tick,
// qtyStep }), or null when it lacks the tick or size step or its tick is unusable (the caller then looks the
// market up with fetchMeta, which reports a bad tick size as an error).
export function metaFromMarket(market) {
  if (!market || !market.tick || !market.qtyStep) return null;
  try {
    return makeMeta(market.category, market.symbol, market.base, market.quote, market.tick, market.qtyStep);
  } catch {
    return null;
  }
}

function makeMeta(category, symbol, base, quote, tickSize, sizeStep) {
  const tick = String(tickSize);
  const pd = decimals(tick);
  let units;
  try {
    units = parsePrice(tick, pd);
  } catch {
    units = 0;
  }
  if (!(units > 0)) throw new Error(`bybit: bad tick size ${tick}`);
  return {
    category,
    symbol,
    base: base || "",
    quote: quote || "",
    tickSize: tick,
    priceDecimals: pd,
    sizeDecimals: decimals(sizeStep),
  };
}

// The meta of an instruments-info list item (linear: lotSizeFilter.qtyStep; spot: basePrecision), or null
// when the exchange lists no such trading market.
export function metaFromInstrument(category, symbol, it) {
  if (!it || it.status !== "Trading" || it.symbol !== symbol) return null;
  const lot = it.lotSizeFilter || {};
  const step = lot.qtyStep || lot.basePrecision || "";
  return makeMeta(category, symbol, it.baseCoin, it.quoteCoin, it.priceFilter && it.priceFilter.tickSize, step);
}

// Looks a market up on the exchange's REST API: its meta, or null when there is no such trading market.
// Throws on a network failure or another refusal.
export async function fetchMeta({ category, symbol, net }, fetchFn = globalThis.fetch) {
  if (!validCategory(category) || !validSymbol(symbol)) return null;
  const base = REST_HOSTS[net] || REST_HOSTS.live;
  const q = new URLSearchParams({ category, symbol });
  const res = await fetchFn(`${base}/v5/market/instruments-info?${q}`);
  if (!res.ok) throw new Error(`bybit: instruments-info ${res.status}`);
  const json = await res.json();
  if (!json || json.retCode !== 0) {
    if (json && json.retCode === 10001) return null; // "params error: symbol invalid"
    throw new Error(`bybit: instruments-info ${json ? json.retCode : "?"} ${json ? json.retMsg : ""}`);
  }
  const list = (json.result && json.result.list) || [];
  return metaFromInstrument(category, symbol, list[0]);
}

export const normalizeGroup = (g) => {
  const n = Number(g);
  return Number.isInteger(n) && n >= 1 && n <= MAX_GROUP ? n : 1;
};

export const streamUrlFor = (net, category) => `${STREAM_HOSTS[net] || STREAM_HOSTS.live}/${category}`;

// A refusal that retrying the same request will not fix (no such market, subscription refused).
class RefusedError extends Error {}

// ---- the live feed ----

// Follows one market over the public stream, reconnecting with backoff, and reports what changed through
// onUpdate(patch) at most every PUBLISH_MS. patch holds any of: meta, status + error, book, trades, ticker.
// opts: { category, symbol, net, market (a findMarket result, for its meta), group, onUpdate } and, for tests,
// WebSocket, fetch, now, setTimeout, clearTimeout, setInterval, clearInterval.
export class MarketFeed {
  constructor(opts) {
    this.category = opts.category;
    this.symbol = opts.symbol;
    this.net = opts.net === "testnet" ? "testnet" : "live";
    this.market = opts.market || null;
    this.group = normalizeGroup(opts.group);
    this.onUpdate = opts.onUpdate || (() => {});
    this.WS = opts.WebSocket || globalThis.WebSocket;
    this.fetch = opts.fetch || ((...a) => globalThis.fetch(...a));
    this.now = opts.now || (() => Date.now());
    this.setTimeout = opts.setTimeout || ((f, ms) => globalThis.setTimeout(f, ms));
    this.clearTimeout = opts.clearTimeout || ((t) => globalThis.clearTimeout(t));
    this.setInterval = opts.setInterval || ((f, ms) => globalThis.setInterval(f, ms));
    this.clearInterval = opts.clearInterval || ((t) => globalThis.clearInterval(t));

    this.meta = null;
    this.tick = 1;
    this.book = null;
    this.bookTS = 0;
    this.trades = []; // newest first
    this.ticker = {};
    this.status = "connecting";
    this.error = null;
    this.dirty = { meta: false, status: false, book: false, trades: false, ticker: false };

    this.stopped = false;
    this.started = false;
    this.ws = null;
    this.session = 0; // bumped whenever a connection ends: stale callbacks compare against it
    this.sessionStart = 0;
    this.sessionLive = false;
    this.failures = 0;
    this.backoff = FIRST_BACKOFF_MS;
    this.publishTimer = null;
    this.pingTimer = null;
    this.watchdog = null;
    this.retryTimer = null;
  }

  start() {
    if (this.started || this.stopped) return;
    this.started = true;
    this.publishTimer = this.setInterval(() => this.publish(), PUBLISH_MS);
    this.resolve();
  }

  stop() {
    if (this.stopped) return;
    this.stopped = true;
    this.session += 1;
    if (this.publishTimer !== null) this.clearInterval(this.publishTimer);
    if (this.retryTimer !== null) this.clearTimeout(this.retryTimer);
    this.publishTimer = null;
    this.retryTimer = null;
    this.#closeSocket();
  }

  // A new price step: the book is regrouped and handed over at once.
  setGroup(g) {
    const n = normalizeGroup(g);
    if (n === this.group) return;
    this.group = n;
    this.dirty.book = true;
    if (!this.stopped) this.publish();
  }

  #setStatus(status, error) {
    this.status = status;
    this.error = error ? String(error.message || error) : null;
    this.dirty.status = true;
  }

  async resolve() {
    if (this.stopped) return;
    if (!validCategory(this.category) || !validSymbol(this.symbol)) {
      this.#setStatus("offline", "bybit: no such trading market");
      this.publish();
      return;
    }
    let meta;
    try {
      meta = metaFromMarket(this.market);
      if (!meta) {
        meta = await fetchMeta({ category: this.category, symbol: this.symbol, net: this.net }, this.fetch);
      }
    } catch (err) {
      if (this.stopped) return;
      this.failures += 1;
      this.#setStatus(this.failures >= OFFLINE_AFTER ? "offline" : "reconnecting", err);
      this.#retry(() => this.resolve());
      return;
    }
    if (this.stopped) return;
    if (!meta) {
      this.#setStatus("offline", "bybit: no such trading market");
      this.publish();
      return;
    }
    this.meta = meta;
    this.tick = parsePrice(meta.tickSize, meta.priceDecimals);
    this.book = new OrderBook(meta.priceDecimals);
    this.dirty.meta = true;
    this.connect();
  }

  #retry(fn) {
    const wait = this.backoff;
    this.backoff = Math.min(this.backoff * 2, MAX_BACKOFF_MS);
    this.retryTimer = this.setTimeout(() => {
      this.retryTimer = null;
      if (!this.stopped) fn();
    }, wait);
  }

  connect() {
    if (this.stopped) return;
    this.session += 1;
    const sid = this.session;
    this.sessionStart = this.now();
    this.sessionLive = false;
    let ws;
    try {
      ws = new this.WS(streamUrlFor(this.net, this.category));
    } catch (err) {
      this.ws = null;
      this.#ended(sid, err);
      return;
    }
    this.ws = ws;
    this.#arm(sid, DIAL_TIMEOUT_MS, "stream: connect timed out");
    ws.onopen = () => {
      if (sid !== this.session) return;
      const sym = this.symbol;
      try {
        ws.send(
          JSON.stringify({
            op: "subscribe",
            req_id: "mtx",
            args: [`orderbook.${STREAM_BOOK_LEVELS}.${sym}`, `publicTrade.${sym}`, `tickers.${sym}`],
          })
        );
      } catch (err) {
        this.#ended(sid, err);
        return;
      }
      this.#arm(sid, READ_TIMEOUT_MS, "stream: no data for 45 s");
      this.pingTimer = this.setInterval(() => {
        try {
          ws.send('{"op":"ping"}');
        } catch {
          // the close handler deals with a dead socket
        }
      }, PING_MS);
    };
    ws.onmessage = (e) => {
      if (sid !== this.session) return;
      this.#arm(sid, READ_TIMEOUT_MS, "stream: no data for 45 s");
      if (typeof e.data !== "string") return; // the exchange sends text frames only
      try {
        this.handle(e.data);
      } catch (err) {
        this.#ended(sid, err);
      }
    };
    ws.onerror = () => {}; // a close event follows
    ws.onclose = (e) => {
      if (sid !== this.session) return;
      const code = e && e.code !== undefined ? e.code : "?";
      const reason = e && e.reason ? `: ${e.reason}` : "";
      this.#ended(sid, new Error(`stream closed (${code})${reason}`));
    };
  }

  #arm(sid, ms, message) {
    if (this.watchdog !== null) this.clearTimeout(this.watchdog);
    this.watchdog = this.setTimeout(() => {
      this.watchdog = null;
      this.#ended(sid, new Error(message));
    }, ms);
  }

  #closeSocket() {
    if (this.watchdog !== null) this.clearTimeout(this.watchdog);
    if (this.pingTimer !== null) this.clearInterval(this.pingTimer);
    this.watchdog = null;
    this.pingTimer = null;
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      ws.onopen = null;
      ws.onmessage = null;
      ws.onerror = null;
      ws.onclose = null;
      try {
        ws.close();
      } catch {
        // already closed
      }
    }
  }

  // A connection ended: reset the book, report it and reconnect after the backoff.
  #ended(sid, err) {
    if (sid !== this.session || this.stopped) return;
    this.session += 1;
    this.#closeSocket();
    if (this.book) {
      this.book.reset();
      this.dirty.book = true; // the panels drop the last book (book: null) instead of showing stale prices
    }
    if (this.sessionLive) this.failures = 0;
    this.failures += 1;
    const offline = err instanceof RefusedError || this.failures >= OFFLINE_AFTER;
    this.#setStatus(offline ? "offline" : "reconnecting", err);
    if (this.now() - this.sessionStart > 60000) this.backoff = FIRST_BACKOFF_MS;
    this.#retry(() => this.connect());
  }

  // Applies one stream message. Throws when the stream should be dropped and reopened.
  handle(raw) {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      throw new Error("stream: bad message");
    }
    if (!msg || typeof msg !== "object") return;
    if (msg.op === "subscribe" && msg.success === false) {
      throw new RefusedError(`subscribe refused: ${msg.ret_msg || ""}`);
    }
    const topic = typeof msg.topic === "string" ? msg.topic : "";
    if (topic.startsWith("orderbook.")) {
      if (!this.book) return;
      const d = msg.data || {};
      const u = Number(d.u) || 0;
      const snapshot = msg.type === "snapshot" || u === 1; // u = 1: the exchange restarted the stream
      try {
        this.book.apply(snapshot, d.b, d.a, u);
      } catch (err) {
        if (err instanceof NotReadyError) return;
        throw err;
      }
      this.bookTS = Number(msg.ts) || 0;
      this.dirty.book = true;
      this.sessionLive = true;
      if (this.status !== "live") this.#setStatus("live", null);
    } else if (topic.startsWith("publicTrade.")) {
      const list = Array.isArray(msg.data) ? msg.data : [];
      for (const t of list) {
        // oldest first in the message; we keep newest first
        this.trades.unshift({ i: String(t.i), p: String(t.p), q: String(t.v), s: String(t.S), t: Number(t.T) });
      }
      if (this.trades.length > KEEP_TRADES) this.trades.length = KEEP_TRADES;
      if (list.length) this.dirty.trades = true;
    } else if (topic.startsWith("tickers.")) {
      const d = msg.data && typeof msg.data === "object" ? msg.data : {};
      for (const [k, v] of Object.entries(d)) {
        if (TICKER_KEYS.has(k) && typeof v === "string" && v !== "") this.ticker[k] = v;
      }
      this.dirty.ticker = true;
    }
  }

  // Hands the parts that changed since the last call to onUpdate.
  publish() {
    if (this.stopped) return;
    const patch = {};
    const d = this.dirty;
    if (d.meta) patch.meta = this.meta;
    if (d.status) {
      patch.status = this.status;
      patch.error = this.error;
    }
    if (d.ticker && Object.keys(this.ticker).length > 0) patch.ticker = { ...this.ticker };
    if (d.trades) patch.trades = this.trades.slice();
    if (d.book && this.book && this.meta) {
      // null until a snapshot arrives (after a reconnect too): the panels show "Loading order book…"
      patch.book = this.book.ready
        ? bookView(this.book, this.tick * this.group, this.meta.priceDecimals, this.meta.sizeDecimals, this.bookTS)
        : null;
    }
    this.dirty = { meta: false, status: false, book: false, trades: false, ticker: false };
    if (Object.keys(patch).length > 0) this.onUpdate(patch);
  }
}
