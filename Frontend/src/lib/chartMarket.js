// The exchange market a coin's live chart and price use: its USDT perpetual, else its USDT spot market
// (public market data, no key). Looked up once per coin and shared by CoinChart and useLivePrice. net "testnet"
// looks it up on the exchange's test network instead (what the trade screen's testnet account trades on).

const API = {
  live: "https://api.bybit.com/v5/market/instruments-info",
  testnet: "https://api-testnet.bybit.com/v5/market/instruments-info",
};
export const STREAMS = {
  linear: "wss://stream.bybit.com/v5/public/linear",
  spot: "wss://stream.bybit.com/v5/public/spot",
};
const markets = new Map(); // "net:BASE" → Promise<market | null>

// Decimals of a step such as "0.10" or "0.001" (1 → 0).
export const decimalsOf = (step) => {
  const s = String(step || "");
  const i = s.indexOf(".");
  return i < 0 ? 0 : s.length - i - 1;
};

// "btc", "BTC" → "BTC" (letters and digits only).
export const baseOf = (symbol) => String(symbol || "").toUpperCase().replace(/[^A-Z0-9]/g, "");

async function instrument(category, symbol, net) {
  const res = await fetch(`${API[net] || API.live}?category=${category}&symbol=${symbol}`);
  if (!res.ok) throw new Error(`market data ${res.status}`);
  const json = await res.json();
  const it = json && json.retCode === 0 && json.result && json.result.list && json.result.list[0];
  return it && it.status === "Trading" ? it : null;
}

// { symbol, category, base, quote, tick, pd, vd, net } of the coin's market, or null when it has none.
export function findMarket(base, net = "live") {
  const key = `${net}:${base}`;
  if (!markets.has(key)) {
    const symbol = `${base}USDT`;
    const p = (async () => {
      const lin = await instrument("linear", symbol, net);
      if (lin) {
        return { symbol, category: "linear", base, quote: "USDT", tick: lin.priceFilter.tickSize, net,
          pd: Number(lin.priceScale) || decimalsOf(lin.priceFilter.tickSize), vd: decimalsOf(lin.lotSizeFilter.qtyStep),
          minQty: lin.lotSizeFilter.minOrderQty, qtyStep: lin.lotSizeFilter.qtyStep };
      }
      const spot = await instrument("spot", symbol, net);
      if (spot) {
        return { symbol, category: "spot", base, quote: "USDT", tick: spot.priceFilter.tickSize, net,
          pd: decimalsOf(spot.priceFilter.tickSize), vd: decimalsOf(spot.lotSizeFilter.basePrecision),
          minQty: spot.lotSizeFilter.minOrderQty, qtyStep: spot.lotSizeFilter.basePrecision };
      }
      return null;
    })();
    p.catch(() => markets.delete(key)); // a network error is retried on the next look-up
    markets.set(key, p);
  }
  return markets.get(key);
}

// A price with the market's decimals and thousands separators: 45,386.40
export const formatPrice = (price, pd) =>
  Number(price).toLocaleString("en-US", { minimumFractionDigits: pd, maximumFractionDigits: pd });
