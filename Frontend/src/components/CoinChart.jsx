import { useEffect, useState } from "react";
import StockChart from "@/page/home/StockChart";
import { baseOf, findMarket } from "@/lib/chartMarket";

// The coin's live chart: the chart pages in public/charts (synced from the TradeEyeShot extension, see
// scripts/sync-charts.sh) on the exchange's USDT market of the coin. Three views, the chosen one remembered:
//   Standard  — a simple chart (std.html): intervals, last / mark price, area or candles, change, range, volume
//   TradeView — the full chart (pro.html): drawing tools, indicators, formulas, templates, bar replay, go to date
//   Depth     — the order book's depth chart (depth.html)
// A coin with no USDT market there keeps the CoinGecko chart (StockChart). Without a symbol yet (the coin's
// details still loading) the frame waits empty. net "testnet" charts the exchange's test network (testnet prices).

const VIEWS = [
  ["standard", "Standard"],
  ["tradeview", "TradeView"],
  ["depth", "Depth"],
];
const VIEW_KEY = "mtx-charts:view";

function pageSrc(view, m) {
  const q = new URLSearchParams({ symbol: m.symbol, category: m.category, pd: String(m.pd), vd: String(m.vd) });
  if (m.net === "testnet") q.set("net", "testnet");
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

const CoinChart = ({ coinId, symbol, height = 560, net = "live" }) => {
  const base = baseOf(symbol);
  const [state, setState] = useState({ base: null, market: undefined }); // undefined = looking it up
  const [view, setView] = useState(savedView);
  const [opened, setOpened] = useState(() => new Set([savedView()])); // views loaded so far (kept for instant switching)

  useEffect(() => {
    if (!base) return undefined;
    let live = true;
    setState({ base, market: undefined });
    setOpened(new Set([view]));
    findMarket(base, net)
      .then((market) => live && setState({ base, market }))
      .catch(() => live && setState({ base, market: null }));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- a new coin starts with only the chosen view loaded
  }, [base, net]);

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
          {m
            ? `${m.symbol} ${m.category === "linear" ? "Perpetual" : "Spot"}${m.net === "testnet" ? " · Testnet" : ""}`
            : base
              ? `Finding ${base}…`
              : "Loading…"}
        </span>
        <div className="flex gap-4" role="tablist" aria-label="Chart view">
          {VIEWS.map(([id, label]) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={view === id}
              onClick={() => choose(id)}
              className={`text-xs font-medium ${view === id ? "text-[#dc2626]" : "text-gray-500 hover:text-gray-200"}`}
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
              key={`${m.net}:${m.symbol}:${m.category}:${id}`}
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
