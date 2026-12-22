import { useEffect, useState } from "react";
import { STREAMS, baseOf, findMarket } from "@/lib/chartMarket";

// The live last price and 24 h change of a coin's market (the one its CoinChart shows), from the exchange's
// public ticker stream. Returns { market, price, change } — market undefined while looking it up, null when the
// coin has no USDT market (then price and change stay null and the caller shows its own figures).
// Updates are passed on at most every 250 ms; the stream reconnects after a drop.

const THROTTLE_MS = 250;
const PING_MS = 20000;

export default function useLivePrice(symbol) {
  const base = baseOf(symbol);
  const [live, setLive] = useState({ base: null, market: undefined, price: null, change: null });

  useEffect(() => {
    if (!base) return undefined;
    let alive = true;
    let ws = null;
    let ping = 0;
    let flush = 0;
    let retry = 0;
    let backoff = 1000;
    let latest = { price: null, change: null };
    setLive({ base, market: undefined, price: null, change: null });

    const publish = () => {
      flush = 0;
      if (alive) setLive((s) => ({ ...s, base, price: latest.price, change: latest.change }));
    };

    const connect = (market) => {
      if (!alive) return;
      ws = new WebSocket(STREAMS[market.category]);
      ws.onopen = () => {
        backoff = 1000;
        ws.send(JSON.stringify({ op: "subscribe", args: [`tickers.${market.symbol}`] }));
        ping = setInterval(() => ws.readyState === 1 && ws.send(JSON.stringify({ op: "ping" })), PING_MS);
      };
      ws.onmessage = (e) => {
        let msg;
        try {
          msg = JSON.parse(e.data);
        } catch {
          return;
        }
        const d = msg && msg.topic === `tickers.${market.symbol}` ? msg.data : null;
        if (!d) return;
        // perpetual deltas carry only the fields that changed
        const p = Number(d.lastPrice);
        const c = Number(d.price24hPcnt);
        if (d.lastPrice !== undefined && p > 0) latest = { ...latest, price: p };
        if (d.price24hPcnt !== undefined && Number.isFinite(c)) latest = { ...latest, change: c * 100 };
        if (!flush) flush = setTimeout(publish, THROTTLE_MS);
      };
      ws.onclose = () => {
        clearInterval(ping);
        if (!alive) return;
        retry = setTimeout(() => connect(market), backoff);
        backoff = Math.min(backoff * 2, 30000);
      };
      ws.onerror = () => ws.close();
    };

    findMarket(base)
      .then((market) => {
        if (!alive) return;
        setLive({ base, market, price: null, change: null });
        if (market) connect(market);
      })
      .catch(() => alive && setLive({ base, market: null, price: null, change: null }));

    return () => {
      alive = false;
      clearTimeout(flush);
      clearTimeout(retry);
      clearInterval(ping);
      if (ws) {
        ws.onclose = null;
        ws.close();
      }
    };
  }, [base]);

  return live.base === base ? live : { base, market: undefined, price: null, change: null };
}
