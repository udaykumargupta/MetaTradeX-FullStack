import { useEffect, useRef, useState } from "react";
import { errorText } from "@/lib/testnet";
import { isNumberText, onTick, tickMessage } from "@/lib/demo";
import { fmtNum, lastPrice, withCommas } from "@/lib/marketData";

// Below the chart on an exchange-style account (demo trading or the testnet, see ExchangeOrderPanel): the open
// position in this market (perpetuals) with a Market close (demo: also a Limit close and its TP/SL), the coins held
// (demo spot), the open limit orders (demo) and the order history of the market. The position's mark price and P&L
// follow the live stream; the lists reload after each order (placed) and on Refresh. Demo orders also fill, hit
// TP/SL or get liquidated on the server while nobody looks, so a demo account is polled every 3 s while the page is
// visible: when its open orders, position, wallet balance or order margin change, everything reloads (onPlaced) and
// the new history entries say what happened.

const STATUS = { Filled: "Filled", PartiallyFilled: "Partly filled", Rejected: "Rejected", Cancelled: "Cancelled", New: "Open" };
const pad = (n) => String(n).padStart(2, "0");
const time = (ms) => {
  if (!ms) return "";
  const d = new Date(Number(ms));
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
};
const signed = (n, d) => `${n >= 0 ? "+" : ""}${fmtNum(n, d)}`;
const tone = (n) => (n >= 0 ? "text-[#20b26c]" : "text-[#ef454a]");
const opposite = (side) => (side === "Buy" ? "Sell" : "Buy");
const POLL_MS = 3000;

// What the poll compares (never equity, available or unrealised P&L: they move with every tick).
const snapshotOf = (balance, position, open) =>
  JSON.stringify({
    ids: (open || []).map((o) => o.orderId).sort(),
    position: position ? [position.side, position.size, position.takeProfit, position.stopLoss] : null,
    wallet: balance?.coins?.find((c) => c.coin === "USDT")?.walletBalance ?? null,
    orderIM: balance?.totalOrderIM ?? null,
  });

const smallInput =
  "h-7 w-28 rounded bg-[#1e2027] px-2 text-right text-[#eaecef] outline-none border border-transparent focus:border-[#dc2626] [appearance:textfield]";
const smallButton =
  "h-6 px-2 rounded border border-[#2a2d35] text-[#eaecef] hover:border-[#dc2626] hover:text-[#dc2626] disabled:opacity-40";

