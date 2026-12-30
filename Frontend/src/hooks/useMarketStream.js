import { useEffect, useRef, useState } from "react";
import { MarketFeed } from "@/lib/bybitStream";

// One market's live data, straight from the exchange's public WebSocket stream: { status, error, meta, book,
// trades, ticker }.
//   status — connecting | live | reconnecting | offline (the exchange can't be reached or refused the market)
//   book   — { bids, asks: [[price, size]] best first, grouped in `group` ticks; bestBid, bestAsk, step }
//   trades — newest first, up to 60 { i, p, q, s: Buy | Sell, t }
//   ticker — the 24 h ticker (lastPrice, price24hPcnt, highPrice24h, markPrice, fundingRate, …)
// market is a lib/chartMarket findMarket result ({ category, symbol, net, tick, qtyStep, base, quote }); its
// rules are used as the meta, else they are looked up. A new grouping regroups the current book at once,
// without reconnecting.

const empty = (key) => ({ key, status: "connecting", error: null, meta: null, book: null, trades: [], ticker: null });

export default function useMarketStream(market, group = 1) {
  const category = market?.category;
  const symbol = market?.symbol;
  const net = market?.net === "testnet" ? "testnet" : "live";
  const tick = market?.tick;
  const qtyStep = market?.qtyStep;
  const base = market?.base;
  const quote = market?.quote;
  const key = category && symbol ? `${net}:${category}:${symbol}` : null;
  const [state, setState] = useState(() => empty(key));
  const feedRef = useRef(null);
  const groupRef = useRef(group);

  // declared before the connection effect, so a new connection starts with the current step
  useEffect(() => {
    groupRef.current = group;
    if (feedRef.current) feedRef.current.setGroup(group);
  }, [group]);

  useEffect(() => {
    if (!key) return undefined;
    setState((s) => (s.key === key ? { ...s, status: "connecting", error: null } : empty(key)));
    const feed = new MarketFeed({
      category,
      symbol,
      net,
      market: { category, symbol, tick, qtyStep, base, quote },
      group: groupRef.current,
      onUpdate: (patch) => setState((s) => (s.key === key ? { ...s, ...patch } : s)),
    });
    feedRef.current = feed;
    feed.start();
    return () => {
      feed.stop();
      if (feedRef.current === feed) feedRef.current = null;
    };
  }, [key, category, symbol, net, tick, qtyStep, base, quote]);

  return state.key === key ? state : empty(key);
}
