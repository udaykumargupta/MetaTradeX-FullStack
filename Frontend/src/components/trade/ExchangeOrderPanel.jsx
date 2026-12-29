import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { errorText } from "@/lib/testnet";
import { DEMO_DEFAULT_LEVERAGE, DEMO_LEVERAGES, isNumberText, onTick, tickMessage } from "@/lib/demo";
import { decimalsOf } from "@/lib/chartMarket";
import { fmtNum, lastPrice, withCommas } from "@/lib/marketData";

// Orders on an exchange-style account: demo trading (api = demoApi: play USDT, filled by the backend at the live
// price, nothing sent to an exchange) or the user's own exchange testnet account (api = testnetApi, market orders
// only). Perpetuals get Buy/Long and Sell/Short (a sell with no position opens a short); spot gets Buy and Sell.
// Demo trading also has Limit orders (resting until the backend's matcher fills them; Post-only), and on
// perpetuals a leverage, Reduce-only and a TP/SL attached to the order. Each button shows its own cost and the most
// it can open, an estimate from the available balance (the backend is authoritative). The outcome (filled at,
// placed, or why it was rejected) is shown: the demo account answers with it, the testnet's is read back from its
// order history. An order-book pick (picked) puts its price in the Limit form.

const floorStep = (q, step) => {
  const s = Number(step) || 0;
  if (!(q > 0) || !(s > 0)) return 0;
  return Number((Math.floor(q / s + 1e-9) * s).toFixed(decimalsOf(step)));
};

const PCTS = [25, 50, 75, 100];
const PERP_FEE = 0.00055;
const SPOT_FEE = 0.001;

// Limit or Market, kept between visits (Limit by default, as on Bybit).
const TYPE_KEY = "mtx-order-type";
const savedType = () => (localStorage.getItem(TYPE_KEY) === "Market" ? "Market" : "Limit");

const Check = ({ label, checked, onChange, disabled = false, title }) => (
  <label
    className={`flex items-center gap-1.5 select-none ${
      disabled ? "opacity-40 cursor-not-allowed text-[#adb1b8]" : "cursor-pointer text-[#adb1b8] hover:text-[#eaecef]"
    }`}
    title={title}
  >
    <input
      type="checkbox"
      checked={checked}
      disabled={disabled}
      onChange={(e) => onChange(e.target.checked)}
      className="accent-[#dc2626]"
    />
    {label}
  </label>
);

const field = "flex items-center rounded-md bg-[#1e2027] border border-transparent focus-within:border-[#dc2626] px-3";
const fieldInput = "flex-1 min-w-0 bg-transparent text-right text-[#eaecef] outline-none [appearance:textfield]";