const ExchangeOrders = ({ api, market, stream, placed = 0, onPlaced, actions }) => {
  const perp = market?.category === "linear";
  const demo = Boolean(api.demo);
  const firstTab = perp ? "positions" : demo ? "holdings" : "orders";
  const mkey = market ? `${market.category}:${market.symbol}` : null;
  const [tab, setTab] = useState(firstTab);
  const [positions, setPositions] = useState(null);
  const [holdings, setHoldings] = useState(null); // demo spot: [{ coin, walletBalance, locked, usdValue, avgPrice }]
  const [orders, setOrders] = useState(null); // the order history
  const [openOrders, setOpenOrders] = useState(null); // demo: resting limit orders
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(null); // what is being sent: "close-market:BTCUSDT", "close-limit:BTCUSDT", "cancel:<orderId>", "cancel-all", "tpsl"
  const [note, setNote] = useState(null); // { ok, text } after an action or a background change
  const [edit, setEdit] = useState(null); // { kind: "tpsl", symbol, tp, sl, error } | { kind: "limit", symbol, price, error }

  const keyRef = useRef(mkey); // the market shown: answers for another one are dropped
  const seq = useRef(0); // bumped by every load and user action: an older poll answer is ignored
  const lastLoad = useRef(0);
  const inflight = useRef(0); // loads and user actions under way: the poll waits
  const polling = useRef(false); // a poll's request is under way: the next poll waits for it (they never stack up)
  const failed = useRef(false); // the last load failed: the next poll that gets an answer reloads, so the lists heal
  const snapshot = useRef(null);
  const seen = useRef(null); // history orderIds already seen (null: not seeded yet)
  const background = useRef(0); // the seq of the load that follows a change the poll found: it describes new history entries
  const pollRef = useRef(() => {});
  const ownActions = useRef({ n: 0, busy: 0 });
  const acts = actions || ownActions; // orders and resets sent from the form (ExchangeOrderPanel): { n, busy }

  const pd = market?.pd ?? 2; // prices at the market's tick (an averaged entry has more decimals)
  const vd = market?.vd ?? 3;
  const base = market?.base || "";
  const px = (v) => (Number(v) ? fmtNum(v, pd) : "--");
  const pair = (a, b) => (Number(a) || Number(b) ? `${px(a)} / ${px(b)}` : "--");
  const thisPosition = (list) => list?.find((p) => p.symbol === market?.symbol) || null;

  // A history entry the user didn't make here, in words (null: nothing to say).
  const describe = (o) => {
    const amount = `${fmtNum(Number(o.cumExecQty) || o.qty, vd)} ${base}`;
    if (o.orderStatus === "Cancelled") return { ok: false, text: `Order cancelled${o.rejectReason ? `: ${o.rejectReason}` : ""}` };
    if (o.orderStatus !== "Filled") return null;
    const at = px(Number(o.triggerPrice) ? o.triggerPrice : o.avgPrice);
    if (o.stopOrderType === "TakeProfit") return { ok: true, text: `Take profit hit: closed ${amount} at ${at}` };
    if (o.stopOrderType === "StopLoss") return { ok: false, text: `Stop loss hit: closed ${amount} at ${at}` };
    if (o.orderType === "Liquidation") return { ok: false, text: `Position liquidated at ${px(o.avgPrice)}` };
    if (o.orderType === "Limit") return { ok: true, text: `Limit ${String(o.side).toLowerCase()} ${amount} filled at ${px(o.avgPrice)}` };
    return null;
  };

  const load = () => {
    if (!market) return;
    const key = mkey;
    const mine = ++seq.current;
    const a = acts.current.n;
    const tell = background.current === mine; // the load the poll asked for
    background.current = 0;
    lastLoad.current = mine;
    inflight.current += 1;
    failed.current = false;
    setError(null);
    const fail = (e) => {
      if (lastLoad.current === mine) {
        setError(errorText(e));
        failed.current = true;
      }
      return undefined;
    };
    const none = Promise.resolve(undefined);
    // Demo: one answer read at one moment (api.state), so the history, the lists and the poll's snapshot always
    // agree. The testnet has no such call: its parts are read separately.
    const parts = api.state
      ? api
          .state(market.category, market.symbol)
          .then((st) => [st.orders, perp ? st.positions : undefined, st.balance, st.openOrders])
          .catch((e) => [fail(e)])
      : Promise.all([
          api.orders(market.category, market.symbol).catch(fail),
          perp ? api.positions(market.symbol).catch(fail) : none,
          demo ? api.balance().catch(fail) : none,
          demo ? api.openOrders(market.category, market.symbol).catch(fail) : none,
        ]);
    parts
      .then(([history, list, balance, open]) => {
        if (keyRef.current !== key || lastLoad.current !== mine) return; // another market, or a newer load
        if (list) {
          setPositions(list);
          setEdit((ed) => (ed && !list.some((p) => p.symbol === ed.symbol) ? null : ed)); // its position is gone
        }
        if (balance && !perp) setHoldings((balance.coins || []).filter((c) => c.coin !== "USDT"));
        if (open) setOpenOrders(open);
        if (history) {
          setOrders(history);
          // only when no user action (here or in the form) overlapped this load: its own orders are not news
          const quiet = seq.current === mine && acts.current.n === a && !acts.current.busy;
          if (tell && quiet && seen.current) {
            const fresh = history.filter((o) => !seen.current.has(o.orderId)).map(describe).filter(Boolean);
            if (fresh.length) setNote({ ok: fresh.every((n) => n.ok), text: fresh.map((n) => n.text).join(" · ") });
          }
          seen.current = new Set(history.map((o) => o.orderId));
        }
        if (demo && balance && open && (!perp || list)) snapshot.current = snapshotOf(balance, thisPosition(list), open);
      })
      .finally(() => {
        inflight.current -= 1;
      });
  };

  const reload = () => (onPlaced ? onPlaced() : load()); // onPlaced: the form and every list reload

  // The poll: a background change (a fill, TP/SL, a liquidation) makes everything reload. After a failed load, the
  // first poll that gets an answer reloads too (its lists are hidden behind the error until then).
  const poll = () => {
    if (!market || inflight.current || polling.current || acts.current.busy) return;
    const key = mkey;
    const s = seq.current;
    const a = acts.current.n;
    polling.current = true;
    const parts = api.state
      ? api.state(market.category, market.symbol).then((st) => [st.balance, perp ? st.positions : null, st.openOrders])
      : Promise.all([
          api.balance(),
          perp ? api.positions(market.symbol) : Promise.resolve(null),
          api.openOrders(market.category, market.symbol),
        ]);
    parts
      .then(([balance, list, open]) => {
        if (keyRef.current !== key || seq.current !== s || inflight.current || acts.current.n !== a || acts.current.busy) return;
        if (failed.current) {
          reload(); // nothing to describe: the failed load's own order (if any) is not news
          return;
        }
        const now = snapshotOf(balance, thisPosition(list), open);
        if (snapshot.current === null) {
          snapshot.current = now;
          return;
        }
        if (now === snapshot.current) return;
        snapshot.current = now;
        background.current = seq.current + 1; // the seq the reload's load gets
        reload();
      })
      .catch(() => {})
      .finally(() => {
        polling.current = false;
      });
  };
  useEffect(() => {
    pollRef.current = poll;
  });

  // A user action: older poll answers are dropped, the reload after it describes nothing. fn gets here(): still on
  // the market the action was sent in (its note or editor error is not shown on another market).
  const act = async (what, fn) => {
    const key = mkey;
    const here = () => keyRef.current === key;
    seq.current += 1;
    background.current = 0;
    inflight.current += 1;
    setBusy(what);
    try {
      await fn(here);
    } finally {
      inflight.current -= 1;
      background.current = 0;
      setBusy(null);
    }
  };

  useEffect(() => {
    keyRef.current = mkey;
    setTab(firstTab);
    setOrders(null);
    setPositions(null);
    setHoldings(null);
    setOpenOrders(null);
    setNote(null);
    setEdit(null);
    snapshot.current = null;
    seen.current = null;
    background.current = 0;
  }, [market?.symbol, market?.category, api]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(load, [market?.symbol, market?.category, api, placed]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!demo || !mkey) return undefined;
    let timer = null;
    const stop = () => {
      if (timer) clearInterval(timer);
      timer = null;
    };
    const start = () => {
      if (!timer && document.visibilityState === "visible") timer = setInterval(() => pollRef.current(), POLL_MS);
    };
    const onVisibility = () => (document.visibilityState === "visible" ? start() : stop());
    start();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      stop();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [demo, mkey, api]);

  // The live mark price of this market, for the open position's P&L between reloads.
  const live = Number(stream?.ticker?.markPrice) || Number(stream?.trades?.[0]?.p) || 0;
  const lastTraded = Number(stream?.trades?.[0]?.p) || Number(stream?.ticker?.lastPrice) || 0;
  const tick = market?.tick || "";

  // Close the whole position, reduce-only (demo): at market, or with a GTC limit order at limitPrice.
  const close = (p, limitPrice) =>
    act(`${limitPrice ? "close-limit" : "close-market"}:${p.symbol}`, async (here) => {
      setNote(null);
      try {
        const order = { category: "linear", symbol: p.symbol, side: opposite(p.side), qty: String(p.size) };
        if (demo) {
          order.reduceOnly = true;
          order.orderType = limitPrice ? "Limit" : "Market";
          if (limitPrice) {
            order.price = limitPrice;
            order.timeInForce = "GTC";
          }
        }
        const r = await api.placeOrder(order);
        if (here()) {
          if (r.orderStatus === "New") setNote({ ok: true, text: `Limit close ${fmtNum(r.qty, vd)} ${base} at ${px(r.price)} placed` });
          else if (r.orderStatus && r.orderStatus !== "Filled") setNote({ ok: false, text: `${r.orderStatus}: ${r.rejectReason || "not closed"}` });
          else setNote({ ok: true, text: r.orderStatus ? `Closed at ${withCommas(r.avgPrice)} · realised ${signed(Number(r.realisedPnl) || 0, 2)} USDT` : "Close order sent" });
          setEdit(null);
        }
        reload();
      } catch (e) {
        if (!here()) return;
        if (limitPrice) setEdit((ed) => ed && { ...ed, error: errorText(e) });
        else setNote({ ok: false, text: errorText(e) });
      }
    });

  const sendLimitClose = (p) => {
    const price = String(edit?.price ?? "").trim();
    if (price !== "" && !isNumberText(price)) return setEdit((ed) => ({ ...ed, error: "Price must be a number" }));
    if (!(Number(price) > 0)) return setEdit((ed) => ({ ...ed, error: "Enter a price above 0" }));
    if (!onTick(price, tick)) return setEdit((ed) => ({ ...ed, error: tickMessage(tick) }));
    return close(p, price);
  };

  // takeProfit / stopLoss as typed: "" clears (text that isn't a number never gets here, see tpslTypo)
  const saveTpsl = (symbol, takeProfit, stopLoss) =>
    act("tpsl", async (here) => {
      setNote(null);
      try {
        await api.setTpsl({ symbol, takeProfit, stopLoss });
        if (here()) {
          setEdit(null);
          setNote({ ok: true, text: takeProfit === "" && stopLoss === "" ? "TP/SL cleared" : "TP/SL saved" });
        }
        reload();
      } catch (e) {
        if (here()) setEdit((ed) => ed && { ...ed, error: errorText(e) });
      }
    });
  // The editor's fields hold text: one that isn't a number is an error, never read as "clear" (null: both fine).
  const tpslTypo = (ed) =>
    String(ed.tp ?? "").trim() !== "" && !isNumberText(ed.tp)
      ? "Take profit must be a number"
      : String(ed.sl ?? "").trim() !== "" && !isNumberText(ed.sl)
        ? "Stop loss must be a number"
        : null;

  const cancel = (o) =>
    act(`cancel:${o.orderId}`, async (here) => {
      setNote(null);
      try {
        await api.cancelOrder(o.orderId);
        if (here()) setNote({ ok: true, text: "Order cancelled" });
      } catch (e) {
        if (here()) setNote({ ok: false, text: errorText(e) });
      }
      reload();
    });

  const cancelAll = () => {
    const n = openOrders?.length || 0;
    if (!n || !window.confirm(n === 1 ? `Cancel the open order in ${market.symbol}?` : `Cancel all ${n} open orders in ${market.symbol}?`)) return;
    act("cancel-all", async (here) => {
      setNote(null);
      try {
        const list = await api.cancelAll(market.category, market.symbol);
        const k = Array.isArray(list) ? list.length : 0;
        if (here()) setNote({ ok: true, text: `${k} order${k === 1 ? "" : "s"} cancelled` });
      } catch (e) {
        if (here()) setNote({ ok: false, text: errorText(e) });
      }
      reload();
    });
  };

  const tabs = [
    ...(perp ? [["positions", `Positions${positions?.length ? ` (${positions.length})` : ""}`]] : []),
    ...(demo && !perp ? [["holdings", `Holdings${holdings?.length ? ` (${holdings.length})` : ""}`]] : []),
    ...(demo ? [["open", `Open Orders (${openOrders?.length ?? 0})`]] : []),
    ["orders", "Order History"],
  ];
  const head = "grid gap-x-3 px-4 h-8 items-center text-[#71757a] sticky top-0 bg-[#101014]";
  // wider columns where the text is long (P&L, TP/SL, a status with its reason), so neighbours never touch
  const orderCols = demo
    ? "grid-cols-[minmax(0,1.1fr)_minmax(0,0.6fr)_minmax(0,0.6fr)_minmax(0,1fr)_minmax(0,0.9fr)_minmax(0,1fr)_minmax(0,0.9fr)_minmax(0,0.7fr)_minmax(0,0.9fr)_minmax(0,1.8fr)]"
    : "grid-cols-6";
  const positionCols = demo
    ? "grid-cols-[minmax(0,0.8fr)_minmax(0,0.7fr)_minmax(0,1fr)_minmax(0,1fr)_minmax(0,1fr)_minmax(0,0.7fr)_minmax(0,1.5fr)_minmax(0,1.7fr)_minmax(0,1.2fr)]"
    : "grid-cols-8";

  return (
    <div className="bg-[#101014] rounded-md text-[12px] tabular-nums">
      <div className="flex items-center gap-6 px-4 h-10 border-b border-[#1f2128]">
        <div className="flex gap-6 h-full" role="tablist">
          {tabs.map(([id, label]) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={tab === id}
              onClick={() => setTab(id)}
              className={`h-full text-[13px] font-medium border-b-2 whitespace-nowrap ${
                tab === id ? "text-[#eaecef] border-[#dc2626]" : "text-[#71757a] border-transparent hover:text-[#eaecef]"
              }`}
            >
              {label}
            </button>
          ))}
        </div>
        <span className="px-1.5 py-0.5 rounded bg-[#dc2626]/15 text-[11px] text-[#dc2626] whitespace-nowrap">{api.label}</span>
        {note && <span className={`truncate ${note.ok ? "text-[#20b26c]" : "text-[#ef454a]"}`} title={note.text}>{note.text}</span>}
        <button type="button" onClick={load} className="ml-auto text-[12px] text-[#adb1b8] hover:text-[#dc2626]">
          Refresh
        </button>
      </div>

      {error ? (
        <p className="px-4 py-8 text-center text-[#ef454a]">{error}</p>
      ) : tab === "holdings" ? (
        <div className="max-h-72 overflow-x-auto overflow-y-auto">
          <div className="min-w-[720px]">
            <div className={`${head} grid-cols-7`}>
              <span>Coin</span>
              <span className="text-right">Amount</span>
              <span className="text-right">In orders</span>
              <span className="text-right">Avg. cost</span>
              <span className="text-right">Last price</span>
              <span className="text-right">Value (USDT)</span>
              <span className="text-right">P&amp;L</span>
            </div>
            {holdings === null && <p className="px-4 py-8 text-center text-[#71757a]">Loading…</p>}
            {holdings?.length === 0 && <p className="px-4 py-8 text-center text-[#71757a]">No coins held yet. Buy some {market.base} to start.</p>}
            {holdings?.map((c) => {
              const amount = Number(c.walletBalance) || 0;
              const cost = Number(c.avgPrice) || 0;
              const price = (c.coin === market.base && lastTraded) || (amount ? (Number(c.usdValue) || 0) / amount : 0);
              const value = amount * price;
              const pnl = cost ? (price - cost) * amount : 0;
              return (
                <div key={c.coin} className={`grid gap-x-3 grid-cols-7 px-4 h-8 items-center text-[#eaecef] ${c.coin === market.base ? "bg-white/[0.03]" : ""}`}>
                  <span className="font-medium">{c.coin}</span>
                  <span className="text-right">{c.walletBalance}</span>
                  <span className="text-right text-[#adb1b8]">{Number(c.locked) ? c.locked : "--"}</span>
                  <span className="text-right">{cost ? withCommas(String(Number(cost.toPrecision(8)))) : "--"}</span>
                  <span className="text-right">{price ? withCommas(String(Number(price.toPrecision(8)))) : "--"}</span>
                  <span className="text-right">{fmtNum(value, 2)}</span>
                  <span className={`text-right ${tone(pnl)}`}>
                    {signed(pnl, 2)} ({cost ? signed(((price - cost) / cost) * 100, 2) : "0.00"}%)
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      ) : tab === "positions" ? (
        <div className="max-h-72 overflow-x-auto overflow-y-auto">
          <div className={demo ? "min-w-[1040px]" : "min-w-[760px]"}>
            <div className={`${head} ${positionCols}`}>
              <span>Side</span>
              <span className="text-right">Size</span>
              <span className="text-right">Entry</span>
              <span className="text-right">Mark</span>
              <span className="text-right">Liq. price</span>
              <span className="text-right">Margin</span>
              <span className="text-right">Unrealised P&amp;L (ROI)</span>
              {demo && <span className="text-right">TP/SL</span>}
              <span className="text-right">Close</span>
            </div>
            {positions === null && <p className="px-4 py-8 text-center text-[#71757a]">Loading…</p>}
            {positions?.length === 0 && <p className="px-4 py-8 text-center text-[#71757a]">No open position in {market.symbol}</p>}
            {positions?.map((p) => {
              const size = Number(p.size) || 0;
              const entry = Number(p.avgPrice) || 0;
              const mark = (p.symbol === market.symbol && live) || Number(p.markPrice) || entry;
              const pnl = live && p.symbol === market.symbol ? (p.side === "Buy" ? mark - entry : entry - mark) * size : Number(p.unrealisedPnl) || 0;
              const im = Number(p.positionIM) || (entry * size) / (Number(p.leverage) || 1);
              const closingMarket = busy === `close-market:${p.symbol}`;
              const closingLimit = busy === `close-limit:${p.symbol}`;
              const sending = closingMarket || closingLimit;
              const editing = edit && edit.symbol === p.symbol ? edit : null;
              const typo =
                editing?.kind === "tpsl"
                  ? tpslTypo(editing)
                  : editing?.kind === "limit" && String(editing.price ?? "").trim() !== "" && !isNumberText(editing.price)
                    ? "Price must be a number"
                    : null; // shown at once, and Save / Place wait for it
              return (
                <div key={p.symbol + p.side}>
                  <div className={`grid gap-x-3 ${positionCols} px-4 h-9 items-center text-[#eaecef]`}>
                    <span className={p.side === "Buy" ? "text-[#20b26c]" : "text-[#ef454a]"}>
                      {p.side === "Buy" ? "Long" : "Short"} {p.leverage}x
                    </span>
                    <span className="text-right">{p.size}</span>
                    <span className="text-right">{px(p.avgPrice)}</span>
                    <span className="text-right">{px(mark)}</span>
                    <span className="text-right text-[#f0b90b]">{px(p.liqPrice)}</span>
                    <span className="text-right">{fmtNum(im, 2)}</span>
                    <span className={`text-right whitespace-nowrap ${tone(pnl)}`}>
                      {signed(pnl, 2)} USDT ({im ? signed((pnl / im) * 100, 2) : "0.00"}%)
                    </span>
                    {demo && (
                      <span className="flex items-center justify-end gap-1.5">
                        <span className="whitespace-nowrap">{pair(p.takeProfit, p.stopLoss)}</span>
                        <button
                          type="button"
                          title="Edit TP/SL"
                          aria-label="Edit TP/SL"
                          onClick={() =>
                            setEdit({
                              kind: "tpsl",
                              symbol: p.symbol,
                              tp: Number(p.takeProfit) ? p.takeProfit : "",
                              sl: Number(p.stopLoss) ? p.stopLoss : "",
                              error: null,
                            })
                          }
                          className="text-[#adb1b8] hover:text-[#dc2626]"
                        >
                          Edit
                        </button>
                      </span>
                    )}
                    <span className="flex justify-end gap-1">
                      <button type="button" disabled={sending} onClick={() => close(p)} className={smallButton}>
                        {closingMarket ? "Closing…" : "Market"}
                      </button>
                      {demo && (
                        <button
                          type="button"
                          disabled={sending}
                          onClick={() =>
                            setEdit({ kind: "limit", symbol: p.symbol, price: lastPrice(stream || {}).price || p.markPrice || "", error: null })
                          }
                          className={smallButton}
                        >
                          Limit
                        </button>
                      )}
                    </span>
                  </div>

                  {editing?.kind === "tpsl" && (
                    <div className="flex flex-wrap items-center gap-2 px-4 py-2 bg-white/[0.03] text-[#71757a]">
                      <span>Take profit</span>
                      {/* text fields: a number field reports text it can't read ("52,000") as empty, which would clear */}
                      <input
                        type="text"
                        inputMode="decimal"
                        autoComplete="off"
                        value={editing.tp}
                        onChange={(e) => setEdit({ ...editing, tp: e.target.value, error: null })}
                        className={smallInput}
                        placeholder="--"
                      />
                      <span>Stop loss</span>
                      <input
                        type="text"
                        inputMode="decimal"
                        autoComplete="off"
                        value={editing.sl}
                        onChange={(e) => setEdit({ ...editing, sl: e.target.value, error: null })}
                        className={smallInput}
                        placeholder="--"
                      />
                      <button
                        type="button"
                        disabled={busy === "tpsl" || Boolean(typo)}
                        onClick={() => saveTpsl(p.symbol, String(editing.tp ?? "").trim(), String(editing.sl ?? "").trim())}
                        className={smallButton}
                      >
                        {busy === "tpsl" ? "Saving…" : "Save"}
                      </button>
                      <button type="button" disabled={busy === "tpsl"} onClick={() => saveTpsl(p.symbol, "", "")} className={smallButton}>
                        Clear
                      </button>
                      <button type="button" onClick={() => setEdit(null)} className="text-[#adb1b8] hover:text-[#dc2626]">
                        Cancel
                      </button>
                      <span className="text-[#5e6673]">Closes the whole position when the last price reaches it</span>
                      {(typo || editing.error) && <span className="w-full text-[#ef454a]">{typo || editing.error}</span>}
                    </div>
                  )}

                  {editing?.kind === "limit" && (
                    <div className="flex flex-wrap items-center gap-2 px-4 py-2 bg-white/[0.03] text-[#71757a]">
                      <span>
                        Limit close {p.size} {base} at
                      </span>
                      <input
                        type="text"
                        inputMode="decimal"
                        autoComplete="off"
                        value={editing.price}
                        onChange={(e) => setEdit({ ...editing, price: e.target.value, error: null })}
                        className={smallInput}
                      />
                      <span>USDT</span>
                      <button type="button" disabled={sending || Boolean(typo)} onClick={() => sendLimitClose(p)} className={smallButton}>
                        {closingLimit ? "Placing…" : "Place"}
                      </button>
                      <button type="button" onClick={() => setEdit(null)} className="text-[#adb1b8] hover:text-[#dc2626]">
                        Cancel
                      </button>
                      <span className="text-[#5e6673]">Reduce-only</span>
                      {(typo || editing.error) && <span className="w-full text-[#ef454a]">{typo || editing.error}</span>}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      ) : tab === "open" ? (
        <div className="max-h-72 overflow-x-auto overflow-y-auto">
          <div className="min-w-[820px]">
            <div className={`${head} grid-cols-7`}>
              <span>Time</span>
              <span>Side</span>
              <span className="text-right">Price</span>
              <span className="text-right">Filled / Qty</span>
              <span className="text-right">Value (USDT)</span>
              <span className="text-right">TP/SL</span>
              <span className="text-right">
                {openOrders?.length > 0 && (
                  <button type="button" disabled={busy === "cancel-all"} onClick={cancelAll} className="text-[#adb1b8] hover:text-[#dc2626] disabled:opacity-40">
                    {busy === "cancel-all" ? "Cancelling…" : "Cancel all"}
                  </button>
                )}
              </span>
            </div>
            {openOrders === null && <p className="px-4 py-8 text-center text-[#71757a]">Loading…</p>}
            {openOrders?.length === 0 && <p className="px-4 py-8 text-center text-[#71757a]">No open orders in {market.symbol}</p>}
            {openOrders?.map((o) => {
              const tag = "ml-1.5 px-1 rounded bg-[#1e2027] text-[10px] text-[#adb1b8]";
              return (
                <div key={o.orderId} className="grid gap-x-3 grid-cols-7 px-4 h-8 items-center text-[#eaecef] hover:bg-white/5">
                  <span className="text-[#adb1b8] whitespace-nowrap">{time(o.createdTime)}</span>
                  <span className="whitespace-nowrap">
                    <span className={o.side === "Buy" ? "text-[#20b26c]" : "text-[#ef454a]"}>{o.side}</span>
                    {o.reduceOnly && <span className={tag}>Reduce-only</span>}
                    {o.timeInForce === "PostOnly" && <span className={tag}>Post-only</span>}
                  </span>
                  <span className="text-right">{px(o.price)}</span>
                  <span className="text-right">
                    {o.cumExecQty} / {o.qty}
                  </span>
                  <span className="text-right">{fmtNum((Number(o.qty) || 0) * (Number(o.price) || 0), 2)}</span>
                  <span className="text-right">{pair(o.takeProfit, o.stopLoss)}</span>
                  <span className="text-right">
                    <button type="button" disabled={busy === `cancel:${o.orderId}`} onClick={() => cancel(o)} className={smallButton}>
                      {busy === `cancel:${o.orderId}` ? "Cancelling…" : "Cancel"}
                    </button>
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      ) : (
        <div className="max-h-72 overflow-x-auto overflow-y-auto">
          <div className={demo ? "min-w-[1060px]" : ""}>
            <div className={`${head} ${orderCols}`}>
              <span>Time</span>
              <span>Side</span>
              {demo && <span>Type</span>}
              {demo && <span className="text-right">Price</span>}
              <span className="text-right">Filled / Qty</span>
              <span className="text-right">Avg. price</span>
              <span className="text-right">Value (USDT)</span>
              {demo && <span className="text-right">Fee</span>}
              {demo && <span className="text-right">Realised P&amp;L</span>}
              <span className="text-right">Status</span>
            </div>
            {orders === null && <p className="px-4 py-8 text-center text-[#71757a]">Loading…</p>}
            {orders?.length === 0 && <p className="px-4 py-8 text-center text-[#71757a]">No orders in {market.symbol} yet</p>}
            {orders?.map((o) => {
              const realised = Number(o.realisedPnl) || 0;
              const why = o.rejectReason && o.rejectReason !== "EC_NoError" ? o.rejectReason : "";
              const type =
                o.stopOrderType === "TakeProfit" ? "TP" : o.stopOrderType === "StopLoss" ? "SL" : o.orderType || "Market";
              return (
                <div key={o.orderId} className={`grid gap-x-3 ${orderCols} px-4 h-8 items-center text-[#eaecef] hover:bg-white/5`}>
                  <span className="text-[#adb1b8] whitespace-nowrap">{time(demo ? o.updatedTime || o.createdTime : o.createdTime)}</span>
                  <span className={o.side === "Buy" ? "text-[#20b26c]" : "text-[#ef454a]"}>
                    {o.side}
                    {!demo && o.orderType === "Liquidation" ? " · Liquidation" : ""}
                  </span>
                  {demo && <span className={type === "Liquidation" ? "text-[#f0b90b]" : "text-[#adb1b8]"}>{type}</span>}
                  {demo && <span className="text-right">{o.orderType === "Limit" ? px(o.price) : "Market"}</span>}
                  <span className="text-right">
                    {o.cumExecQty} / {o.qty}
                  </span>
                  <span className="text-right">{px(o.avgPrice)}</span>
                  <span className="text-right">{Number(o.cumExecValue) ? fmtNum(o.cumExecValue, 2) : "--"}</span>
                  {demo && <span className="text-right text-[#adb1b8]">{Number(o.cumExecFee) ? fmtNum(o.cumExecFee, 4) : "--"}</span>}
                  {demo && <span className={`text-right ${realised ? tone(realised) : "text-[#adb1b8]"}`}>{realised ? signed(realised, 2) : "--"}</span>}
                  <span
                    className={`text-right truncate ${o.orderStatus === "Rejected" || (demo && o.orderStatus === "Cancelled" && why) ? "text-[#ef454a]" : "text-[#adb1b8]"}`}
                    title={why || undefined}
                  >
                    {STATUS[o.orderStatus] || o.orderStatus}
                    {why && demo ? `: ${why}` : ""}
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
};

export default ExchangeOrders;
