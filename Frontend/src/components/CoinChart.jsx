import { useEffect, useState } from "react";
import StockChart from "@/page/home/StockChart";

// The coin's live chart: the chart pages in public/charts (synced from the TradeEyeShot extension, see
// scripts/sync-charts.sh) on the exchange's USDT market of the coin. Three views, the chosen one remembered:
//   Standard  — a simple chart (std.html): intervals, last / mark price, area or candles, change, range, volume
//   TradeView — the full chart (pro.html): drawing tools, indicators, formulas, templates, bar replay, go to date
//   Depth     — the order book's depth chart (depth.html)
// A coin with no USDT market there keeps the CoinGecko chart (StockChart). Without a symbol yet (the coin's
// details still loading) the frame waits empty.

const API = "https://api.bybit.com/v5/market/instruments-info";
const VIEWS = [
  ["standard", "Standard"],
  ["tradeview", "TradeView"],
  ["depth", "Depth"],
];
const VIEW_KEY = "mtx-charts:view";
const markets = new Map(); // BASE → Promise<market | null>

// Decimals of a step such as "0.10" or "0.001" (1 → 0).
const decimalsOf = (step) => {
  const s = String(step || "");
  const i = s.indexOf(".");
  return i < 0 ? 0 : s.length - i - 1;
};

async function instrument(category, symbol) {
  const res = await fetch(`${API}?category=${category}&symbol=${symbol}`);
  if (!res.ok) throw new Error(`market data ${res.status}`);
  const json = await res.json();
  const it = json && json.retCode === 0 && json.result && json.result.list && json.result.list[0];
  return it && it.status === "Trading" ? it : null;
}

// The coin's USDT perpetual, else its USDT spot market, else null.
function findMarket(base) {
  if (!markets.has(base)) {
    const symbol = `${base}USDT`;
    const p = (async () => {
      const lin = await instrument("linear", symbol);
      if (lin) {
        return { symbol, category: "linear", base, quote: "USDT", tick: lin.priceFilter.tickSize,
          pd: Number(lin.priceScale) || decimalsOf(lin.priceFilter.tickSize), vd: decimalsOf(lin.lotSizeFilter.qtyStep) };
      }
      const spot = await instrument("spot", symbol);
      if (spot) {
        return { symbol, category: "spot", base, quote: "USDT", tick: spot.priceFilter.tickSize,
          pd: decimalsOf(spot.priceFilter.tickSize), vd: decimalsOf(spot.lotSizeFilter.basePrecision) };
      }
      return null;
    })();
    p.catch(() => markets.delete(base)); // a network error is retried on the next look-up
    markets.set(base, p);
  }
  return markets.get(base);
}

function pageSrc(view, m) {
  const q = new URLSearchParams({ symbol: m.symbol, category: m.category, pd: String(m.pd), vd: String(m.vd) });
  if (view === "depth") {
    q.set("base", m.base);
    q.set("quote", m.quote);
    return `/charts/depth.html?${q}`;
  }
  q.set("ts", m.tick);
  return `/charts/${view === "standard" ? "std" : "pro"}.html?${q}`;
}

const savedView = () => {
  const v = localStorage.getItem(VIEW_KEY);
  return VIEWS.some(([id]) => id === v) ? v : "tradeview";
};

const CoinChart = ({ coinId, symbol, height = 560 }) => {
  const base = String(symbol || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  const [state, setState] = useState({ base: null, market: undefined }); // undefined = looking it up
  const [view, setView] = useState(savedView);
  const [opened, setOpened] = useState(() => new Set([savedView()])); // views loaded so far (kept for instant switching)

  useEffect(() => {
    if (!base) return undefined;
    let live = true;
    setState({ base, market: undefined });
    setOpened(new Set([view]));
    findMarket(base)
      .then((market) => live && setState({ base, market }))
      .catch(() => live && setState({ base, market: null }));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- a new coin starts with only the chosen view loaded
  }, [base]);

  const choose = (id) => {
    setView(id);
    setOpened((s) => new Set(s).add(id));
    localStorage.setItem(VIEW_KEY, id);
  };

  if (base && state.base === base && state.market === null) return <StockChart coinId={coinId} />;

  const m = base && state.base === base ? state.market : undefined;
  return (
    <div className="rounded-lg border border-gray-800 bg-[#101014] overflow-hidden">
      <div className="flex items-center justify-between px-4 h-10 border-b border-gray-800">
        <span className="text-xs text-gray-400">
          {m ? `${m.symbol} ${m.category === "linear" ? "Perpetual" : "Spot"}` : base ? `Finding ${base}…` : "Loading…"}
        </span>
        <div className="flex gap-4" role="tablist" aria-label="Chart view">
          {VIEWS.map(([id, label]) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={view === id}
              onClick={() => choose(id)}
              className={`text-xs font-medium ${view === id ? "text-[#ff9c2f]" : "text-gray-500 hover:text-gray-200"}`}
            >
              {label}
            </button>
          ))}
        </div>
      </div>
      <div className="relative" style={{ height }}>
        {m &&
          VIEWS.filter(([id]) => opened.has(id)).map(([id, label]) => (
            <iframe
              key={`${m.symbol}:${m.category}:${id}`}
              title={`${m.symbol} ${label} chart`}
              src={pageSrc(id, m)}
              allow="fullscreen; clipboard-write"
              className="absolute inset-0 h-full w-full border-0"
              style={{ visibility: view === id ? "visible" : "hidden" }}
            />
          ))}
      </div>
    </div>
  );
};

export default CoinChart;
