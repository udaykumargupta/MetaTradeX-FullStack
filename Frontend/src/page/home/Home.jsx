import { useEffect, useMemo, useState } from "react";
import { useDispatch, useSelector } from "react-redux";
import { useNavigate } from "react-router-dom";
import { Cross1Icon, MagnifyingGlassIcon } from "@radix-ui/react-icons";
import { MessageCircle } from "lucide-react";
import AssetTable from "./AssetTable";
import { fmtUsd as usd } from "@/lib/marketData";
import MarketOverview from "./MarketOverview";
import Hero from "./Hero";
import Features from "./Features";
import Footer from "@/components/Footer";
import useExchangeListings from "@/lib/listings";
import useLoginGate from "@/hooks/useLoginGate";
import CoinChart from "@/components/CoinChart";
import useLivePrice from "@/hooks/useLivePrice";
import { formatPrice } from "@/lib/chartMarket";
import { getCoinList, getTop50CoinList } from "@/State/Coin/Action";
import { fetchCoinDetails } from "@/State/Chatbot/Action";

// The home page: the hero (what MetaTradeX is, the way in, the market at a glance and live prices), overview
// cards, the markets table (tabs, a Spot / Futures filter, search, sortable columns, 7-day sparklines, pages)
// beside the selected coin's live chart, what MetaTradeX offers, demo trading, the FAQ and the footer, plus the
// crypto chat assistant.

const ITEMS_PER_PAGE = 10;
const TABS = [
  ["all", "All"],
  ["Top50", "Top 50"],
  ["TopGainers", "Top Gainers"],
  ["TopLosers", "Top Losers"],
];

const MARKETS = [
  ["all", "All"],
  ["spot", "Spot"],
  ["linear", "Futures"],
];

const byChange = (list, dir) =>
  [...list].sort((a, b) => dir * (b.price_change_percentage_24h - a.price_change_percentage_24h));

// The page buttons to show: all of a few pages, else the first, the last and the current one's neighbours.
const pageList = (page, total) => {
  if (total <= 7) return Array.from({ length: total }, (_, i) => i + 1);
  const lo = Math.max(2, page - 1);
  const hi = Math.min(total - 1, page + 1);
  return [1, ...(lo > 2 ? ["gap-lo"] : []), ...Array.from({ length: hi - lo + 1 }, (_, i) => lo + i), ...(hi < total - 1 ? ["gap-hi"] : []), total];
};

