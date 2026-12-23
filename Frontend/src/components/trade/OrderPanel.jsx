import { useEffect, useState } from "react";
import { useDispatch, useSelector } from "react-redux";
import { payOrder, getAllOrdersForUser } from "@/State/Order/Action";
import { getUserWallet } from "@/State/Wallet/Action";
import { getAssetDetails } from "@/State/Asset/Action";
import { floorTo, fmtNum, withCommas } from "@/lib/marketData";
import useLoginGate from "@/hooks/useLoginGate";
import { useNavigate } from "react-router-dom";
import TestnetOrderPanel from "./TestnetOrderPanel";

// Place a market order with the Spring Boot backend, which fills it at the live best ask (buy) or best bid
// (sell). A buy is entered as an order value in USD, a sell as a quantity of the coin; the percentage buttons
// size it from the wallet balance or the holding. Signed-out visitors see the prices and get Log In / Sign Up.
// Signed in, a switch picks the account: Paper (this wallet) or Testnet (the user's own exchange testnet account,
// see TestnetOrderPanel; without a connected key it leads to /testnet).

const PCTS = [25, 50, 75, 100];

// The account switch above the form.
const AccountSwitch = ({ account, onAccount, testnetConnected }) => {
  const navigate = useNavigate();
  return (
    <div className="flex items-center gap-1 px-4 pt-3 text-[12px]" role="radiogroup" aria-label="Trading account">
      {[
        ["paper", "Paper"],
        ["testnet", "Bybit testnet"],
      ].map(([id, label]) => (
        <button
          key={id}
          type="button"
          role="radio"
          aria-checked={account === id}
          onClick={() => (id === "testnet" && !testnetConnected ? navigate("/testnet") : onAccount(id))}
          className={`h-7 px-2.5 rounded ${account === id ? "bg-[#1e2027] text-[#eaecef]" : "text-[#71757a] hover:text-[#eaecef]"}`}
          title={id === "testnet" && !testnetConnected ? "Connect your testnet API key" : undefined}
        >
          {label}
          {id === "testnet" && !testnetConnected ? " +" : ""}
        </button>
      ))}
    </div>
  );
};

