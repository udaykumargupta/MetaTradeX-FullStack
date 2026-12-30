// Unit tests for lib/bybitStream.js, on Node's built-in runner (no extra packages):
//   cd Frontend && node --test src/lib/
// The book cases mirror MarketData/internal/book/book_test.go and the feed cases its feed_test.go.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  BOOK_DEPTH,
  KEEP_TRADES,
  MarketFeed,
  NotReadyError,
  OrderBook,
  bookView,
  decimals,
  fetchMeta,
  formatPrice,
  metaFromInstrument,
  metaFromMarket,
  normalizeGroup,
  parsePrice,
  streamUrlFor,
} from "./bybitStream.js";

test("parsePrice / formatPrice round trip exactly", () => {
  const cases = [
    ["43000.5", 1, 430005, "43000.5"],
    ["43000.50", 1, 430005, "43000.5"],
    ["43000", 2, 4300000, "43000.00"],
    ["0.0001234", 7, 1234, "0.0001234"],
    [".5", 1, 5, "0.5"],
    ["12", 0, 12, "12"],
    ["0.00", 2, 0, "0.00"],
  ];
  for (const [input, pd, want, out] of cases) {
    assert.equal(parsePrice(input, pd), want, input);
    assert.equal(formatPrice(want, pd), out, input);
  }
  assert.throws(() => parsePrice("1.25", 1), /finer/);
  assert.throws(() => parsePrice("", 1));
  assert.throws(() => parsePrice("1e5", 1));
});

test("decimals ignores trailing zeros", () => {
  const cases = { "0.10": 1, "0.5": 1, 1: 0, "0.000100": 4, "5.0": 0 };
  for (const [input, want] of Object.entries(cases)) assert.equal(decimals(input), want, input);
});

test("snapshot, delta and stale updates", () => {
  const b = new OrderBook(1);
  assert.throws(() => b.apply(false, [["100.0", "1"]], [], 1), NotReadyError);
  b.apply(true, [["100.0", "1"], ["99.5", "2"]], [["100.5", "3"], ["101.0", "4"]], 10);
  assert.equal(b.apply(false, [["100.0", "0"], ["99.8", "5"]], [["100.5", "1.5"]], 11), true);
  assert.equal(b.apply(false, [["99.8", "0"]], [], 11), false); // same update id: skipped
  assert.deepEqual(b.best(), { bid: [998, 5], ask: [1005, 1.5] });
  assert.equal(b.updateID, 11);
  b.apply(true, [["50.0", "1"]], [["51.0", "1"]], 1); // a new snapshot replaces everything
  const g = b.grouped(1, 10);
  assert.equal(g.bids.length, 1);
  assert.equal(g.asks.length, 1);
  assert.throws(() => b.apply(false, [["50.0", "abc"]], [], 2), /bad size/);
});

test("grouping rounds bids down and asks up", () => {
  const b = new OrderBook(1); // tick 0.1
  b.apply(
    true,
    [["100.4", "1"], ["100.0", "2"], ["99.9", "3"], ["99.1", "4"], ["98.0", "5"]],
    [["100.5", "1"], ["100.9", "2"], ["101.0", "3"], ["101.1", "4"]],
    1
  );
  const g = b.grouped(10, 10); // step 1.0
  assert.deepEqual(g.bids, [[1000, 3], [990, 7], [980, 5]]);
  assert.deepEqual(g.asks, [[1010, 6], [1020, 4]]);
  const shallow = b.grouped(1, 2);
  assert.deepEqual(shallow.bids, [[1004, 1], [1000, 2]]);
  assert.deepEqual(shallow.asks, [[1005, 1], [1009, 2]]);
});

test("bookView formats prices, sizes, the step and the real top of the book", () => {
  const b = new OrderBook(1);
  b.apply(true, [["100.4", "1.5"], ["100.0", "2"]], [["100.5", "0.25"]], 7);
  const v = bookView(b, 10, 1, 3, 1700000000000);
  assert.deepEqual(v, {
    u: 7,
    ts: 1700000000000,
    step: "1.0",
    bids: [["100.0", "3.500"]],
    asks: [["101.0", "0.250"]],
    bestBid: "100.4",
    bestAsk: "100.5",
  });
  const deep = new OrderBook(0);
  const many = Array.from({ length: 50 }, (_, i) => [String(1000 - i), "1"]);
  deep.apply(true, many, [], 1);
  const dv = bookView(deep, 1, 0, 0, 0);
  assert.equal(dv.bids.length, BOOK_DEPTH);
  assert.equal(dv.bestBid, undefined); // no asks: no top of the book
});

