import api from "@/config/api";

// The signed-in user's demo trading account, kept by the Spring Boot backend: play USDT, market and limit orders
// (a resting limit order is filled by the backend's matcher when the live price reaches it), TP/SL on perpetual
// positions, nothing sent to an exchange. The answers have the same shape as the testnet account's (see
// lib/testnet.js), so the same order form and lists show either.

const BASE = "/api/exchange/demo";
const auth = () => ({ headers: { Authorization: `Bearer ${localStorage.getItem("jwt")}` } });
const data = (p) => p.then((r) => r.data);

export const demoApi = {
  demo: true,
  label: "Demo trading",
  balance: () => data(api.get(`${BASE}/balance`, auth())),
  positions: (symbol) => data(api.get(`${BASE}/positions`, { ...auth(), params: symbol ? { symbol } : {} })),
  orders: (category, symbol) => data(api.get(`${BASE}/orders`, { ...auth(), params: { category, symbol } })),
  // order: { category, symbol, side, qty, leverage?, orderType? ("Market" | "Limit"), price?, timeInForce?
  // ("GTC" | "PostOnly"), reduceOnly?, takeProfit?, stopLoss? }; answers with the order (Filled, New, Cancelled or
  // Rejected)
  placeOrder: (order) => data(api.post(`${BASE}/orders`, order, auth())),
  openOrders: (category, symbol) =>
    data(api.get(`${BASE}/open-orders`, { ...auth(), params: symbol ? { category, symbol } : { category } })),
  cancelOrder: (orderId) => data(api.post(`${BASE}/orders/${encodeURIComponent(orderId)}/cancel`, {}, auth())),
  cancelAll: (category, symbol) => data(api.post(`${BASE}/orders/cancel-all`, symbol ? { category, symbol } : { category }, auth())),
  // per field: null/undefined = unchanged, "" = clear, a number = set
  setTpsl: ({ symbol, takeProfit, stopLoss }) => data(api.post(`${BASE}/positions/tpsl`, { symbol, takeProfit, stopLoss }, auth())),
  reset: () => data(api.post(`${BASE}/reset`, {}, auth())),
  // Everything the lists show for one market, read at one moment (so a fill can't land between the parts):
  // { balance, positions (this symbol's linear positions, [] on spot), openOrders, orders (the history) }
  state: (category, symbol) => data(api.get(`${BASE}/state`, { ...auth(), params: { category, symbol } })),
};

export const DEMO_LEVERAGES = [1, 2, 3, 5, 10, 20, 25, 50];
export const DEMO_DEFAULT_LEVERAGE = 10;

// Is the price (a string or number) a whole multiple of the market's tick ("0.10")? Compared in integer units of
// the tick's decimals, so 48000.05 on a 0.10 tick or 48000.001 on a 0.01 tick are off the tick.
export const onTick = (price, tick) => {
  const t = String(tick || "");
  const d = t.includes(".") ? t.length - t.indexOf(".") - 1 : 0;
  const f = 10 ** d;
  const p = Number(price) * f;
  const step = Math.round(Number(t) * f);
  if (!Number.isFinite(p) || !(step > 0)) return true; // no tick known: leave it to the backend
  const units = Math.round(p);
  return Math.abs(p - units) < 1e-6 && units % step === 0;
};
export const tickMessage = (tick) => `Price must be in steps of ${tick}`;

// Is a price typed into a text field a plain number ("50000", "0.5", ".5", "-1")? "50,000", "5e3" or "abc" are not:
// they must show an error, never be read as an empty field (only an empty field means none / clear).
export const isNumberText = (s) => /^-?(\d+\.?\d*|\.\d+)$/.test(String(s ?? "").trim());
