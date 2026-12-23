// The MarketData service (Go, ../MarketData): live order books, trades and tickers, and number formatting
// shared by the trade screen's panels.

export const MARKETDATA_URL = (import.meta.env.VITE_MARKETDATA_URL || "http://localhost:8095").replace(/\/+$/, "");

export const streamUrl = ({ category, symbol, net }, group = 1) =>
  `${MARKETDATA_URL}/v1/stream?${new URLSearchParams({
    category,
    symbol,
    group: String(group),
    ...(net === "testnet" ? { net } : {}),
  })}`;

// "45386.40" → "45,386.40", keeping the decimals as sent.
export const withCommas = (s) => {
  if (s === null || s === undefined || s === "") return "--";
  const [i, f] = String(s).split(".");
  return i.replace(/\B(?=(\d{3})+(?!\d))/g, ",") + (f !== undefined ? `.${f}` : "");
};

// A number with exactly d decimals and separators.
export const fmtNum = (n, d = 2) => {
  const v = Number(n);
  if (!Number.isFinite(v)) return "--";
  return v.toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
};

// Large amounts shortened the way exchange tickers show them: 1.23B, 45.60M, 7.89K.
export const fmtCompact = (n, d = 2) => {
  const v = Number(n);
  if (!Number.isFinite(v)) return "--";
  const a = Math.abs(v);
  if (a >= 1e9) return `${(v / 1e9).toFixed(d)}B`;
  if (a >= 1e6) return `${(v / 1e6).toFixed(d)}M`;
  if (a >= 1e4) return `${(v / 1e3).toFixed(d)}K`;
  return fmtNum(v, d);
};

// A size with the market's size decimals, shortened once it is long.
export const fmtSize = (n, vd) => (Math.abs(Number(n)) >= 1e6 ? fmtCompact(n) : fmtNum(n, vd));

// The book's price steps: the tick times 1, 2, 5, 10, 50 and 100, labelled like "0.1", "0.5", "10".
export function priceSteps(tickSize, pd) {
  const tick = Math.round(Number(tickSize) * 10 ** pd);
  if (!tick) return [];
  return [1, 2, 5, 10, 50, 100].map((mult) => {
    let label = ((tick * mult) / 10 ** pd).toFixed(pd);
    if (label.includes(".")) label = label.replace(/0+$/, "").replace(/\.$/, "");
    return { mult, label };
  });
}

// Round a quantity down to the market's size decimals (never more than the user has or can afford).
export const floorTo = (n, d) => {
  const f = 10 ** d;
  return Math.floor(Number(n) * f + 1e-9) / f;
};

// The last trade price and its tick direction (1 up, -1 down, 0 unknown), from the newest trades; the
// ticker's last price until a trade arrives.
export function lastPrice({ trades, ticker }) {
  if (!trades?.length) return { price: ticker?.lastPrice ?? null, dir: 0 };
  const p0 = Number(trades[0].p);
  const before = trades.find((t) => Number(t.p) !== p0);
  return { price: trades[0].p, dir: before ? Math.sign(p0 - Number(before.p)) : 0 };
}

// A USD price with more decimals the smaller it is: 45,123.45 · 1.2345 · 0.000012.
export const fmtUsd = (v) => {
  const n = Number(v);
  if (!Number.isFinite(n)) return "--";
  const d = n >= 1000 ? 2 : n >= 1 ? 4 : n >= 0.01 ? 5 : 8;
  return n.toLocaleString("en-US", { minimumFractionDigits: Math.min(d, 2), maximumFractionDigits: d });
};