test("meta from a findMarket result and from instruments-info", () => {
  const m = metaFromMarket({ category: "linear", symbol: "BTCUSDT", base: "BTC", quote: "USDT", tick: "0.10", qtyStep: "0.001" });
  assert.deepEqual(m, {
    category: "linear",
    symbol: "BTCUSDT",
    base: "BTC",
    quote: "USDT",
    tickSize: "0.10",
    priceDecimals: 1,
    sizeDecimals: 3,
  });
  assert.equal(metaFromMarket({ category: "spot", symbol: "BTCUSDT" }), null);
  // an unusable tick falls back to the instruments-info lookup instead of throwing
  assert.equal(metaFromMarket({ ...m, tick: "0", qtyStep: "0.001" }), null);
  assert.equal(metaFromMarket({ ...m, tick: "abc", qtyStep: "0.001" }), null);

  const spot = metaFromInstrument("spot", "ETHUSDT", {
    symbol: "ETHUSDT",
    status: "Trading",
    baseCoin: "ETH",
    quoteCoin: "USDT",
    priceFilter: { tickSize: "0.01" },
    lotSizeFilter: { basePrecision: "0.00001" },
  });
  assert.equal(spot.priceDecimals, 2);
  assert.equal(spot.sizeDecimals, 5);
  assert.equal(metaFromInstrument("spot", "ETHUSDT", { symbol: "ETHUSDT", status: "PreLaunch" }), null);
  assert.throws(() =>
    metaFromInstrument("linear", "XUSDT", { symbol: "XUSDT", status: "Trading", priceFilter: { tickSize: "0" }, lotSizeFilter: {} })
  );
});

test("fetchMeta reads instruments-info and maps not-found to null", async () => {
  const calls = [];
  const reply = (body, ok = true) => async (url) => {
    calls.push(url);
    return { ok, status: ok ? 200 : 503, json: async () => body };
  };
  const item = {
    symbol: "BTCUSDT",
    status: "Trading",
    baseCoin: "BTC",
    quoteCoin: "USDT",
    priceFilter: { tickSize: "0.10" },
    lotSizeFilter: { qtyStep: "0.001" },
  };
  const m = await fetchMeta({ category: "linear", symbol: "BTCUSDT", net: "testnet" }, reply({ retCode: 0, result: { list: [item] } }));
  assert.equal(m.tickSize, "0.10");
  assert.equal(calls[0], "https://api-testnet.bybit.com/v5/market/instruments-info?category=linear&symbol=BTCUSDT");
  assert.equal(await fetchMeta({ category: "linear", symbol: "NOPEUSDT" }, reply({ retCode: 10001, retMsg: "params error" })), null);
  assert.equal(await fetchMeta({ category: "linear", symbol: "BTCUSDT" }, reply({ retCode: 0, result: { list: [] } })), null);
  assert.equal(await fetchMeta({ category: "options", symbol: "BTCUSDT" }, reply({})), null);
  await assert.rejects(fetchMeta({ category: "linear", symbol: "BTCUSDT" }, reply({}, false)));
});

test("normalizeGroup and stream URLs", () => {
  assert.equal(normalizeGroup(5), 5);
  assert.equal(normalizeGroup(0), 1);
  assert.equal(normalizeGroup(2.5), 1);
  assert.equal(normalizeGroup(100001), 1);
  assert.equal(streamUrlFor("live", "spot"), "wss://stream.bybit.com/v5/public/spot");
  assert.equal(streamUrlFor("testnet", "linear"), "wss://stream-testnet.bybit.com/v5/public/linear");
});

// ---- the feed, over a fake socket and a fake clock ----

