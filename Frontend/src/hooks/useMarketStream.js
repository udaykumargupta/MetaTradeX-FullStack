import { useEffect, useState } from "react";
import { streamUrl } from "@/lib/marketData";

// One market's live data from the MarketData service: { status, meta, book, trades, ticker }.
//   status — connecting | live | reconnecting | offline (the service is down or refused the market)
//   book   — { bids, asks: [[price, size]] best first, grouped in `group` ticks; bestBid, bestAsk, step }
//   trades — newest first, up to 60 { i, p, q, s: Buy | Sell, t }
//   ticker — the 24 h ticker (lastPrice, price24hPcnt, highPrice24h, markPrice, fundingRate, …)
// A new grouping keeps showing the old book until the regrouped one arrives.

const empty = (key) => ({ key, status: "connecting", error: null, meta: null, book: null, trades: [], ticker: null });

export default function useMarketStream(market, group = 1) {
  const category = market?.category;
  const symbol = market?.symbol;
  const net = market?.net === "testnet" ? "testnet" : "live";
  const key = category && symbol ? `${net}:${category}:${symbol}` : null;
  const [state, setState] = useState(() => empty(key));

  useEffect(() => {
    if (!key) return undefined;
    setState((s) => (s.key === key ? { ...s, status: "connecting" } : empty(key)));
    const es = new EventSource(streamUrl({ category, symbol, net }, group));
    const on = (name, apply) =>
      es.addEventListener(name, (e) => {
        let data;
        try {
          data = JSON.parse(e.data);
        } catch {
          return;
        }
        setState((s) => (s.key === key ? apply(s, data) : s));
      });
    on("meta", (s, meta) => ({ ...s, meta }));
    on("status", (s, st) => ({ ...s, status: st.state, error: st.error || null }));
    on("book", (s, book) => ({ ...s, book }));
    on("trades", (s, d) => ({ ...s, trades: d.reset ? d.list : [...d.list, ...s.trades].slice(0, 60) }));
    on("ticker", (s, ticker) => ({ ...s, ticker }));
    es.onerror = () =>
      setState((s) =>
        s.key === key ? { ...s, status: es.readyState === EventSource.CLOSED ? "offline" : "reconnecting" } : s
      );
    return () => es.close();
  }, [key, category, symbol, group]);

  return state.key === key ? state : empty(key);
}
