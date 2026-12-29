import { useEffect, useState } from "react";
import { useDispatch, useSelector } from "react-redux";
import { getAllOrdersForUser } from "@/State/Order/Action";
import { fmtNum } from "@/lib/marketData";
import useLoginGate from "@/hooks/useLoginGate";
import ExchangeOrders from "./ExchangeOrders";

// Below the chart: the user's holding of the coin and their orders in it (signed out: a prompt to log in). With
// an exchange-style account (api: demo trading) and the coin's market, that account's position and orders
// instead, see ExchangeOrders.

const TABS = [
  ["orders", "Order History"],
  ["holding", "Holding"],
];

const CoinOrders = ({ coin, vd = 6, api, market, stream, placed, onPlaced, actions }) => {
  const dispatch = useDispatch();
  const { order, asset } = useSelector((s) => s);
  const [tab, setTab] = useState("orders");
  const { signedIn, toLogin } = useLoginGate();
  const coinId = coin?.id;

  useEffect(() => {
    if (signedIn) dispatch(getAllOrdersForUser({ jwt: localStorage.getItem("jwt") }));
  }, [dispatch, signedIn]);

  const orders = (order.orders || [])
    .filter((o) => coinId && o.orderItem?.coin?.id === coinId)
    .sort((a, b) => String(b.timestamp).localeCompare(String(a.timestamp)));
  const held = coinId && asset.assetDetails?.coin?.id === coinId ? asset.assetDetails : null;
  if (signedIn && api && market) {
    return <ExchangeOrders api={api} market={market} stream={stream} placed={placed} onPlaced={onPlaced} actions={actions} />;
  }
  if (signedIn && api && market === undefined) {
    return <div className="bg-[#101014] rounded-md h-24 grid place-items-center text-[12px] text-[#71757a]">Loading…</div>;
  }
  const symbol = coin?.symbol?.toUpperCase() || "";

  return (
    <div className="bg-[#101014] rounded-md text-[12px] tabular-nums">
      <div className="flex gap-6 px-4 h-10 items-center border-b border-[#1f2128]" role="tablist">
        {TABS.map(([id, label]) => (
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
            {signedIn && id === "orders" && orders.length > 0 ? ` (${orders.length})` : ""}
          </button>
        ))}
      </div>

      {!signedIn ? (
        <p className="px-4 py-10 text-center text-[13px] text-[#71757a]">
          <button type="button" onClick={() => toLogin("/signin")} className="text-[#dc2626] hover:underline">
            Log in
          </button>{" "}
          or{" "}
          <button type="button" onClick={() => toLogin("/signup")} className="text-[#dc2626] hover:underline">
            sign up
          </button>{" "}
          to see your {tab === "orders" ? "orders" : "holding"}
        </p>
      ) : tab === "orders" ? (
        <div className="max-h-72 overflow-y-auto">
          <div className="grid grid-cols-6 px-4 h-8 items-center text-[#71757a] sticky top-0 bg-[#101014]">
            <span>Time</span>
            <span>Side</span>
            <span className="text-right">Quantity({symbol})</span>
            <span className="text-right">Fill Price</span>
            <span className="text-right">Value(USD)</span>
            <span className="text-right">Status</span>
          </div>
          {orders.length === 0 && <p className="px-4 py-8 text-center text-[#71757a]">No orders in {symbol} yet</p>}
          {orders.map((o) => {
            const buy = o.orderType === "BUY";
            const fillPrice = buy ? o.orderItem.buyPrice : o.orderItem.sellPrice;
            return (
              <div key={o.id} className="grid grid-cols-6 px-4 h-8 items-center text-[#eaecef] hover:bg-white/5">
                <span className="text-[#adb1b8]">{String(o.timestamp).replace("T", " ").split(".")[0]}</span>
                <span className={buy ? "text-[#20b26c]" : "text-[#ef454a]"}>{buy ? "Buy" : "Sell"}</span>
                <span className="text-right">{fmtNum(o.orderItem.quantity, vd)}</span>
                <span className="text-right">{fmtNum(fillPrice, 2)}</span>
                <span className="text-right">{fmtNum(o.price, 2)}</span>
                <span className="text-right text-[#adb1b8]">{o.status === "SUCCESS" ? "Filled" : o.status}</span>
              </div>
            );
          })}
        </div>
      ) : (
        <div className="px-4 py-4">
          {held && held.quantity > 0 ? (
            <div className="grid grid-cols-3 gap-4">
              <div>
                <p className="text-[#71757a]">Quantity</p>
                <p className="text-[#eaecef] text-[14px]">
                  {fmtNum(held.quantity, vd)} {symbol}
                </p>
              </div>
              <div>
                <p className="text-[#71757a]">Avg. Buy Price</p>
                <p className="text-[#eaecef] text-[14px]">${fmtNum(held.buyPrice, 2)}</p>
              </div>
              <div>
                <p className="text-[#71757a]">Cost</p>
                <p className="text-[#eaecef] text-[14px]">${fmtNum(held.quantity * held.buyPrice, 2)}</p>
              </div>
            </div>
          ) : (
            <p className="py-4 text-center text-[#71757a]">You hold no {symbol}</p>
          )}
        </div>
      )}
    </div>
  );
};

export default CoinOrders;