function harness() {
  let now = 0;
  let nextId = 1;
  const timers = new Map(); // id → { at, fn, every }
  const sockets = [];
  class FakeSocket {
    constructor(url) {
      this.url = url;
      this.sent = [];
      this.closed = false;
      sockets.push(this);
    }
    send(s) {
      this.sent.push(s);
    }
    close() {
      this.closed = true;
    }
  }
  const updates = [];
  const env = {
    WebSocket: FakeSocket,
    now: () => now,
    setTimeout: (fn, ms) => {
      timers.set(nextId, { at: now + ms, fn, every: 0 });
      return nextId++;
    },
    clearTimeout: (id) => timers.delete(id),
    setInterval: (fn, ms) => {
      timers.set(nextId, { at: now + ms, fn, every: ms });
      return nextId++;
    },
    clearInterval: (id) => timers.delete(id),
    fetch: async () => {
      throw new Error("no network in tests");
    },
    onUpdate: (p) => updates.push(p),
  };
  const advance = (ms) => {
    const end = now + ms;
    for (;;) {
      let due = null;
      for (const [id, t] of timers) if (t.at <= end && (due === null || t.at < due[1].at)) due = [id, t];
      if (!due) break;
      const [id, t] = due;
      now = t.at;
      if (t.every) t.at += t.every;
      else timers.delete(id);
      t.fn();
    }
    now = end;
  };
  const merged = () => Object.assign({}, ...updates);
  return { env, sockets, updates, advance, merged };
}

const market = { category: "linear", symbol: "BTCUSDT", base: "BTC", quote: "USDT", tick: "0.10", qtyStep: "0.001" };
const send = (ws, obj) => ws.onmessage({ data: JSON.stringify(obj) });
const snapshot = (bids, asks, u = 100) => ({
  topic: "orderbook.1000.BTCUSDT",
  type: "snapshot",
  ts: 1000,
  data: { s: "BTCUSDT", b: bids, a: asks, u },
});

async function started(h, extra = {}) {
  const feed = new MarketFeed({ category: "linear", symbol: "BTCUSDT", net: "live", market, ...h.env, ...extra });
  feed.start();
  await Promise.resolve();
  return feed;
}

test("feed subscribes, goes live on the first book and publishes every 100 ms", async () => {
  const h = harness();
  const feed = await started(h);
  assert.equal(h.sockets.length, 1);
  const ws = h.sockets[0];
  assert.equal(ws.url, "wss://stream.bybit.com/v5/public/linear");
  ws.onopen();
  assert.deepEqual(JSON.parse(ws.sent[0]), {
    op: "subscribe",
    req_id: "mtx",
    args: ["orderbook.1000.BTCUSDT", "publicTrade.BTCUSDT", "tickers.BTCUSDT"],
  });
  h.advance(100);
  assert.equal(h.merged().meta.priceDecimals, 1);

  send(ws, snapshot([["100.0", "1"], ["99.9", "2"]], [["100.1", "3"]]));
  send(ws, { topic: "orderbook.1000.BTCUSDT", type: "delta", ts: 1100, data: { b: [["99.9", "0"]], a: [], u: 101 } });
  assert.equal(h.updates.length, 1); // nothing more until the next publish tick
  h.advance(100);
  const s = h.merged();
  assert.equal(s.status, "live");
  assert.equal(s.error, null);
  assert.deepEqual(s.book, {
    u: 101,
    ts: 1100,
    step: "0.1",
    bids: [["100.0", "1.000"]],
    asks: [["100.1", "3.000"]],
    bestBid: "100.0",
    bestAsk: "100.1",
  });

  h.advance(20000);
  assert.ok(ws.sent.includes('{"op":"ping"}'));

  feed.setGroup(10); // regrouped at once, no reconnect
  assert.equal(h.updates[h.updates.length - 1].book.step, "1.0");
  assert.equal(h.sockets.length, 1);
  feed.stop();
  assert.equal(ws.closed, true);
});

test("trades are kept newest first, at most 60; tickers merge known non-empty fields", async () => {
  const h = harness();
  const feed = await started(h);
  const ws = h.sockets[0];
  ws.onopen();
  const trade = (n) => ({ T: 1000 + n, S: n % 2 ? "Buy" : "Sell", v: "0.5", p: String(100 + n), i: `t${n}`, BT: false });
  send(ws, { topic: "publicTrade.BTCUSDT", type: "snapshot", ts: 1, data: [trade(1), trade(2)] });
  h.advance(100);
  assert.deepEqual(h.merged().trades, [
    { i: "t2", p: "102", q: "0.5", s: "Sell", t: 1002 },
    { i: "t1", p: "101", q: "0.5", s: "Buy", t: 1001 },
  ]);
  send(ws, { topic: "publicTrade.BTCUSDT", ts: 2, data: Array.from({ length: 70 }, (_, i) => trade(i + 3)) });
  h.advance(100);
  const trades = h.merged().trades;
  assert.equal(trades.length, KEEP_TRADES);
  assert.equal(trades[0].i, "t72");

  send(ws, { topic: "tickers.BTCUSDT", type: "snapshot", ts: 3, data: { symbol: "BTCUSDT", lastPrice: "100.5", markPrice: "100.4", bid1Price: "100" } });
  send(ws, { topic: "tickers.BTCUSDT", type: "delta", ts: 4, data: { lastPrice: "100.6", markPrice: "" } });
  h.advance(100);
  assert.deepEqual(h.merged().ticker, { lastPrice: "100.6", markPrice: "100.4" });
  feed.stop();
});

