import { useEffect, useMemo, useState } from "react";
import { useDispatch, useSelector } from "react-redux";
import { useNavigate } from "react-router-dom";
import { MagnifyingGlassIcon } from "@radix-ui/react-icons";
import { getAllOrdersForUser } from "@/State/Order/Action";
import { fmtNum, fmtUsd } from "@/lib/marketData";

// Order history, exchange style: totals, then every order (newest first) with side, fill price, value and,
// for a sell, the realised P&L against the holding's average buy price. Filter by side or coin.

const SIDES = [
  ["all", "All"],
  ["BUY", "Buy"],
  ["SELL", "Sell"],
];

const qtyText = (q) => fmtNum(q, 8).replace(/\.?0+$/, "");

function Stat({ label, children, className = "" }) {
  return (
    <div className="bg-[#101014] rounded-md px-4 py-3">
      <p className="text-[12px] text-[#71757a]">{label}</p>
      <p className={`text-[18px] font-semibold tabular-nums text-[#eaecef] ${className}`}>{children}</p>
    </div>
  );
}

const Activity = () => {
  const dispatch = useDispatch();
  const navigate = useNavigate();
  const { order } = useSelector((s) => s);
  const [side, setSide] = useState("all");
  const [query, setQuery] = useState("");

  useEffect(() => {
    dispatch(getAllOrdersForUser({ jwt: localStorage.getItem("jwt") }));
  }, [dispatch]);

  const all = useMemo(
    () =>
      (order.orders || [])
        .filter((o) => o.orderItem?.coin)
        .map((o) => {
          const it = o.orderItem;
          const sell = o.orderType === "SELL";
          return {
            ...o,
            sell,
            fill: sell ? it.sellPrice : it.buyPrice,
            pnl: sell && it.buyPrice ? (it.sellPrice - it.buyPrice) * it.quantity : null,
          };
        })
        .sort((a, b) => String(b.timestamp).localeCompare(String(a.timestamp))),
    [order.orders]
  );
  const q = query.trim().toLowerCase();
  const rows = all.filter(
    (o) =>
      (side === "all" || o.orderType === side) &&
      (!q || o.orderItem.coin.symbol?.toLowerCase().includes(q) || o.orderItem.coin.name?.toLowerCase().includes(q))
  );

  const bought = all.filter((o) => !o.sell).reduce((s, o) => s + Number(o.price || 0), 0);
  const sold = all.filter((o) => o.sell).reduce((s, o) => s + Number(o.price || 0), 0);
  const realised = all.reduce((s, o) => s + (o.pnl || 0), 0);
  const head = "px-4 h-9 font-normal whitespace-nowrap";

  return (
    <div className="min-h-[calc(100vh-4rem)] bg-[#0b0b0f] p-1 flex flex-col gap-1">
      <div className="grid gap-1 grid-cols-2 lg:grid-cols-4">
        <Stat label="Orders">{all.length}</Stat>
        <Stat label="Bought (USD)">${fmtNum(bought, 2)}</Stat>
        <Stat label="Sold (USD)">${fmtNum(sold, 2)}</Stat>
        <Stat label="Realized P&L" className={realised > 0 ? "text-[#20b26c]" : realised < 0 ? "text-[#ef454a]" : ""}>
          {realised >= 0 ? "+" : "-"}${fmtNum(Math.abs(realised), 2)}
        </Stat>
      </div>

      <section className="bg-[#101014] rounded-md">
        <div className="flex flex-wrap items-center justify-between gap-3 px-4 border-b border-[#1f2128]">
          <div className="flex items-center gap-6">
            <h1 className="text-[15px] font-semibold text-[#eaecef]">Order History</h1>
            <div className="flex gap-4" role="tablist">
              {SIDES.map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  role="tab"
                  aria-selected={side === id}
                  onClick={() => setSide(id)}
                  className={`h-12 text-[13px] font-medium border-b-2 ${
                    side === id ? "text-[#eaecef] border-[#dc2626]" : "text-[#71757a] border-transparent hover:text-[#eaecef]"
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
          <label className="flex items-center gap-2 h-8 w-48 px-3 rounded-full bg-[#1e2027] border border-transparent focus-within:border-[#dc2626]">
            <MagnifyingGlassIcon className="h-4 w-4 text-[#71757a] shrink-0" />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Coin"
              aria-label="Filter by coin"
              className="flex-1 min-w-0 bg-transparent text-[13px] text-[#eaecef] placeholder-[#71757a] outline-none"
            />
          </label>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-[13px] tabular-nums">
            <thead>
              <tr className="text-[12px] text-[#71757a]">
                <th className={`${head} text-left`}>Time</th>
                <th className={`${head} text-left`}>Trading Pair</th>
                <th className={`${head} text-left`}>Side</th>
                <th className={`${head} text-left hidden md:table-cell`}>Type</th>
                <th className={`${head} text-right`}>Quantity</th>
                <th className={`${head} text-right`}>Fill Price</th>
                <th className={`${head} text-right`}>Value (USD)</th>
                <th className={`${head} text-right`}>Realized P&L</th>
                <th className={`${head} text-right hidden md:table-cell`}>Status</th>
              </tr>
            </thead>
            <tbody>
              {rows.length === 0 && (
                <tr>
                  <td colSpan={9} className="py-20 text-center text-[#71757a]">
                    {order.loading ? "Loading orders…" : all.length ? "No orders match" : "No orders yet"}
                  </td>
                </tr>
              )}
              {rows.map((o) => {
                const c = o.orderItem.coin;
                const [day, time] = String(o.timestamp).split("T");
                return (
                  <tr
                    key={o.id}
                    onClick={() => navigate(`/market/${c.id}`)}
                    className="h-14 border-t border-[#17181e] cursor-pointer hover:bg-white/[0.03]"
                  >
                    <td className="px-4 whitespace-nowrap">
                      <span className="block text-[#eaecef]">{day}</span>
                      <span className="block text-[11px] text-[#71757a]">{time?.split(".")[0]}</span>
                    </td>
                    <td className="px-4">
                      <span className="flex items-center gap-2">
                        <img src={c.image} alt="" className="h-5 w-5 rounded-full" />
                        <span className="font-semibold text-[#eaecef]">
                          {c.symbol?.toUpperCase()}
                          <span className="text-[#71757a] font-normal">/USD</span>
                        </span>
                      </span>
                    </td>
                    <td className={`px-4 font-medium ${o.sell ? "text-[#ef454a]" : "text-[#20b26c]"}`}>{o.sell ? "Sell" : "Buy"}</td>
                    <td className="px-4 text-[#adb1b8] hidden md:table-cell">Market</td>
                    <td className="px-4 text-right text-[#eaecef]">{qtyText(o.orderItem.quantity)}</td>
                    <td className="px-4 text-right text-[#eaecef]">{fmtUsd(o.fill)}</td>
                    <td className="px-4 text-right text-[#eaecef]">{fmtNum(o.price, 2)}</td>
                    <td
                      className={`px-4 text-right ${
                        o.pnl === null ? "text-[#71757a]" : o.pnl >= 0 ? "text-[#20b26c]" : "text-[#ef454a]"
                      }`}
                    >
                      {o.pnl === null ? "--" : `${o.pnl >= 0 ? "+" : "-"}$${fmtNum(Math.abs(o.pnl), 2)}`}
                    </td>
                    <td className="px-4 text-right text-[#adb1b8] hidden md:table-cell">
                      {o.status === "SUCCESS" ? "Filled" : o.status === "PENDING" ? "Pending" : o.status}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
};

export default Activity;
