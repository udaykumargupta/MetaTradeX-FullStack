import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { errorText, testnetApi } from "@/lib/testnet";
import { decimalsOf } from "@/lib/chartMarket";
import { fmtNum, withCommas } from "@/lib/marketData";

// Market orders on the user's own exchange testnet account (through the backend, which holds the key). Perpetuals
// get Buy/Long and Sell/Short as on the exchange (a sell with no position opens a short); spot gets Buy and Sell.
// After sending, the order's outcome (filled at, or the reason it was rejected) is read back from the testnet.

const floorStep = (q, step) => {
  const s = Number(step) || 0;
  if (!(q > 0) || !(s > 0)) return 0;
  return Number((Math.floor(q / s + 1e-9) * s).toFixed(decimalsOf(step)));
};

const TestnetOrderPanel = ({ market, stream, onPlaced }) => {
  const [qty, setQty] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(null); // { ok, text }
  const [balance, setBalance] = useState(null);
  const [position, setPosition] = useState(null);

  const perp = market?.category === "linear";
  const base = market?.base || "";

  const refresh = () => {
    testnetApi.balance().then(setBalance).catch(() => setBalance(null));
    if (perp && market?.symbol)
      testnetApi
        .positions(market.symbol)
        .then((list) => setPosition(list[0] || null))
        .catch(() => setPosition(null));
  };

  useEffect(() => {
    setQty("");
    setResult(null);
    setPosition(null);
    if (market) refresh();
  }, [market?.symbol, market?.category]); // eslint-disable-line react-hooks/exhaustive-deps

  if (market === null) {
    return <p className="p-4 text-[13px] text-[#71757a]">This coin has no market on the testnet.</p>;
  }
  if (!market) return <p className="p-4 text-[13px] text-[#71757a]">Loading the testnet market…</p>;

  const step = market.qtyStep || "0.001";
  const minQty = Number(market.minQty) || 0;
  const q = floorStep(Number(qty), step);
  const bid = Number(stream.book?.bestBid) || 0;
  const ask = Number(stream.book?.bestAsk) || 0;
  const usdt = Number(balance?.totalAvailableBalance) || 0;
  const held = Number(balance?.coins?.find((c) => c.coin === base)?.walletBalance) || 0;
  const tooSmall = qty !== "" && q < minQty;

  const send = async (side) => {
    setResult(null);
    setBusy(true);
    try {
      const { orderId } = await testnetApi.placeOrder({ category: market.category, symbol: market.symbol, side, qty: String(q) });
      setQty("");
      setResult({ ok: true, text: `${side} ${fmtNum(q, decimalsOf(step))} ${base} sent…` });
      // The exchange fills a market order in a moment: read back how it went.
      await new Promise((r) => setTimeout(r, 900));
      const o = (await testnetApi.orders(market.category, market.symbol)).find((x) => x.orderId === orderId);
      if (o?.orderStatus === "Filled") {
        setResult({ ok: true, text: `${side === "Buy" ? "Bought" : "Sold"} ${o.cumExecQty} ${base} at ${withCommas(o.avgPrice)}` });
      } else if (o && ["Rejected", "Cancelled", "Deactivated"].includes(o.orderStatus)) {
        setResult({ ok: false, text: `${o.orderStatus}${o.rejectReason && o.rejectReason !== "EC_NoError" ? `: ${o.rejectReason}` : ""}` });
      } else if (o) {
        setResult({ ok: true, text: `Order ${o.orderStatus || "sent"}` });
      }
      refresh();
      onPlaced?.();
    } catch (e) {
      setResult({ ok: false, text: errorText(e) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-4 p-4 pt-0 text-[12px] tabular-nums">
      <div className="flex justify-between text-[#71757a]">
        <span>Available</span>
        <span className="text-[#eaecef]">
          {balance ? `${fmtNum(usdt, 2)} USDT` : "--"}
          {!perp && balance && held > 0 ? ` · ${fmtNum(held, market.vd)} ${base}` : ""}
        </span>
      </div>
      {perp && (
        <div className="flex justify-between text-[#71757a]">
          <span>Position</span>
          <span className={position ? (position.side === "Buy" ? "text-[#20b26c]" : "text-[#ef454a]") : "text-[#eaecef]"}>
            {position
              ? `${position.side === "Buy" ? "Long" : "Short"} ${position.size} @ ${withCommas(position.avgPrice)}`
              : "None"}
          </span>
        </div>
      )}

      <label className="flex items-center rounded-md bg-[#1e2027] border border-transparent focus-within:border-[#dc2626] px-3 h-10">
        <span className="text-[#71757a] mr-2 shrink-0">Quantity</span>
        <input
          type="number"
          inputMode="decimal"
          min="0"
          step={step}
          value={qty}
          onChange={(e) => setQty(e.target.value)}
          className="flex-1 min-w-0 bg-transparent text-right text-[#eaecef] outline-none [appearance:textfield]"
          placeholder={String(market.minQty || "0")}
        />
        <span className="ml-2 text-[#eaecef]">{base}</span>
      </label>
      <div className="flex justify-between text-[#5e6673] -mt-2">
        <span>
          Min {market.minQty} · step {step}
        </span>
        <button type="button" onClick={() => setQty(String(market.minQty))} className="text-[#adb1b8] hover:text-[#eaecef]">
          Use min
        </button>
      </div>

      <div className="flex flex-col gap-1.5 text-[#71757a]">
        <div className="flex justify-between">
          <span>Best ask / bid</span>
          <span className="text-[#eaecef]">
            {ask ? withCommas(stream.book.bestAsk) : "--"} / {bid ? withCommas(stream.book.bestBid) : "--"}
          </span>
        </div>
        <div className="flex justify-between">
          <span>Est. value</span>
          <span className="text-[#eaecef]">{q && ask ? `${fmtNum(q * ask, 2)} USDT` : "--"}</span>
        </div>
      </div>

      <div className="grid grid-cols-2 gap-2">
        {[
          ["Buy", perp ? "Buy / Long" : `Buy ${base}`, "bg-[#20b26c]"],
          ["Sell", perp ? "Sell / Short" : `Sell ${base}`, "bg-[#ef454a]"],
        ].map(([side, label, bg]) => (
          <button
            key={side}
            type="button"
            disabled={busy || !q || tooSmall}
            onClick={() => send(side)}
            className={`h-10 rounded-md text-[13px] font-semibold text-white disabled:opacity-40 ${bg}`}
          >
            {busy ? "Sending…" : label}
          </button>
        ))}
      </div>
      {(tooSmall || result) && (
        <p className={tooSmall || !result.ok ? "text-[#ef454a]" : "text-[#20b26c]"}>
          {tooSmall ? `The minimum is ${market.minQty} ${base}` : result.text}
        </p>
      )}
      <p className="text-[11px] text-[#5e6673]">
        Real market orders on your Bybit testnet account, at testnet prices, with test funds.{" "}
        <Link to="/testnet" className="text-[#adb1b8] hover:text-[#dc2626]">
          Manage key
        </Link>
      </p>
    </div>
  );
};

export default TestnetOrderPanel;