test("u = 1 replaces the book; deltas before a snapshot are skipped", async () => {
  const h = harness();
  const feed = await started(h);
  const ws = h.sockets[0];
  ws.onopen();
  send(ws, { topic: "orderbook.1000.BTCUSDT", type: "delta", ts: 1, data: { b: [["1.0", "1"]], a: [], u: 5 } });
  h.advance(100);
  assert.equal(h.merged().book, undefined);
  send(ws, snapshot([["100.0", "1"]], [["100.1", "1"]], 50));
  send(ws, { topic: "orderbook.1000.BTCUSDT", type: "delta", ts: 2, data: { b: [["90.0", "1"]], a: [["91.0", "1"]], u: 1 } });
  h.advance(100);
  assert.deepEqual(h.merged().book.bids, [["90.0", "1.000"]]);
  feed.stop();
});

test("a dropped stream resets the book, reports reconnecting and retries with backoff", async () => {
  const h = harness();
  const feed = await started(h);
  let ws = h.sockets[0];
  ws.onopen();
  send(ws, snapshot([["100.0", "1"]], [["100.1", "1"]]));
  h.advance(100);
  ws.onclose({ code: 1006, reason: "" });
  assert.equal(feed.book.ready, false);
  h.advance(100);
  assert.equal(h.merged().status, "reconnecting");
  assert.equal(h.merged().book, null); // the stale book is withdrawn
  assert.match(h.merged().error, /1006/);
  h.advance(399); // first retry after 500 ms (100 already passed)
  assert.equal(h.sockets.length, 1);
  h.advance(1);
  assert.equal(h.sockets.length, 2);

  // three attempts in a row that never go live: offline (still retrying)
  ws = h.sockets[1];
  ws.onclose({ code: 1006 });
  h.advance(1000);
  ws = h.sockets[2];
  ws.onclose({ code: 1006 });
  h.advance(100);
  assert.equal(h.merged().status, "offline");
  h.advance(5000);
  assert.ok(h.sockets.length >= 4);

  const last = h.sockets[h.sockets.length - 1];
  last.onopen();
  send(last, snapshot([["100.0", "1"]], [["100.1", "1"]]));
  h.advance(100);
  assert.equal(h.merged().status, "live");
  feed.stop();
});

test("silence for 45 s drops the stream; a refused subscription is offline", async () => {
  const h = harness();
  const feed = await started(h);
  const ws = h.sockets[0];
  ws.onopen();
  h.advance(45000);
  assert.equal(ws.closed, true);
  h.advance(100);
  assert.match(h.merged().error, /no data/);
  h.advance(900);
  const ws2 = h.sockets[1];
  ws2.onopen();
  send(ws2, { success: false, ret_msg: "Invalid symbol", op: "subscribe" });
  h.advance(100);
  assert.equal(h.merged().status, "offline");
  assert.match(h.merged().error, /Invalid symbol/);
  feed.stop();
});

test("a market the exchange doesn't list is offline without connecting", async () => {
  const h = harness();
  const fetch = async () => ({ ok: true, status: 200, json: async () => ({ retCode: 0, result: { list: [] } }) });
  const feed = new MarketFeed({ ...h.env, fetch, category: "spot", symbol: "NOPEUSDT", net: "live" });
  feed.start();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(h.sockets.length, 0);
  assert.equal(h.merged().status, "offline");
  feed.stop();
});

test("messages after stop are ignored", async () => {
  const h = harness();
  const feed = await started(h);
  const ws = h.sockets[0];
  const onmessage = ws.onmessage;
  feed.stop();
  const before = h.updates.length;
  onmessage({ data: JSON.stringify(snapshot([["100.0", "1"]], [["100.1", "1"]])) });
  h.advance(1000);
  assert.equal(h.updates.length, before);
});