const Home = () => {
  const dispatch = useDispatch();
  const navigate = useNavigate();
  const { coin } = useSelector((store) => store);
  const chatResponse = useSelector((store) => store.chatbox.response);

  const { signedIn } = useLoginGate();
  const listings = useExchangeListings();
  const [category, setCategory] = useState("all");
  const [market, setMarket] = useState("all");
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState({ key: null, dir: "desc" });
  const [currentPage, setCurrentPage] = useState(1);
  const [selectedCoinId, setSelectedCoinId] = useState("bitcoin");

  const [isBotRelease, setIsBotRelease] = useState(false);
  const [inputValue, setInputValue] = useState("");
  const [chatHistory, setChatHistory] = useState([]);

  useEffect(() => {
    dispatch(getCoinList(1));
    dispatch(getTop50CoinList());
  }, [dispatch]);

  useEffect(() => {
    if (chatResponse) setChatHistory((h) => [...h, { sender: "bot", message: chatResponse.message }]);
  }, [chatResponse]);

  const list = useMemo(() => {
    let rows =
      category === "Top50"
        ? coin.top50
        : category === "TopGainers"
          ? byChange(coin.coinList, 1)
          : category === "TopLosers"
            ? byChange(coin.coinList, -1)
            : coin.coinList;
    if (market !== "all" && listings) rows = rows.filter((c) => listings[market].has(c.symbol?.toUpperCase()));
    const q = query.trim().toLowerCase();
    if (q) rows = rows.filter((c) => c.name?.toLowerCase().includes(q) || c.symbol?.toLowerCase().includes(q));
    if (sort.key) {
      const d = sort.dir === "asc" ? 1 : -1;
      rows = [...rows].sort((a, b) => d * ((Number(a[sort.key]) || 0) - (Number(b[sort.key]) || 0)));
    }
    return rows;
  }, [category, market, listings, query, sort, coin.coinList, coin.top50]);

  const totalPages = Math.max(1, Math.ceil(list.length / ITEMS_PER_PAGE));
  const page = Math.min(currentPage, totalPages);
  const pageRows = list.slice((page - 1) * ITEMS_PER_PAGE, page * ITEMS_PER_PAGE);

  const selectedCoin =
    coin.coinList.find((c) => c.id === selectedCoinId) || coin.top50.find((c) => c.id === selectedCoinId);
  const live = useLivePrice(selectedCoin?.symbol); // the chart's market: its live price and 24 h change

  const handleCategory = (value) => {
    setCategory(value);
    setCurrentPage(1);
    const first =
      value === "TopGainers"
        ? byChange(coin.coinList, 1)[0]
        : value === "TopLosers"
          ? byChange(coin.coinList, -1)[0]
          : value === "Top50"
            ? coin.top50[0]
            : null;
    if (first) setSelectedCoinId(first.id);
  };

  // Newest sort first descending, then ascending, then back to the list's own order.
  const handleSort = (key) => {
    setCurrentPage(1);
    setSort((s) => (s.key !== key ? { key, dir: "desc" } : s.dir === "desc" ? { key, dir: "asc" } : { key: null, dir: "desc" }));
  };

  const handleKeyPress = (event) => {
    if (event.key === "Enter" && inputValue.trim()) {
      setChatHistory((h) => [...h, { sender: "user", message: inputValue }]);
      dispatch(fetchCoinDetails(inputValue));
      setInputValue("");
    }
  };

  const pct = live.market && live.change !== null ? live.change : selectedCoin?.price_change_percentage_24h;
  return (
    <div className="min-h-[calc(100vh-4rem)] bg-[#0b0b0f] p-1 flex flex-col gap-1">
      <Hero coins={coin.coinList} listings={listings} signedIn={signedIn} />

      <MarketOverview coins={coin.coinList} onSelect={setSelectedCoinId} />

      <div id="markets" className="scroll-mt-20 grid gap-1 grid-cols-1 xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
        <section className="bg-[#101014] rounded-md flex flex-col">
          <div className="flex flex-wrap items-end justify-between gap-3 px-4 pt-4">
            <div>
              <h2 className="text-[20px] font-bold text-[#eaecef]">Markets</h2>
              <p className="text-[12px] text-[#71757a]">Top 100 coins by market cap, with their exchange markets</p>
            </div>
            <div className="flex rounded-md bg-[#1e2027] p-0.5 text-[12px]" role="radiogroup" aria-label="Market type">
              {MARKETS.map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  role="radio"
                  aria-checked={market === id}
                  disabled={id !== "all" && !listings}
                  onClick={() => {
                    setMarket(id);
                    setCurrentPage(1);
                  }}
                  className={`h-7 px-3 rounded font-medium disabled:opacity-40 ${
                    market === id ? "bg-[#dc2626] text-white" : "text-[#adb1b8] hover:text-[#eaecef]"
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-3 px-4 pt-2">
            <div className="flex gap-5" role="tablist">
              {TABS.map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  role="tab"
                  aria-selected={category === id}
                  onClick={() => handleCategory(id)}
                  className={`h-9 text-[14px] font-medium border-b-2 ${
                    category === id
                      ? "text-[#eaecef] border-[#dc2626]"
                      : "text-[#71757a] border-transparent hover:text-[#eaecef]"
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
            <label className="flex items-center gap-2 h-8 w-48 px-3 rounded-full bg-[#1e2027] border border-transparent focus-within:border-[#dc2626]">
              <MagnifyingGlassIcon className="h-4 w-4 text-[#71757a] shrink-0" />
              <input
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setCurrentPage(1);
                }}
                placeholder="Search"
                aria-label="Filter coins"
                className="flex-1 min-w-0 bg-transparent text-[13px] text-[#eaecef] placeholder-[#71757a] outline-none"
              />
            </label>
          </div>

          <AssetTable
            coins={pageRows}
            selectedId={selectedCoinId}
            onSelect={setSelectedCoinId}
            sort={sort}
            onSort={handleSort}
            loading={coin.loading || coin.coinList.length === 0}
            listings={listings}
            market={market}
          />

          <div className="flex items-center justify-end gap-1 px-4 py-3 text-[13px]">
            <button
              type="button"
              aria-label="Previous page"
              disabled={page === 1}
              onClick={() => setCurrentPage(page - 1)}
              className="h-7 w-7 rounded text-[#adb1b8] hover:bg-white/5 disabled:opacity-30"
            >
              ‹
            </button>
            {pageList(page, totalPages).map((n) =>
              typeof n === "string" ? (
                <span key={n} className="px-1 text-[#5e6673]">
                  …
                </span>
              ) : (
                <button
                  key={n}
                  type="button"
                  aria-current={n === page ? "page" : undefined}
                  onClick={() => setCurrentPage(n)}
                  className={`h-7 min-w-7 px-2 rounded ${
                    n === page ? "bg-[#dc2626] text-white font-semibold" : "text-[#adb1b8] hover:bg-white/5"
                  }`}
                >
                  {n}
                </button>
              )
            )}
            <button
              type="button"
              aria-label="Next page"
              disabled={page === totalPages}
              onClick={() => setCurrentPage(page + 1)}
              className="h-7 w-7 rounded text-[#adb1b8] hover:bg-white/5 disabled:opacity-30"
            >
              ›
            </button>
          </div>
        </section>

        <section className="bg-[#101014] rounded-md xl:sticky xl:top-[4.25rem] self-start w-full">
          <div className="flex items-center justify-between gap-4 px-4 h-16">
            {selectedCoin ? (
              <div className="flex items-center gap-3 min-w-0 tabular-nums">
                <img src={selectedCoin.image} alt="" className="h-7 w-7 rounded-full" />
                <div className="flex flex-col min-w-0">
                  <span className="text-[15px] font-semibold text-[#eaecef]">
                    {selectedCoin.symbol.toUpperCase()}
                    <span className="text-[#71757a] font-normal">/USD</span>
                    <span className="ml-2 text-[12px] font-normal text-[#71757a]">{selectedCoin.name}</span>
                  </span>
                  <span className="flex items-baseline gap-2">
                    <span className="text-[18px] font-semibold text-[#eaecef]" title={live.market ? `${live.market.symbol}, live` : "CoinGecko"}>
                      {live.market && live.price !== null
                        ? `$${formatPrice(live.price, live.market.pd)}`
                        : `$${usd(selectedCoin.current_price)}`}
                    </span>
                    {Number.isFinite(Number(pct)) && (
                      <span className={`text-[13px] ${pct >= 0 ? "text-[#20b26c]" : "text-[#ef454a]"}`}>
                        {pct >= 0 ? "+" : ""}
                        {Number(pct).toFixed(2)}% <span className="text-[#71757a]">24h</span>
                      </span>
                    )}
                  </span>
                </div>
              </div>
            ) : (
              <span className="text-[#71757a] text-[13px]">Loading…</span>
            )}
            <button
              type="button"
              disabled={!selectedCoin}
              onClick={() => navigate(`/market/${selectedCoinId}`)}
              className="h-8 px-5 rounded-md bg-[#dc2626] text-[13px] font-semibold text-white hover:bg-[#ef4444] disabled:opacity-40 shrink-0"
            >
              Trade
            </button>
          </div>
          <CoinChart coinId={selectedCoinId} symbol={selectedCoin?.symbol} height={520} />
        </section>
      </div>

      <Features signedIn={signedIn} />

      <Footer />

      {/* Chat bot */}
      <section className="fixed bottom-5 right-5 z-40 flex flex-col items-end gap-2">
        {isBotRelease && (
          <div className="flex flex-col w-[20rem] md:w-[25rem] h-[70vh] rounded-lg bg-[#17181e] border border-[#2a2d35] shadow-2xl overflow-hidden">
            <div className="flex justify-between items-center px-4 h-12 border-b border-[#2a2d35]">
              <p className="text-[14px] font-semibold text-[#eaecef]">Crypto Assistant</p>
              <button
                type="button"
                aria-label="Close chat"
                onClick={() => setIsBotRelease(false)}
                className="h-8 w-8 flex items-center justify-center rounded text-[#adb1b8] hover:bg-white/5"
              >
                <Cross1Icon />
              </button>
            </div>
            <div className="flex-1 flex flex-col gap-3 overflow-y-auto px-4 py-3 text-[13px]">
              <div className="self-start max-w-[85%] rounded-lg bg-[#1e2027] px-3 py-2 text-[#eaecef]">
                <p>👋 Hi, I&apos;m your Crypto Assistant!</p>
                <p className="text-[#adb1b8]">Ask me about crypto prices, market cap, and more.</p>
              </div>
              {chatHistory.map((chat, index) => (
                <div
                  key={index}
                  className={`max-w-[85%] rounded-lg px-3 py-2 ${
                    chat.sender === "user" ? "self-end bg-[#dc2626] text-white" : "self-start bg-[#1e2027] text-[#eaecef]"
                  }`}
                >
                  {chat.message}
                </div>
              ))}
            </div>
            <div className="border-t border-[#2a2d35] p-2">
              <input
                className="w-full h-10 px-3 rounded-md bg-[#1e2027] text-[13px] text-[#eaecef] placeholder-[#71757a] outline-none focus:ring-1 focus:ring-[#dc2626]"
                placeholder="Ask about a coin and press Enter"
                onChange={(e) => setInputValue(e.target.value)}
                value={inputValue}
                onKeyDown={handleKeyPress}
              />
            </div>
          </div>
        )}
        <button
          type="button"
          onClick={() => setIsBotRelease((v) => !v)}
          className="flex items-center gap-2 h-11 px-5 rounded-full bg-[#dc2626] text-white font-semibold shadow-lg hover:bg-[#ef4444]"
        >
          <MessageCircle size={20} />
          Chat Bot
        </button>
      </section>
    </div>
  );
};

export default Home;
