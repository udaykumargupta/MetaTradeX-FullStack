import { useEffect, useState } from "react";
import { errorText } from "@/lib/testnet";
import { fmtNum, withCommas } from "@/lib/marketData";

// Below the chart on an exchange-style account (demo trading or the testnet, see ExchangeOrderPanel): the open
// position in this market (perpetuals) with a market Close, the coins held (demo spot), and the recent orders in
// the market. The position's mark price and P&L follow the live stream; the lists reload after each order
// (placed) and on Refresh.

const STATUS = { Filled: "Filled", PartiallyFilled: "Partly filled", Rejected: "Rejected", Cancelled: "Cancelled", New: "Open" };
const pad = (n) => String(n).padStart(2, "0");
const time = (ms) => {
  if (!ms) return "";
  const d = new Date(Number(ms));
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
};
const signed = (n, d) => `${n >= 0 ? "+" : ""}${fmtNum(n, d)}`;
const tone = (n) => (n >= 0 ? "text-[#20b26c]" : "text-[#ef454a]");

const ExchangeOrders = ({ api, market, stream, placed = 0, onPlaced }) => {
  const perp = market?.category === "linear";
  const demo = Boolean(api.demo);
  const firstTab = perp ? "positions" : demo ? "holdings" : "orders";
  const [tab, setTab] = useState(firstTab);
  const [positions, setPositions] = useState(null);
  const [holdings, setHoldings] = useState(null); // demo spot: [{ coin, walletBalance, usdValue, avgPrice }]
  const [orders, setOrders] = useState(null);
  const [error, setError] = useState(null);
  const [closing, setClosing] = useState(null); // the symbol being closed
  const [note, setNote] = useState(null); // { ok, text } after a Close

  const load = () => {
    if (!market) return;
    setError(null);
    api
      .orders(market.category, market.symbol)
      .then(setOrders)
      .catch((e) => setError(errorText(e)));
    if (perp)
      api
        .positions(market.symbol)
        .then(setPositions)
        .catch((e) => setError(errorText(e)));
    if (demo && !perp)
      api
        .balance()
        .then((b) => setHoldings((b.coins || []).filter((c) => c.coin !== "USDT")))
        .catch((e) => setError(errorText(e)));
  };

  useEffect(() => {
    setTab(firstTab);
    setOrders(null);
    setPositions(null);
    setHoldings(null);
    setNote(null);
  }, [market?.symbol, market?.category, api]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(load, [market?.symbol, market?.category, api, placed]); // eslint-disable-line react-hooks/exhaustive-deps

  const pd = market?.pd ?? 2; // prices at the market's tick (an averaged entry has more decimals)
  const px = (v) => (Number(v) ? fmtNum(v, pd) : "--");
  // The live mark price of this market, for the open position's P&L between reloads.
  const live = Number(stream?.ticker?.markPrice) || Number(stream?.trades?.[0]?.p) || 0;
  const lastTraded = Number(stream?.trades?.[0]?.p) || Number(stream?.ticker?.lastPrice) || 0;

  const close = async (p) => {
    setClosing(p.symbol);
    setNote(null);
    try {
      const r = await api.placeOrder({ category: "linear", symbol: p.symbol, side: p.side === "Buy" ? "Sell" : "Buy", qty: String(p.size) });
      if (r.orderStatus && r.orderStatus !== "Filled") setNote({ ok: false, text: `${r.orderStatus}: ${r.rejectReason || "not closed"}` });
      else setNote({ ok: true, text: r.orderStatus ? `Closed at ${withCommas(r.avgPrice)} · realised ${signed(Number(r.realisedPnl) || 0, 2)} USDT` : "Close order sent" });
      onPlaced?.();
    } catch (e) {
      setNote({ ok: false, text: errorText(e) });
    } finally {
      setClosing(null);
    }
  };

  const tabs = [
    ...(perp ? [["positions", `Positions${positions?.length ? ` (${positions.length})` : ""}`]] : []),
    ...(demo && !perp ? [["holdings", `Holdings${holdings?.length ? ` (${holdings.length})` : ""}`]] : []),
    ["orders", "Order History"],
  ];
  const head = "grid px-4 h-8 items-center text-[#71757a] sticky top-0 bg-[#101014]";
  const orderCols = demo ? "grid-cols-8" : "grid-cols-6";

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
              className={`h-full text-[13px] font-medium border-b-2 ${
                tab === id ? "text-[#eaecef] border-[#dc2626]" : "text-[#71757a] border-transparent hover:text-[#eaecef]"
              }`}
            >
              {label}
            </button>
          ))}
        </div>
        <span className="px-1.5 py-0.5 rounded bg-[#dc2626]/15 text-[11px] text-[#dc2626]">{api.label}</span>
        {note && <span className={note.ok ? "text-[#20b26c]" : "text-[#ef454a]"}>{note.text}</span>}
        <button type="button" onClick={load} className="ml-auto text-[12px] text-[#adb1b8] hover:text-[#dc2626]">
          Refresh
        </button>
      </div>

      {error ? (
        <p className="px-4 py-8 text-center text-[#ef454a]">{error}</p>
      ) : tab === "holdings" ? (
        <div className="max-h-72 overflow-x-auto overflow-y-auto">
          <div className="min-w-[640px]">
            <div className={`${head} grid-cols-6`}>
              <span>Coin</span>
              <span className="text-right">Amount</span>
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
                <div key={c.coin} className={`grid grid-cols-6 px-4 h-8 items-center text-[#eaecef] ${c.coin === market.base ? "bg-white/[0.03]" : ""}`}>
                  <span className="font-medium">{c.coin}</span>
                  <span className="text-right">{c.walletBalance}</span>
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
          <div className="min-w-[760px]">
            <div className={`${head} grid-cols-8`}>
              <span>Side</span>
              <span className="text-right">Size</span>
              <span className="text-right">Entry</span>
              <span className="text-right">Mark</span>
              <span className="text-right">Liq. price</span>
              <span className="text-right">Margin</span>
              <span className="text-right">Unrealised P&amp;L (ROI)</span>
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
              return (
                <div key={p.symbol + p.side} className="grid grid-cols-8 px-4 h-9 items-center text-[#eaecef]">
                  <span className={p.side === "Buy" ? "text-[#20b26c]" : "text-[#ef454a]"}>
                    {p.side === "Buy" ? "Long" : "Short"} {p.leverage}x
                  </span>
                  <span className="text-right">{p.size}</span>
                  <span className="text-right">{px(p.avgPrice)}</span>
                  <span className="text-right">{px(mark)}</span>
                  <span className="text-right text-[#f0b90b]">{px(p.liqPrice)}</span>
                  <span className="text-right">{fmtNum(im, 2)}</span>
                  <span className={`text-right ${tone(pnl)}`}>
                    {signed(pnl, 2)} USDT ({im ? signed((pnl / im) * 100, 2) : "0.00"}%)
                  </span>
                  <span className="text-right">
                    <button
                      type="button"
                      disabled={closing === p.symbol}
                      onClick={() => close(p)}
                      className="h-6 px-2.5 rounded border border-[#2a2d35] text-[#eaecef] hover:border-[#dc2626] hover:text-[#dc2626] disabled:opacity-40"
                    >
                      {closing === p.symbol ? "Closing…" : "Market"}
                    </button>
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      ) : (
        <div className="max-h-72 overflow-x-auto overflow-y-auto">
          <div className={demo ? "min-w-[760px]" : ""}>
            <div className={`${head} ${orderCols}`}>
              <span>Time</span>
              <span>Side</span>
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
              return (
                <div key={o.orderId} className={`grid ${orderCols} px-4 h-8 items-center text-[#eaecef] hover:bg-white/5`}>
                  <span className="text-[#adb1b8] whitespace-nowrap">{time(o.createdTime)}</span>
                  <span className={o.side === "Buy" ? "text-[#20b26c]" : "text-[#ef454a]"}>
                    {o.side}
                    {o.orderType === "Liquidation" ? " · Liquidation" : ""}
                  </span>
                  <span className="text-right">
                    {o.cumExecQty} / {o.qty}
                  </span>
                  <span className="text-right">{px(o.avgPrice)}</span>
                  <span className="text-right">{Number(o.cumExecValue) ? fmtNum(o.cumExecValue, 2) : "--"}</span>
                  {demo && <span className="text-right text-[#adb1b8]">{Number(o.cumExecFee) ? fmtNum(o.cumExecFee, 4) : "--"}</span>}
                  {demo && <span className={`text-right ${realised ? tone(realised) : "text-[#adb1b8]"}`}>{realised ? signed(realised, 2) : "--"}</span>}
                  <span className={`text-right truncate ${o.orderStatus === "Rejected" ? "text-[#ef454a]" : "text-[#adb1b8]"}`} title={why || undefined}>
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