const OrderPanel = ({ coin, market, stream, account = "paper", onAccount, testnetConnected = false, onPlaced }) => {
  const dispatch = useDispatch();
  const { wallet, asset, order } = useSelector((s) => s);
  const [side, setSide] = useState("BUY");
  const [input, setInput] = useState("");
  const [result, setResult] = useState(null); // { ok, text }
  const { signedIn, toLogin } = useLoginGate();
  const jwt = localStorage.getItem("jwt");
  const coinId = coin?.id;

  useEffect(() => {
    if (!coinId || !signedIn) return;
    dispatch(getUserWallet(jwt));
    dispatch(getAssetDetails({ coinId, jwt }));
  }, [coinId, signedIn]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => setInput(""), [side, coinId]);

  const base = market?.base || coin?.symbol?.toUpperCase() || "";
  const vd = stream.meta?.sizeDecimals ?? market?.vd ?? 6;
  const fallback = coin?.market_data?.current_price?.usd;
  const live = stream.book && (side === "BUY" ? stream.book.bestAsk : stream.book.bestBid);
  const price = Number(live || fallback) || 0;
  const balance = Number(wallet.userWallet?.balance) || 0;
  const held = asset.assetDetails; // the last coin asked for: only this coin's counts
  const holding = coinId && held && held.coin?.id === coinId ? Number(held.quantity) || 0 : 0;

  const amount = Number(input) || 0;
  const qty = side === "BUY" ? (price ? floorTo(amount / price, vd) : 0) : floorTo(amount, vd);
  const value = side === "BUY" ? amount : qty * price;
  const error = !signedIn
    ? null
    : side === "BUY"
      ? amount > balance
        ? "Insufficient balance"
        : null
      : qty > holding
        ? `You hold ${fmtNum(holding, vd)} ${base}`
        : null;
  const canSubmit = !order.loading && qty > 0 && price > 0 && !error;

  const fill = (pct) => {
    if (side === "BUY") setInput(String(floorTo((balance * pct) / 100, 2)));
    else setInput(String(floorTo((holding * pct) / 100, vd)));
  };

  const submit = () => {
    setResult(null);
    dispatch(
      payOrder({
        jwt,
        amount: value,
        orderData: { coinId, quantity: qty, orderType: side },
        handleClose: () => {
          setResult({ ok: true, text: `${side === "BUY" ? "Bought" : "Sold"} ${fmtNum(qty, vd)} ${base}` });
          setInput("");
          dispatch(getUserWallet(jwt));
          dispatch(getAssetDetails({ coinId, jwt }));
          dispatch(getAllOrdersForUser({ jwt }));
        },
      })
    );
  };

  useEffect(() => {
    if (order.error) setResult({ ok: false, text: "The order failed. Check your balance and try again." });
  }, [order.error]);

  const buy = side === "BUY";
  const switcher = signedIn && onAccount && (
    <AccountSwitch account={account} onAccount={onAccount} testnetConnected={testnetConnected} />
  );
  if (signedIn && account === "testnet" && testnetConnected) {
    return (
      <div className="flex flex-col gap-3">
        {switcher}
        <TestnetOrderPanel market={market} stream={stream} onPlaced={onPlaced} />
      </div>
    );
  }
  return (
    <div>
      {switcher}
      <div className="flex flex-col gap-4 p-4 text-[12px] tabular-nums">
        <div className="grid grid-cols-2 bg-[#1e2027] rounded-md p-0.5">
          {["BUY", "SELL"].map((s) => (
            <button
              key={s}
              type="button"
              onClick={() => setSide(s)}
              className={`h-8 rounded text-[13px] font-semibold ${
                side === s ? (s === "BUY" ? "bg-[#20b26c] text-white" : "bg-[#ef454a] text-white") : "text-[#adb1b8]"
              }`}
            >
              {s === "BUY" ? "Buy" : "Sell"}
            </button>
          ))}
        </div>

        <div className="flex gap-4 text-[13px]">
          <span className="text-[#dc2626] font-medium border-b-2 border-[#dc2626] pb-1">Market</span>
        </div>

        <div className="flex justify-between text-[#71757a]">
          <span>Available</span>
          <span className="text-[#eaecef]">
            {!signedIn ? "--" : buy ? `${fmtNum(balance, 2)} USD` : `${fmtNum(holding, vd)} ${base}`}
          </span>
        </div>

        <label className="flex items-center rounded-md bg-[#1e2027] border border-transparent focus-within:border-[#dc2626] px-3 h-10">
          <span className="text-[#71757a] mr-2 shrink-0">{buy ? "Order Value" : "Quantity"}</span>
          <input
            type="number"
            inputMode="decimal"
            min="0"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            className="flex-1 min-w-0 bg-transparent text-right text-[#eaecef] outline-none [appearance:textfield]"
            placeholder="0"
          />
          <span className="ml-2 text-[#eaecef]">{buy ? "USD" : base}</span>
        </label>

        <div className="grid grid-cols-4 gap-1">
          {PCTS.map((p) => (
            <button
              key={p}
              type="button"
              disabled={!signedIn}
              onClick={() => fill(p)}
              className="h-6 rounded bg-[#1e2027] text-[#adb1b8] hover:text-[#eaecef] disabled:opacity-40 disabled:hover:text-[#adb1b8]"
            >
              {p}%
            </button>
          ))}
        </div>

        <div className="flex flex-col gap-1.5 text-[#71757a]">
          <div className="flex justify-between">
            <span>{live ? (buy ? "Best ask" : "Best bid") : "Price"}</span>
            <span className="text-[#eaecef]">{live ? withCommas(live) : price ? `$${fmtNum(price, 2)}` : "--"}</span>
          </div>
          <div className="flex justify-between">
            <span>{buy ? "Est. quantity" : "Est. value"}</span>
            <span className="text-[#eaecef]">{buy ? `${fmtNum(qty, vd)} ${base}` : `${fmtNum(value, 2)} USD`}</span>
          </div>
        </div>

        {!signedIn ? (
          <div className="flex flex-col gap-2">
            <button
              type="button"
              onClick={() => toLogin("/signin")}
              className="h-10 rounded-md bg-[#dc2626] text-[14px] font-semibold text-white hover:bg-[#ef4444]"
            >
              Log In
            </button>
            <button
              type="button"
              onClick={() => toLogin("/signup")}
              className="h-10 rounded-md border border-[#2a2d35] text-[14px] font-semibold text-[#eaecef] hover:border-[#dc2626] hover:text-[#dc2626]"
            >
              Sign Up
            </button>
          </div>
        ) : (
          <button
            type="button"
            disabled={!canSubmit}
            onClick={submit}
            className={`h-10 rounded-md text-[14px] font-semibold text-white disabled:opacity-40 ${buy ? "bg-[#20b26c]" : "bg-[#ef454a]"}`}
          >
            {order.loading ? "Placing…" : `${buy ? "Buy" : "Sell"} ${base}`}
          </button>
        )}
        {(error || result) && (
          <p className={error || !result.ok ? "text-[#ef454a]" : "text-[#20b26c]"}>{error || result.text}</p>
        )}
        <p className="text-[11px] text-[#5e6673]">
          Market orders fill at the live {buy ? "best ask" : "best bid"} when the order reaches the server.
        </p>
      </div>
    </div>
  );
};

export default OrderPanel;