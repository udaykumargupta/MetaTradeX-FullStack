import { useEffect, useState } from "react";
import { errorText, testnetApi } from "@/lib/testnet";
import { fmtNum, withCommas } from "@/lib/marketData";

// Below the chart in testnet mode: the user's testnet position in this market (perpetuals) and their recent
// orders in it, read from the exchange testnet. Refreshes after each order (placed) and on demand.

const STATUS = { Filled: "Filled", PartiallyFilled: "Partly filled", Rejected: "Rejected", Cancelled: "Cancelled", New: "Open" };
const time = (ms) => (ms ? new Date(Number(ms)).toLocaleString("en-GB", { hour12: false }).replace(",", "") : "");

const TestnetOrders = ({ market, placed = 0 }) => {
  const perp = market?.category === "linear";
  const [tab, setTab] = useState(perp ? "positions" : "orders");
  const [positions, setPositions] = useState(null);
  const [orders, setOrders] = useState(null);
  const [error, setError] = useState(null);

  const load = () => {
    if (!market) return;
    setError(null);
    testnetApi
      .orders(market.category, market.symbol)
      .then(setOrders)
      .catch((e) => setError(errorText(e)));
    if (perp)
      testnetApi
        .positions(market.symbol)
        .then(setPositions)
        .catch((e) => setError(errorText(e)));
  };

  useEffect(() => {
    setTab(perp ? "positions" : "orders");
    setOrders(null);
    setPositions(null);
  }, [market?.symbol, market?.category]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(load, [market?.symbol, market?.category, placed]); // eslint-disable-line react-hooks/exhaustive-deps

  const tabs = [...(perp ? [["positions", `Positions${positions?.length ? ` (${positions.length})` : ""}`]] : []), ["orders", "Order History"]];
  const head = "grid px-4 h-8 items-center text-[#71757a] sticky top-0 bg-[#101014]";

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
        <span className="px-1.5 py-0.5 rounded bg-[#dc2626]/15 text-[11px] text-[#dc2626]">Bybit testnet</span>
        <button type="button" onClick={load} className="ml-auto text-[12px] text-[#adb1b8] hover:text-[#dc2626]">
          Refresh
        </button>
      </div>

      {error ? (
        <p className="px-4 py-8 text-center text-[#ef454a]">{error}</p>
      ) : tab === "positions" ? (
        <div className="max-h-72 overflow-y-auto">
          <div className={`${head} grid-cols-7`}>
            <span>Side</span>
            <span className="text-right">Size</span>
            <span className="text-right">Entry</span>
            <span className="text-right">Mark</span>
            <span className="text-right">Liq. price</span>
            <span className="text-right">Leverage</span>
            <span className="text-right">Unrealised P&amp;L</span>
          </div>
          {positions === null && <p className="px-4 py-8 text-center text-[#71757a]">Loading…</p>}
          {positions?.length === 0 && <p className="px-4 py-8 text-center text-[#71757a]">No open position in {market.symbol}</p>}
          {positions?.map((p) => {
            const pnl = Number(p.unrealisedPnl) || 0;
            return (
              <div key={p.symbol + p.side} className="grid grid-cols-7 px-4 h-8 items-center text-[#eaecef]">
                <span className={p.side === "Buy" ? "text-[#20b26c]" : "text-[#ef454a]"}>{p.side === "Buy" ? "Long" : "Short"}</span>
                <span className="text-right">{p.size}</span>
                <span className="text-right">{withCommas(p.avgPrice)}</span>
                <span className="text-right">{withCommas(p.markPrice)}</span>
                <span className="text-right">{p.liqPrice ? withCommas(p.liqPrice) : "--"}</span>
                <span className="text-right">{p.leverage}x</span>
                <span className={`text-right ${pnl >= 0 ? "text-[#20b26c]" : "text-[#ef454a]"}`}>
                  {pnl >= 0 ? "+" : ""}
                  {fmtNum(pnl, 4)} USDT
                </span>
              </div>
            );
          })}
        </div>
      ) : (
        <div className="max-h-72 overflow-y-auto">
          <div className={`${head} grid-cols-6`}>
            <span>Time</span>
            <span>Side</span>
            <span className="text-right">Filled / Qty</span>
            <span className="text-right">Avg. price</span>
            <span className="text-right">Value (USDT)</span>
            <span className="text-right">Status</span>
          </div>
          {orders === null && <p className="px-4 py-8 text-center text-[#71757a]">Loading…</p>}
          {orders?.length === 0 && <p className="px-4 py-8 text-center text-[#71757a]">No testnet orders in {market.symbol} yet</p>}
          {orders?.map((o) => (
            <div key={o.orderId} className="grid grid-cols-6 px-4 h-8 items-center text-[#eaecef] hover:bg-white/5">
              <span className="text-[#adb1b8]">{time(o.createdTime)}</span>
              <span className={o.side === "Buy" ? "text-[#20b26c]" : "text-[#ef454a]"}>{o.side}</span>
              <span className="text-right">
                {o.cumExecQty} / {o.qty}
              </span>
              <span className="text-right">{Number(o.avgPrice) ? withCommas(o.avgPrice) : "--"}</span>
              <span className="text-right">{Number(o.cumExecValue) ? fmtNum(o.cumExecValue, 2) : "--"}</span>
              <span className="text-right text-[#adb1b8]" title={o.rejectReason !== "EC_NoError" ? o.rejectReason : undefined}>
                {STATUS[o.orderStatus] || o.orderStatus}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};

export default TestnetOrders;
