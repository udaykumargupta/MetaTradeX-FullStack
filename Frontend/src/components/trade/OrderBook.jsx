import { useState } from "react";
import { fmtSize, lastPrice, priceSteps, withCommas } from "@/lib/marketData";

// The live order book: asks above, the last price in the middle, bids below, each row's cumulative size drawn
// as a depth bar. Three views (both sides, bids only, asks only) and a price-step grouping, as on an exchange.
// Clicking a row hands its price to onPick (the order form's Limit price).

const ROW = 20; // px
const VIEWS = [
  ["both", "Bids and asks"],
  ["bids", "Bids only"],
  ["asks", "Asks only"],
];

function ViewIcon({ view }) {
  const g = "#20b26c";
  const r = "#ef454a";
  const n = "#5e6673";
  const rows = view === "both" ? [r, r, g, g] : view === "bids" ? [g, g, g, g] : [r, r, r, r];
  return (
    <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
      {rows.map((c, i) => (
        <g key={i}>
          <rect x="0" y={i * 3.5} width="4" height="2.5" fill={c} />
          <rect x="5.5" y={i * 3.5} width="8.5" height="2.5" fill={n} />
        </g>
      ))}
    </svg>
  );
}

function Side({ levels, side, rows, vd, maxCum, onPick }) {
  let cum = 0;
  const shown = levels.slice(0, rows).map(([p, q]) => {
    cum += Number(q);
    return { p, q, cum };
  });
  const list = side === "ask" ? [...shown].reverse() : shown; // asks: best (lowest) at the bottom
  const color = side === "ask" ? "text-[#ef454a]" : "text-[#20b26c]";
  const bar = side === "ask" ? "bg-[#ef454a]/15" : "bg-[#20b26c]/15";
  return (
    <div className={`flex flex-col ${side === "ask" ? "justify-end" : ""}`} style={{ height: rows * ROW }}>
      {list.map(({ p, q, cum }) => (
        <div
          key={p}
          className={`relative grid grid-cols-3 items-center px-3 hover:bg-white/5 ${onPick ? "cursor-pointer" : ""}`}
          style={{ height: ROW }}
          onClick={onPick ? () => onPick(p) : undefined}
        >
          <div className={`absolute right-0 top-0 h-full ${bar}`} style={{ width: `${maxCum ? (cum / maxCum) * 100 : 0}%` }} />
          <span className={`relative ${color}`}>{withCommas(p)}</span>
          <span className="relative text-right text-[#eaecef]">{fmtSize(q, vd)}</span>
          <span className="relative text-right text-[#adb1b8]">{fmtSize(cum, vd)}</span>
        </div>
      ))}
    </div>
  );
}

const OrderBook = ({ stream, group, onGroup, onPick, rowsPerSide = 12 }) => {
  const [view, setView] = useState("both");
  const { meta, book, ticker, status } = stream;
  const vd = meta?.sizeDecimals ?? 3;
  const steps = meta ? priceSteps(meta.tickSize, meta.priceDecimals) : [];

  const { price: last, dir } = lastPrice(stream);

  const rows = view === "both" ? rowsPerSide : rowsPerSide * 2 + 1;
  const bids = book?.bids || [];
  const asks = book?.asks || [];
  const sum = (levels) => levels.slice(0, rows).reduce((a, [, q]) => a + Number(q), 0);
  const bidSum = sum(bids);
  const askSum = sum(asks);
  const maxCum = Math.max(view === "asks" ? 0 : bidSum, view === "bids" ? 0 : askSum); // depth bars share one scale
  const ratio = bidSum + askSum > 0 ? Math.round((bidSum / (bidSum + askSum)) * 100) : 50; // buy share of the shown size

  return (
    <div className="flex flex-col text-[12px] tabular-nums">
      <div className="flex items-center justify-between px-3 h-8">
        <div className="flex gap-1" role="radiogroup" aria-label="Order book view">
          {VIEWS.map(([id, label]) => (
            <button
              key={id}
              type="button"
              role="radio"
              aria-checked={view === id}
              title={label}
              onClick={() => setView(id)}
              className={`p-1 rounded ${view === id ? "bg-white/10" : "opacity-60 hover:opacity-100"}`}
            >
              <ViewIcon view={id} />
            </button>
          ))}
        </div>
        {steps.length > 0 && (
          <select
            aria-label="Price step"
            value={group}
            onChange={(e) => onGroup(Number(e.target.value))}
            className="bg-transparent text-[#eaecef] text-xs outline-none cursor-pointer"
          >
            {steps.map(({ mult, label }) => (
              <option key={mult} value={mult} className="bg-[#17181e]">
                {label}
              </option>
            ))}
          </select>
        )}
      </div>
      <div className="grid grid-cols-3 px-3 h-6 items-center text-[#71757a]">
        <span>Price({meta?.quote || "USDT"})</span>
        <span className="text-right">Qty({meta?.base || ""})</span>
        <span className="text-right">Total({meta?.base || ""})</span>
      </div>

      {!book ? (
        <div className="flex items-center justify-center text-[#71757a]" style={{ height: (rowsPerSide * 2 + 1) * ROW + 16 }}>
          {status === "offline" ? "Market data service is offline" : "Loading order book…"}
        </div>
      ) : (
        <>
          {view !== "bids" && <Side levels={asks} side="ask" rows={rows} vd={vd} maxCum={maxCum} onPick={onPick} />}
          <div className="flex items-center justify-between px-3 h-9">
            <span className={`text-base font-semibold ${dir > 0 ? "text-[#20b26c]" : dir < 0 ? "text-[#ef454a]" : "text-[#eaecef]"}`}>
              {withCommas(last)}
              {dir !== 0 && <span className="ml-1 text-sm">{dir > 0 ? "↑" : "↓"}</span>}
            </span>
            {ticker?.markPrice && (
              <span className="text-[#adb1b8] underline decoration-dotted underline-offset-2" title="Mark price">
                {withCommas(ticker.markPrice)}
              </span>
            )}
          </div>
          {view !== "asks" && <Side levels={bids} side="bid" rows={rows} vd={vd} maxCum={maxCum} onPick={onPick} />}
        </>
      )}

      <div className="flex items-center gap-2 px-3 h-7">
        <span className="text-[#20b26c]">B {ratio}%</span>
        <div className="flex-1 flex h-1 rounded overflow-hidden bg-[#ef454a]">
          <div className="bg-[#20b26c]" style={{ width: `${ratio}%` }} />
        </div>
        <span className="text-[#ef454a]">{100 - ratio}% S</span>
      </div>
    </div>
  );
};

export default OrderBook;
