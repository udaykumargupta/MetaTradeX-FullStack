import api from "@/config/api";

// The signed-in user's demo trading account, kept by the Spring Boot backend: play USDT, market orders filled at
// the live price, nothing sent to an exchange. The answers have the same shape as the testnet account's (see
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
  placeOrder: (order) => data(api.post(`${BASE}/orders`, order, auth())), // answers with the filled (or rejected) order
  reset: () => data(api.post(`${BASE}/reset`, {}, auth())),
};

export const DEMO_LEVERAGES = [1, 2, 3, 5, 10, 20, 25, 50];
export const DEMO_DEFAULT_LEVERAGE = 10;