const ExchangeOrderPanel = ({ api, market, stream, onPlaced, placed = 0, picked = null, actions }) => {
  const [qty, setQty] = useState("");
  const [leverage, setLeverage] = useState(DEMO_DEFAULT_LEVERAGE);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(null); // { ok, text }
  const [balance, setBalance] = useState(null);
  const [position, setPosition] = useState(null);
  const [orderType, setOrderType] = useState(savedType); // demo only; the testnet trades at market
  const [price, setPrice] = useState("");
  const [touched, setTouched] = useState(false); // the price was typed or picked: no more auto-fill until a reset
  const [postOnly, setPostOnly] = useState(false);
  const [reduceOnly, setReduceOnly] = useState(false);
  const [tpslOn, setTpslOn] = useState(false);
  const [tp, setTp] = useState("");
  const [sl, setSl] = useState("");
  const pickSeen = useRef(picked?.n ?? 0); // a mount never applies an older pick
  const mkey = market ? `${market.category}:${market.symbol}` : null;
  const keyRef = useRef(mkey); // the market shown: answers for another one are dropped
  const refreshSeq = useRef(0); // only the newest refresh is applied
  const ownActions = useRef({ n: 0, busy: 0 });
  const acts = actions || ownActions; // orders and resets under way, for the lists' poll (see ExchangeOrders)

  const perp = market?.category === "linear";
  const base = market?.base || "";
  const demo = Boolean(api.demo);
  const limit = demo && orderType === "Limit";
  const lastPx = lastPrice(stream).price;

  const refresh = () => {
    const mine = ++refreshSeq.current;
    const key = mkey;
    const current = () => refreshSeq.current === mine && keyRef.current === key;
    // a failed request keeps the figures shown (Available, Max, the position): a blip doesn't blank the form
    api
      .balance()
      .then((b) => current() && setBalance(b))
      .catch(() => {});
    if (perp && market?.symbol)
      api
        .positions(market.symbol)
        .then((list) => current() && setPosition(list[0] || null))
        .catch(() => {});
  };

  // A form action: the lists' poll drops every answer that overlaps it.
  const track = async (fn) => {
    acts.current.n += 1;
    acts.current.busy += 1;
    try {
      return await fn();
    } finally {
      acts.current.n += 1;
      acts.current.busy -= 1;
    }
  };

  const chooseType = (t) => {
    localStorage.setItem(TYPE_KEY, t);
    setOrderType(t);
    if (t === "Limit") setTouched(false);
  };

  useEffect(() => {
    keyRef.current = mkey;
    setQty("");
    setResult(null);
    setPosition(null);
    setPrice("");
    setTouched(false);
    setPostOnly(false);
    setReduceOnly(false);
    setTpslOn(false);
    setTp("");
    setSl("");
  }, [market?.symbol, market?.category, api]); // eslint-disable-line react-hooks/exhaustive-deps

  // also after an order or a position closed below (placed)
  useEffect(() => {
    if (market) refresh();
  }, [market?.symbol, market?.category, api, placed]); // eslint-disable-line react-hooks/exhaustive-deps

  // the Limit price starts at the last price, until it is typed in
  useEffect(() => {
    if (limit && !touched && price === "" && Number(lastPx) > 0) setPrice(String(lastPx));
  }, [limit, touched, price, lastPx]);

  // a price picked in the order book (for this market, newer than the last one applied)
  useEffect(() => {
    if (!picked || !market || picked.n <= pickSeen.current) return;
    if (picked.key !== `${market.category}:${market.symbol}`) return;
    pickSeen.current = picked.n;
    if (!demo) return;
    chooseType("Limit");
    setPrice(String(picked.price));
    setTouched(true);
  }, [picked, market?.category, market?.symbol, demo]); // eslint-disable-line react-hooks/exhaustive-deps

  const where = demo ? "demo trading" : "the testnet";
  if (market === null) {
    return <p className="p-4 text-[13px] text-[#71757a]">This coin has no market for {where}.</p>;
  }
  if (!market) return <p className="p-4 text-[13px] text-[#71757a]">Loading the market…</p>;

  const step = market.qtyStep || "0.001";
  const vd = decimalsOf(step);
  const tick = market.tick || "";
  const pd = market.pd ?? decimalsOf(tick);
  const minQty = Number(market.minQty) || 0;
  const q = floorStep(Number(qty), step);
  const bid = Number(stream.book?.bestBid) || 0;
  const ask = Number(stream.book?.bestAsk) || 0;
  const usdt = Number(balance?.totalAvailableBalance) || 0;
  const coin = balance?.coins?.find((c) => c.coin === base);
  const held = Number(coin?.walletBalance) || 0;
  const locked = Number(coin?.locked) || 0;
  const free = coin && coin.free !== undefined ? Number(coin.free) || 0 : held; // the testnet has no free/locked
  const tooSmall = qty !== "" && q < minQty;

  const lp = Number(price) || 0;
  const priceErr =
    limit && price.trim() !== "" ? (!(lp > 0) ? "Enter a price above 0" : !onTick(price.trim(), tick) ? tickMessage(tick) : null) : null;
  const posSide = position?.side;
  const posSize = Number(position?.size) || 0;
  const reduce = demo && perp && reduceOnly;
  const withTpsl = demo && perp && tpslOn && !reduceOnly;

  // The reference price of each button: the limit price, or the ask (Buy) / bid (Sell) at market.
  const refPrice = (side) => (limit ? lp : side === "Buy" ? ask : bid);
  // An order adding to the position keeps the position's leverage; one opening the other way uses the chosen one.
  const levOf = (side) => (position && posSide === side ? Number(position.leverage) || leverage : leverage);
  const maxOpen = (p, L) => (p > 0 ? (usdt * L) / (p * (1 + PERP_FEE * L)) : 0);
  const figures = (side) => {
    const p = refPrice(side);
    if (!perp) {
      if (side === "Buy") return { label: "Cost", cost: q && p ? q * p * (1 + SPOT_FEE) : 0, max: p > 0 ? usdt / (p * (1 + SPOT_FEE)) : null };
      return { label: "Value", cost: q && p ? q * p : 0, max: balance ? free : null };
    }
    const opposite = Boolean(position) && posSide !== side;
    if (reduce) return { label: "Cost", cost: 0, max: opposite ? posSize : 0 };
    const L = levOf(side);
    const open = opposite ? Math.max(0, q - posSize) : q;
    return {
      label: "Cost",
      cost: q && p ? (open * p) / L + q * p * PERP_FEE : 0,
      max: p > 0 && balance ? maxOpen(p, L) + (opposite ? posSize : 0) : null,
    };
  };

  // TP/SL attached to the order: a number (only an empty field means none), on the tick, and on the right side of
  // the price the order fills at.
  const tpS = tp.trim();
  const slS = sl.trim();
  const tpN = Number(tpS);
  const slN = Number(slS);
  const tpslFieldErr = !withTpsl
    ? null
    : tpS !== "" && !isNumberText(tpS)
      ? "Take profit must be a number"
      : slS !== "" && !isNumberText(slS)
        ? "Stop loss must be a number"
        : tpS !== "" && !(tpN > 0)
          ? "Take profit must be above 0"
          : slS !== "" && !(slN > 0)
            ? "Stop loss must be above 0"
            : tpS !== "" && !onTick(tpS, tick)
              ? `Take profit must be in steps of ${tick}`
              : slS !== "" && !onTick(slS, tick)
                ? `Stop loss must be in steps of ${tick}`
                : null;
  const tpslRef = (side) =>
    limit ? (side === "Buy" ? (ask ? Math.min(lp, ask) : lp) : bid ? Math.max(lp, bid) : lp) : side === "Buy" ? ask : bid;
  const tpslErr = (side) => {
    if (!withTpsl) return null;
    if (tpslFieldErr) return tpslFieldErr;
    const ref = tpslRef(side);
    if (!(ref > 0)) return null;
    const buy = side === "Buy";
    const name = buy ? "Buy/Long" : "Sell/Short";
    if (tpS !== "" && (buy ? !(tpN > ref) : !(tpN < ref))) return `TP must be ${buy ? "above" : "below"} the price for ${name}`;
    if (slS !== "" && (buy ? !(slN < ref) : !(slN > ref))) return `SL must be ${buy ? "below" : "above"} the price for ${name}`;
    return null;
  };
  // Reduce-only needs a position on the other side.
  const reduceErr = (side) =>
    reduce && (!position || posSide === side) ? `Reduce-only: no ${side === "Buy" ? "short" : "long"} position to reduce` : null;
  const blocked = (side) => busy || !q || tooSmall || (limit && (!(lp > 0) || Boolean(priceErr))) || Boolean(tpslErr(side)) || Boolean(reduceErr(side));
  const reasons = [...new Set(["Buy", "Sell"].map(tpslErr).filter(Boolean))];

  const pctBase = () => {
    if (reduce) return posSize;
    const p = refPrice("Buy");
    if (!(p > 0)) return 0;
    return perp ? maxOpen(p, levOf("Buy")) : usdt / (p * (1 + SPOT_FEE));
  };
  const pctOff = reduce ? !posSize : !balance || !(refPrice("Buy") > 0);
  const fill = (pct) => {
    const max = pctBase();
    if (max > 0) setQty(String(floorStep((max * pct) / 100, step)));
  };

  const report = (side, o) => {
    if (o?.orderStatus === "Filled") {
      setResult({ ok: true, text: `${side === "Buy" ? "Bought" : "Sold"} ${o.cumExecQty} ${base} at ${withCommas(o.avgPrice)}` });
    } else if (o?.orderStatus === "New" && demo) {
      setResult({ ok: true, text: `Limit ${side.toLowerCase()} ${fmtNum(o.qty, vd)} ${base} at ${fmtNum(o.price, pd)} placed` });
    } else if (o && ["Rejected", "Cancelled", "Deactivated"].includes(o.orderStatus)) {
      setResult({ ok: false, text: `${o.orderStatus}${o.rejectReason && o.rejectReason !== "EC_NoError" ? `: ${o.rejectReason}` : ""}` });
    } else if (o) {
      setResult({ ok: true, text: `Order ${o.orderStatus || "sent"}` });
    }
  };

  const send = async (side) => {
    const key = mkey;
    const here = () => keyRef.current === key; // still on the market the order was sent in
    setResult(null);
    setBusy(true);
    try {
      const order = { category: market.category, symbol: market.symbol, side, qty: String(q) };
      if (demo) {
        // only the fields the form shows
        order.orderType = limit ? "Limit" : "Market";
        if (limit) {
          order.price = price.trim();
          order.timeInForce = postOnly ? "PostOnly" : "GTC";
        }
        if (perp) {
          order.reduceOnly = reduceOnly;
          if (!reduceOnly) order.leverage = leverage;
          if (withTpsl) {
            if (tpS) order.takeProfit = tpS;
            if (slS) order.stopLoss = slS;
          }
        }
      }
      await track(async () => {
        const r = await api.placeOrder(order);
        if (here()) setQty("");
        if (r.orderStatus) {
          if (here()) report(side, r);
        } else {
          // The exchange fills a market order in a moment: read back how it went.
          if (here()) setResult({ ok: true, text: `${side} ${fmtNum(q, vd)} ${base} sent…` });
          await new Promise((res) => setTimeout(res, 900));
          const o = (await api.orders(market.category, market.symbol)).find((x) => x.orderId === r.orderId);
          if (here()) report(side, o);
        }
        if (onPlaced) onPlaced(); // the parent bumps placed: this form and the lists below reload
        else refresh();
      });
    } catch (e) {
      if (here()) setResult({ ok: false, text: errorText(e) });
    } finally {
      setBusy(false);
    }
  };

  const reset = async () => {
    if (!window.confirm("Reset the demo account to 10,000 USDT? Open positions, open orders, holdings and the order history are cleared.")) return;
    try {
      await track(async () => {
        await api.reset();
        setResult({ ok: true, text: "Demo account reset to 10,000 USDT" });
        if (onPlaced) onPlaced();
        else refresh();
      });
    } catch (e) {
      setResult({ ok: false, text: errorText(e) });
    }
  };

  const toggleReduce = (v) => {
    setReduceOnly(v);
    if (v) setTpslOn(false);
  };

  const row = "flex justify-between text-[#71757a]";
  const tabCls = (on) =>
    `pb-1 border-b-2 ${on ? "text-[#dc2626] font-medium border-[#dc2626]" : "text-[#71757a] border-transparent hover:text-[#eaecef]"}`;
  const money = (v) => (v === null ? "--" : `${fmtNum(v, 2)} USDT`);
  const coins = (v) => (v === null ? "--" : `${fmtNum(floorStep(v, step), vd)} ${base}`);
  return (
    <div className="flex flex-col gap-4 p-4 pt-0 text-[12px] tabular-nums">
      <div className="flex gap-4 text-[13px]" role="tablist" aria-label="Order type">
        {demo ? (
          ["Limit", "Market"].map((t) => (
            <button key={t} type="button" role="tab" aria-selected={orderType === t} onClick={() => chooseType(t)} className={tabCls(orderType === t)}>
              {t}
            </button>
          ))
        ) : (
          <span className={tabCls(true)}>Market</span>
        )}
      </div>

      {demo && perp && !reduceOnly && (
        <div className="flex flex-col gap-1.5">
          <div className={row}>
            <span>Leverage</span>
            {position && <span className="text-[#5e6673]">adding to your position keeps its {position.leverage}x</span>}
          </div>
          <div className="grid grid-cols-8 gap-1" role="radiogroup" aria-label="Leverage">
            {DEMO_LEVERAGES.map((l) => (
              <button
                key={l}
                type="button"
                role="radio"
                aria-checked={leverage === l}
                onClick={() => setLeverage(l)}
                className={`h-6 rounded text-[11px] ${leverage === l ? "bg-[#dc2626] text-white" : "bg-[#1e2027] text-[#adb1b8] hover:text-[#eaecef]"}`}
              >
                {l}x
              </button>
            ))}
          </div>
        </div>
      )}

      <div className={row}>
        <span>Available</span>
        <span className="text-[#eaecef] text-right">
          {balance ? `${fmtNum(usdt, 2)} USDT` : "--"}
          {!perp && balance && (free > 0 || locked > 0) ? ` · ${fmtNum(free, market.vd)} ${base}` : ""}
          {!perp && balance && locked > 0 ? <span className="text-[#71757a]"> ({fmtNum(locked, market.vd)} in orders)</span> : null}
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

      {limit && (
        <div className="flex flex-col gap-1">
          <label className={`${field} h-10`}>
            <span className="text-[#71757a] mr-2 shrink-0">Price</span>
            <input
              type="number"
              inputMode="decimal"
              min="0"
              step={tick || "any"}
              value={price}
              onChange={(e) => {
                setPrice(e.target.value);
                setTouched(true);
              }}
              className={fieldInput}
              placeholder="0"
            />
            <span className="ml-2 text-[#eaecef]">USDT</span>
            <button
              type="button"
              disabled={!(Number(lastPx) > 0)}
              onClick={() => {
                setPrice(String(lastPx));
                setTouched(false);
              }}
              className="ml-2 text-[#adb1b8] hover:text-[#dc2626] disabled:opacity-40"
              title="Use the last traded price"
            >
              Last
            </button>
          </label>
          {priceErr && <p className="text-[#ef454a]">{priceErr}</p>}
        </div>
      )}

      <label className={`${field} h-10`}>
        <span className="text-[#71757a] mr-2 shrink-0">Quantity</span>
        <input
          type="number"
          inputMode="decimal"
          min="0"
          step={step}
          value={qty}
          onChange={(e) => setQty(e.target.value)}
          className={fieldInput}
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
              disabled={pctOff}
              onClick={() => fill(p)}
              className="h-6 rounded bg-[#1e2027] text-[#adb1b8] hover:text-[#eaecef] disabled:opacity-40"
              title={
                reduce
                  ? `${p}% of the position`
                  : perp
                    ? `${p}% of what the available balance opens at ${levOf("Buy")}x`
                    : `${p}% of what the available balance buys`
              }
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

      {demo && (limit || perp) && (
        <div className="flex flex-wrap gap-x-4 gap-y-1.5">
          {limit && <Check label="Post-only" checked={postOnly} onChange={setPostOnly} title="Cancelled instead of filling at once" />}
          {perp && <Check label="Reduce-only" checked={reduceOnly} onChange={toggleReduce} title="Only closes the position, never opens or adds" />}
          {perp && <Check label="TP/SL" checked={tpslOn && !reduceOnly} onChange={setTpslOn} disabled={reduceOnly} title="Take profit and stop loss for the position" />}
        </div>
      )}
      {withTpsl && (
        <div className="flex flex-col gap-2 -mt-1">
          <label className={`${field} h-9`}>
            <span className="text-[#71757a] mr-2 shrink-0">Take profit</span>
            {/* a text field: a number field reports text it can't read ("50,000") as empty, which would mean no TP */}
            <input type="text" inputMode="decimal" autoComplete="off" value={tp} onChange={(e) => setTp(e.target.value)} className={fieldInput} placeholder="Trigger price" />
            <span className="ml-2 text-[#eaecef]">USDT</span>
          </label>
          <label className={`${field} h-9`}>
            <span className="text-[#71757a] mr-2 shrink-0">Stop loss</span>
            <input type="text" inputMode="decimal" autoComplete="off" value={sl} onChange={(e) => setSl(e.target.value)} className={fieldInput} placeholder="Trigger price" />
            <span className="ml-2 text-[#eaecef]">USDT</span>
          </label>
          {reasons.map((r) => (
            <p key={r} className="text-[#ef454a]">
              {r}
            </p>
          ))}
        </div>
      )}

      <div className="flex flex-col gap-1.5 text-[#71757a]">
        <div className="flex justify-between">
          <span>Best ask / bid</span>
          <span className="text-[#eaecef]">
            {ask ? withCommas(stream.book.bestAsk) : "--"} / {bid ? withCommas(stream.book.bestBid) : "--"}
          </span>
        </div>
        <div className="flex justify-between">
          <span>Est. value</span>
          <span className="text-[#eaecef]">{q && refPrice("Buy") ? `${fmtNum(q * refPrice("Buy"), 2)} USDT` : "--"}</span>
        </div>
      </div>

      <div className="grid grid-cols-2 gap-2">
        {[
          ["Buy", perp ? "Buy / Long" : `Buy ${base}`, "bg-[#20b26c]"],
          ["Sell", perp ? "Sell / Short" : `Sell ${base}`, "bg-[#ef454a]"],
        ].map(([side, label, bg]) => {
          const f = demo ? figures(side) : null;
          return (
            <div key={side} className="flex flex-col gap-1.5">
              <button
                type="button"
                disabled={blocked(side)}
                onClick={() => send(side)}
                className={`h-10 rounded-md text-[13px] font-semibold text-white disabled:opacity-40 ${bg}`}
                title={reduceErr(side) || tpslErr(side) || undefined}
              >
                {busy ? "Sending…" : label}
              </button>
              {f && (
                <>
                  <div className={row}>
                    <span
                      title={
                        perp
                          ? "Initial margin for the part that opens, plus the 0.055% taker fee"
                          : side === "Buy"
                            ? "Order value plus the 0.1% fee"
                            : "Order value"
                      }
                    >
                      {f.label}
                    </span>
                    <span className="text-[#eaecef]">{f.cost || (reduce && q) ? money(f.cost) : "--"}</span>
                  </div>
                  <div className={row}>
                    <span title="An estimate from the available balance; other open orders are not counted">Max</span>
                    <span className="text-[#eaecef]">{coins(f.max)}</span>
                  </div>
                </>
              )}
            </div>
          );
        })}
      </div>
      {reduce && ["Buy", "Sell"].every((s) => reduceErr(s)) && <p className="text-[#71757a]">Reduce-only needs an open position</p>}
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
