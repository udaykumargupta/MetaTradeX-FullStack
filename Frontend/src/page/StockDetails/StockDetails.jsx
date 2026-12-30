import { memo, useEffect, useRef, useState } from "react";
import { useDispatch, useSelector } from "react-redux";
import { useParams } from "react-router-dom";
import CoinChart from "@/components/CoinChart";
import TickerBar from "@/components/trade/TickerBar";
import OrderBook from "@/components/trade/OrderBook";
import RecentTrades from "@/components/trade/RecentTrades";
import OrderPanel from "@/components/trade/OrderPanel";
import CoinOrders from "@/components/trade/CoinOrders";
import useMarketStream from "@/hooks/useMarketStream";
import { baseOf, findMarket, saveKind, savedKind } from "@/lib/chartMarket";
import { fetchCoinDetails } from "@/State/Coin/Action";
import { addItemToWatchlist, getUserWatchlist } from "@/State/Watchlist/Action";
import { existInWatchlist } from "@/utils/existInWatchlist";
import useLoginGate from "@/hooks/useLoginGate";
import { saveAccount, savedAccount } from "@/lib/testnet";
import { demoApi } from "@/lib/demo";

// The coin's trade screen: the market header with a Spot / Futures switch, the chart, the live order book and
// trades (streamed from Bybit's public feed), the order form and, below, the user's orders in the coin. A coin with no
// exchange market keeps the CoinGecko chart and price and has no book. Signed in, the order form trades with
// demo trading (play USDT at live prices, kept by the backend; never sent to an exchange) or the paper wallet.

const Chart = memo(CoinChart); // the book ticks 10 times a second; the chart's frames need not re-render
const CHART_HEIGHT = 600;
const PANELS = [
  ["book", "Order Book"],
  ["trades", "Recent Trades"],
];
const other = (kind) => (kind === "spot" ? "linear" : "spot");
const settled = (p) => p.catch(() => null);

const StockDetails = () => {
  const { coin, watchlist } = useSelector((store) => store);
  const dispatch = useDispatch();
  const { id } = useParams();
  const { signedIn, gate } = useLoginGate();
  const [account, setAccount] = useState(() => (savedAccount() === "paper" ? "paper" : "demo"));
  const [kind, setKind] = useState(savedKind);
  const [placed, setPlaced] = useState(0); // bumped after an order: the form and the lists below reload
  const details = coin.coinDetails?.id === id ? coin.coinDetails : null; // the details are this coin's
  const symbol = details?.symbol || null;
  const base = baseOf(symbol);

  // the coin's perpetual and spot markets (null: none); the chosen kind, else the other one the coin has
  const [markets, setMarkets] = useState({ base: null, linear: undefined, spot: undefined });
  const known = base && markets.base === base ? markets : null;
  const m = !known ? undefined : known[kind] || known[other(kind)] || null;
  const [group, setGroup] = useState(1);
  const [panel, setPanel] = useState("book");
  const stream = useMarketStream(m || null, group);
  // a price clicked in the order book, for the order form: { key: "category:symbol", price, n } (n always grows)
  const [picked, setPicked] = useState(null);
  const pickCount = useRef(0);
  // demo orders and resets sent from the form, shared with the lists below: their poll drops answers that overlap one
  const actions = useRef({ n: 0, busy: 0 });

  useEffect(() => {
    dispatch(fetchCoinDetails({ coinId: id, jwt: localStorage.getItem("jwt") }));
  }, [id]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (signedIn) dispatch(getUserWatchlist(localStorage.getItem("jwt")));
  }, [signedIn]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!base) return undefined;
    let live = true;
    Promise.all([settled(findMarket(base, "live", "linear")), settled(findMarket(base, "live", "spot"))]).then(
      ([linear, spot]) => live && setMarkets({ base, linear, spot })
    );
    return () => {
      live = false;
    };
  }, [base]);

  useEffect(() => {
    setGroup(1);
    setPicked(null);
  }, [m?.symbol, m?.category]);

  const pick = (price) => {
    if (!m) return;
    pickCount.current += 1;
    setPicked({ key: `${m.category}:${m.symbol}`, price, n: pickCount.current });
  };

  const chooseAccount = (a) => {
    saveAccount(a);
    setAccount(a);
  };
  const chooseKind = (k) => {
    saveKind(k);
    setKind(k);
  };

  const toggleWatch = gate(() =>
    dispatch(addItemToWatchlist({ coinId: details?.id, jwt: localStorage.getItem("jwt") }))
  );

  const hasBook = m !== null;
  const demo = account === "demo";
  const kinds = known && (known.linear || known.spot) ? { linear: Boolean(known.linear), spot: Boolean(known.spot) } : null;
  return (
    <div className="min-h-[calc(100vh-4rem)] bg-[#0b0b0f] p-1 flex flex-col gap-1">
      <TickerBar
        coin={details}
        market={m}
        stream={stream}
        watched={signedIn && details ? existInWatchlist(watchlist.items, details) : false}
        onToggleWatch={toggleWatch}
        kinds={kinds}
        onKind={chooseKind}
      />

      <div
        className={`grid gap-1 grid-cols-1 md:grid-cols-2 ${
          hasBook ? "xl:grid-cols-[minmax(0,1fr)_300px_300px]" : "xl:grid-cols-[minmax(0,1fr)_300px]"
        }`}
      >
        <div className={hasBook ? "md:col-span-2 xl:col-span-1" : "md:col-span-1"}>
          <Chart coinId={id} symbol={symbol} height={CHART_HEIGHT} kind={known ? (m ? m.category : "auto") : null} />
        </div>

        {hasBook && (
          <div className="bg-[#101014] rounded-md overflow-hidden" style={{ height: CHART_HEIGHT + 42 }}>
            <div className="flex gap-5 px-3 h-10 items-center border-b border-[#1f2128]" role="tablist">
              {PANELS.map(([pid, label]) => (
                <button
                  key={pid}
                  type="button"
                  role="tab"
                  aria-selected={panel === pid}
                  onClick={() => setPanel(pid)}
                  className={`h-full text-[13px] font-medium border-b-2 ${
                    panel === pid
                      ? "text-[#eaecef] border-[#dc2626]"
                      : "text-[#71757a] border-transparent hover:text-[#eaecef]"
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
            {panel === "book" ? (
              <OrderBook stream={stream} group={group} onGroup={setGroup} onPick={demo && signedIn ? pick : undefined} />
            ) : (
              <RecentTrades stream={stream} rows={28} />
            )}
          </div>
        )}

        <div className="bg-[#101014] rounded-md">
          <OrderPanel
            coin={details}
            market={m}
            stream={stream}
            account={account}
            onAccount={chooseAccount}
            placed={placed}
            onPlaced={() => setPlaced((n) => n + 1)}
            picked={picked}
            actions={actions}
          />
        </div>
      </div>

      <CoinOrders
        coin={details}
        vd={stream.meta?.sizeDecimals ?? m?.vd ?? 6}
        api={demo ? demoApi : null}
        market={m}
        stream={stream}
        placed={placed}
        onPlaced={() => setPlaced((n) => n + 1)}
        actions={actions}
      />
    </div>
  );
};

export default StockDetails;
