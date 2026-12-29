import { useEffect, useState } from "react";
import { STREAMS } from "@/lib/chartMarket";

// Live last prices and 24 h changes of several USDT perpetuals (e.g. ["BTCUSDT", "ETHUSDT"]) over one public
// ticker stream: { BTCUSDT: { price, change, dir, at } }, dir the last move (1 up, -1 down) and at its time (ms).
// Updates are passed on at most every 300 ms; the stream reconnects after a drop.

const THROTTLE_MS = 300;
const PING_MS = 20000;

export default function useLiveTickers(symbols) {
  const key = symbols.join(",");
  const [tickers, setTickers] = useState({});

  useEffect(() => {
    if (!key) return undefined;
    const list = key.split(",");
    let alive = true;
    let ws = null;
    let ping = 0;
    let flush = 0;
    let retry = 0;
    let backoff = 1000;
    const latest = {};

    const publish = () => {
      flush = 0;
      if (alive) setTickers({ ...latest });
    };

    const connect = () => {
      if (!alive) return;
      ws = new WebSocket(STREAMS.linear);
      ws.onopen = () => {
        backoff = 1000;
        ws.send(JSON.stringify({ op: "subscribe", args: list.map((s) => `tickers.${s}`) }));
        ping = setInterval(() => ws.readyState === 1 && ws.send(JSON.stringify({ op: "ping" })), PING_MS);
      };
      ws.onmessage = (e) => {
        let msg;
        try {
          msg = JSON.parse(e.data);
        } catch {
          return;
        }
        if (!msg || typeof msg.topic !== "string" || !msg.topic.startsWith("tickers.") || !msg.data) return;
        const sym = msg.topic.slice(8);
        const d = msg.data; // deltas carry only the fields that changed
        const prev = latest[sym] || {};
        const next = { ...prev };
        const p = Number(d.lastPrice);
        if (d.lastPrice !== undefined && p > 0) {
          const dir = prev.price ? Math.sign(p - prev.price) : 0;
          if (dir) {
            next.dir = dir;
            next.at = Date.now();
          }
          next.price = p;
        }
        const c = Number(d.price24hPcnt);
        if (d.price24hPcnt !== undefined && Number.isFinite(c)) next.change = c * 100;
        latest[sym] = next;
        if (!flush) flush = setTimeout(publish, THROTTLE_MS);
      };
      ws.onclose = () => {
        clearInterval(ping);
        if (!alive) return;
        retry = setTimeout(connect, backoff);
        backoff = Math.min(backoff * 2, 30000);
      };
      ws.onerror = () => ws.close();
    };

    connect();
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
  }, [key]);

  return tickers;
}
