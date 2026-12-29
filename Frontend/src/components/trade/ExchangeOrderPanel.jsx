import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { errorText } from "@/lib/testnet";
import { DEMO_DEFAULT_LEVERAGE, DEMO_LEVERAGES } from "@/lib/demo";
import { decimalsOf } from "@/lib/chartMarket";
import { fmtNum, withCommas } from "@/lib/marketData";

// Market orders on an exchange-style account: demo trading (api = demoApi: play USDT, filled by the backend at the
// live price, nothing sent to an exchange) or the user's own exchange testnet account (api = testnetApi). Perpetuals
// get Buy/Long and Sell/Short (a sell with no position opens a short); spot gets Buy and Sell. A demo perpetual
// order picks its leverage; a testnet one uses the leverage set on the testnet. The outcome (filled at, or why it
// was rejected) is shown: the demo account answers with it, the testnet's is read back from its order history.

const floorStep = (q, step) => {
  const s = Number(step) || 0;
  if (!(q > 0) || !(s > 0)) return 0;
  return Number((Math.floor(q / s + 1e-9) * s).toFixed(decimalsOf(step)));
};

const PCTS = [25, 50, 75, 100];
const PERP_FEE = 0.00055;

const ExchangeOrderPanel = ({ api, market, stream, onPlaced, placed = 0 }) => {
  const [qty, setQty] = useState("");
  const [leverage, setLeverage] = useState(DEMO_DEFAULT_LEVERAGE);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(null); // { ok, text }
  const [balance, setBalance] = useState(null);
  const [position, setPosition] = useState(null);

  const perp = market?.category === "linear";
  const base = market?.base || "";
  const demo = Boolean(api.demo);

  const refresh = () => {
    api.balance().then(setBalance).catch(() => setBalance(null));
    if (perp && market?.symbol)
      api
        .positions(market.symbol)
        .then((list) => setPosition(list[0] || null))
        .catch(() => setPosition(null));
  };

  useEffect(() => {
    setQty("");
    setResult(null);
    setPosition(null);
  }, [market?.symbol, market?.category, api]);

  // also after an order or a position closed below (placed)
  useEffect(() => {
    if (market) refresh();
  }, [market?.symbol, market?.category, api, placed]); // eslint-disable-line react-hooks/exhaustive-deps

  const where = demo ? "demo trading" : "the testnet";
  if (market === null) {
    return <p className="p-4 text-[13px] text-[#71757a]">This coin has no market for {where}.</p>;
  }
  if (!market) return <p className="p-4 text-[13px] text-[#71757a]">Loading the market…</p>;

  const step = market.qtyStep || "0.001";
  const minQty = Number(market.minQty) || 0;
  const q = floorStep(Number(qty), step);
  const bid = Number(stream.book?.bestBid) || 0;
  const ask = Number(stream.book?.bestAsk) || 0;
  const usdt = Number(balance?.totalAvailableBalance) || 0;
  const held = Number(balance?.coins?.find((c) => c.coin === base)?.walletBalance) || 0;
  const tooSmall = qty !== "" && q < minQty;
  // a demo order adding to a position keeps the position's leverage
  const lev = position ? Number(position.leverage) || leverage : leverage;
  const margin = perp && q && ask ? (q * ask) / lev : 0;
  const fee = perp && q && ask ? q * ask * PERP_FEE : 0;

  const fill = (pct) => {
    if (!ask) return;
    const max = perp ? (usdt * lev) / (ask * (1 + PERP_FEE * lev)) : usdt / (ask * 1.001);
    setQty(String(floorStep((max * pct) / 100, step)));
  };

  const report = (side, o) => {
    if (o?.orderStatus === "Filled") {
      setResult({ ok: true, text: `${side === "Buy" ? "Bought" : "Sold"} ${o.cumExecQty} ${base} at ${withCommas(o.avgPrice)}` });
    } else if (o && ["Rejected", "Cancelled", "Deactivated"].includes(o.orderStatus)) {
      setResult({ ok: false, text: `${o.orderStatus}${o.rejectReason && o.rejectReason !== "EC_NoError" ? `: ${o.rejectReason}` : ""}` });
    } else if (o) {
      setResult({ ok: true, text: `Order ${o.orderStatus || "sent"}` });
    }
  };

  const send = async (side) => {
    setResult(null);
    setBusy(true);
    try {
      const order = { category: market.category, symbol: market.symbol, side, qty: String(q) };
      if (demo && perp) order.leverage = lev;
      const r = await api.placeOrder(order);
      setQty("");
      if (r.orderStatus) {
        report(side, r);
      } else {
        // The exchange fills a market order in a moment: read back how it went.
        setResult({ ok: true, text: `${side} ${fmtNum(q, decimalsOf(step))} ${base} sent…` });
        await new Promise((res) => setTimeout(res, 900));
        report(side, (await api.orders(market.category, market.symbol)).find((x) => x.orderId === r.orderId));
      }
      if (onPlaced) onPlaced(); // the parent bumps placed: this form and the lists below reload
      else refresh();
    } catch (e) {
      setResult({ ok: false, text: errorText(e) });
    } finally {
      setBusy(false);
    }
  };

  const reset = async () => {
    if (!window.confirm("Reset the demo account to 10,000 USDT? Open positions, holdings and the order history are cleared.")) return;
    try {
      await api.reset();
      setResult({ ok: true, text: "Demo account reset to 10,000 USDT" });
      if (onPlaced) onPlaced();
      else refresh();
    } catch (e) {
      setResult({ ok: false, text: errorText(e) });
    }
  };

  const row = "flex justify-between text-[#71757a]";
  return (
    <div className="flex flex-col gap-4 p-4 pt-0 text-[12px] tabular-nums">
      {demo && perp && (
        <div className="flex flex-col gap-1.5">
          <div className={row}>
            <span>Leverage</span>
            {position && <span className="text-[#5e6673]">set by your open position</span>}
          </div>
          <div className="grid grid-cols-8 gap-1" role="radiogroup" aria-label="Leverage">
            {DEMO_LEVERAGES.map((l) => (
              <button
                key={l}
                type="button"
                role="radio"
                aria-checked={lev === l}
                disabled={Boolean(position)}
                onClick={() => setLeverage(l)}
                className={`h-6 rounded text-[11px] disabled:cursor-not-allowed ${
                  lev === l ? "bg-[#dc2626] text-white" : "bg-[#1e2027] text-[#adb1b8] hover:text-[#eaecef] disabled:opacity-40"
                }`}
              >
                {l}x
              </button>
            ))}
          </div>
        </div>
      )}

      <div className={row}>
        <span>Available</span>
        <span className="text-[#eaecef]">
          {balance ? `${fmtNum(usdt, 2)} USDT` : "--"}
          {!perp && balance && held > 0 ? ` · ${fmtNum(held, market.vd)} ${base}` : ""}
        </span>
      </div>
      {perp && (
        <div className={row}>
          <span>Position</span>
          <span className={position ? (position.side === "Buy" ? "text-[#20b26c]" : "text-[#ef454a]") : "text-[#eaecef]"}>
            {position
              ? `${position.side === "Buy" ? "Long" : "Short"} ${position.size} @ ${fmtNum(position.avgPrice, market.pd ?? 2)} · ${position.leverage}x`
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
      {demo ? (
        <div className="grid grid-cols-4 gap-1 -mt-2">
          {PCTS.map((p) => (
            <button
              key={p}
              type="button"
              disabled={!balance || !ask}
              onClick={() => fill(p)}
              className="h-6 rounded bg-[#1e2027] text-[#adb1b8] hover:text-[#eaecef] disabled:opacity-40"
              title={perp ? `${p}% of what the available balance opens at ${lev}x` : `${p}% of what the available balance buys`}
            >
              {p}%
            </button>
          ))}
        </div>
      ) : null}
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
        {demo && perp && (
          <div className="flex justify-between">
            <span title="Initial margin at the chosen leverage, plus the 0.055% taker fee">Cost</span>
            <span className="text-[#eaecef]">{margin ? `${fmtNum(margin + fee, 2)} USDT` : "--"}</span>
          </div>
        )}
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
      {demo ? (
        <p className="text-[11px] text-[#5e6673]">
          Demo trading: play USDT at live prices. Orders are filled here and never sent to an exchange.{" "}
          <button type="button" onClick={reset} className="text-[#adb1b8] hover:text-[#dc2626]">
            Reset balance
          </button>
        </p>
      ) : (
        <p className="text-[11px] text-[#5e6673]">
          Real market orders on your Bybit testnet account, at testnet prices, with test funds.{" "}
          <Link to="/testnet" className="text-[#adb1b8] hover:text-[#dc2626]">
            Manage key
          </Link>
        </p>
      )}
    </div>
  );
};

export default ExchangeOrderPanel;
