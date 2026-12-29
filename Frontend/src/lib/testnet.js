import api from "@/config/api";

// The signed-in user's exchange testnet account, through the Spring Boot backend (which keeps the API key and
// signs the requests; the browser never sees the secret again after connecting).

const BASE = "/api/exchange/testnet";
const auth = () => ({ headers: { Authorization: `Bearer ${localStorage.getItem("jwt")}` } });
const data = (p) => p.then((r) => r.data);

export const testnetApi = {
  label: "Bybit testnet",
  status: () => data(api.get(BASE, auth())),
  connect: (apiKey, apiSecret) => data(api.put(BASE, { apiKey, apiSecret }, auth())),
  disconnect: () => data(api.delete(BASE, auth())),
  balance: () => data(api.get(`${BASE}/balance`, auth())),
  positions: (symbol) => data(api.get(`${BASE}/positions`, { ...auth(), params: symbol ? { symbol } : {} })),
  orders: (category, symbol) => data(api.get(`${BASE}/orders`, { ...auth(), params: { category, symbol } })),
  placeOrder: (order) => data(api.post(`${BASE}/orders`, order, auth())),
};

// The reason to show for a failed call: the backend's message, else a plain fallback.
export const errorText = (e) =>
  e?.response?.data?.message || (e?.response ? `Request failed (${e.response.status})` : "Can't reach the server");

// Which account the trade screen trades with: "demo" (demo trading, the default), "paper" (MetaTradeX's own
// wallet) or "testnet" (kept for the testnet page; the trade screen offers demo and paper for now).
const ACCOUNT_KEY = "mtx-account";
const ACCOUNTS = ["demo", "paper", "testnet"];
export const savedAccount = () => (ACCOUNTS.includes(localStorage.getItem(ACCOUNT_KEY)) ? localStorage.getItem(ACCOUNT_KEY) : "demo");
export const saveAccount = (a) => localStorage.setItem(ACCOUNT_KEY, ACCOUNTS.includes(a) ? a : "demo");

export const TESTNET_SITE = "https://testnet.bybit.com";
export const TESTNET_API_PAGE = "https://testnet.bybit.com/app/user/api-management";
