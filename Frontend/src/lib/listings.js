import { useEffect, useState } from "react";

// Which coins the exchange lists against USDT: { linear: Set<"BTC", …> (perpetual futures), spot: Set<…> }, from its
// public instruments list, looked up once per page load. The markets table filters and badges coins by it; the
// trade screen finds the same markets (BTC → BTCUSDT).

const API = "https://api.bybit.com/v5/market/instruments-info";
let listings = null; // Promise<{ linear, spot }>

async function bases(category) {
  const out = new Set();
  let cursor = "";
  for (let page = 0; page < 5; page++) {
    const res = await fetch(`${API}?category=${category}&limit=1000${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
    if (!res.ok) throw new Error(`market data ${res.status}`);
    const json = await res.json();
    if (json?.retCode !== 0) throw new Error(json?.retMsg || "market data");
    for (const it of json.result?.list || []) {
      if (it.status === "Trading" && it.quoteCoin === "USDT" && it.symbol === `${it.baseCoin}USDT`) out.add(it.baseCoin);
    }
    cursor = json.result?.nextPageCursor;
    if (!cursor) break;
  }
  return out;
}

export function exchangeListings() {
  if (!listings) {
    listings = Promise.all([bases("linear"), bases("spot")]).then(([linear, spot]) => ({ linear, spot }));
    listings.catch(() => {
      listings = null; // retried on the next look-up
    });
  }
  return listings;
}

// The listings, or null until known (or when they can't be loaded).
export default function useExchangeListings() {
  const [value, setValue] = useState(null);
  useEffect(() => {
    let live = true;
    exchangeListings()
      .then((v) => live && setValue(v))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, []);
  return value;
}
