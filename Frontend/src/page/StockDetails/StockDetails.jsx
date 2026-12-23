import { memo, useEffect, useState } from "react";
import { useDispatch, useSelector } from "react-redux";
import { useParams } from "react-router-dom";
import CoinChart from "@/components/CoinChart";
import TickerBar from "@/components/trade/TickerBar";
import OrderBook from "@/components/trade/OrderBook";
import RecentTrades from "@/components/trade/RecentTrades";
import OrderPanel from "@/components/trade/OrderPanel";
import CoinOrders from "@/components/trade/CoinOrders";
import useMarketStream from "@/hooks/useMarketStream";
import { baseOf, findMarket } from "@/lib/chartMarket";
import { fetchCoinDetails } from "@/State/Coin/Action";
import { addItemToWatchlist, getUserWatchlist } from "@/State/Watchlist/Action";
import { existInWatchlist } from "@/utils/existInWatchlist";
import useLoginGate from "@/hooks/useLoginGate";
import { saveAccount, savedAccount, testnetApi } from "@/lib/testnet";

// The coin's trade screen: the market header, the chart, the live order book and trades (from the MarketData
// service), the order form and, below, the user's orders in the coin. A coin with no exchange market keeps
// the CoinGecko chart and price and has no book. With the Bybit testnet account chosen (and its key connected),
// the chart, book, trades and orders all follow the testnet market instead, since that is where orders fill.

const Chart = memo(CoinChart); // the book ticks 10 times a second; the chart's frames need not re-render
const CHART_HEIGHT = 600;
const PANELS = [
  ["book", "Order Book"],
  ["trades", "Recent Trades"],
];

const StockDetails = () => {
  const { coin, watchlist } = useSelector((store) => store);
  const dispatch = useDispatch();
  const { id } = useParams();
  const { signedIn, gate } = useLoginGate();
  const [account, setAccount] = useState(savedAccount);
  const [testnet, setTestnet] = useState(null); // the key's status, null until known
  const [placed, setPlaced] = useState(0); // bumped after a testnet order: the lists below refresh
  const net = signedIn && account === "testnet" && testnet?.connected ? "testnet" : "live";
  const details = coin.coinDetails?.id === id ? coin.coinDetails : null; // the details are this coin's
  const symbol = details?.symbol || null;
  const base = baseOf(symbol);

  const [market, setMarket] = useState({ key: null, value: undefined }); // value: undefined = looking it up
  const [group, setGroup] = useState(1);
  const [panel, setPanel] = useState("book");
  const marketKey = base ? `${net}:${base}` : null;
  const m = market.key === marketKey ? market.value : undefined;
  const stream = useMarketStream(m || null, group);

  useEffect(() => {
    dispatch(fetchCoinDetails({ coinId: id, jwt: localStorage.getItem("jwt") }));
  }, [id]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (signedIn) dispatch(getUserWatchlist(localStorage.getItem("jwt")));
    if (!signedIn) {
      setTestnet(null);
      return;
    }
    testnetApi
      .status()
      .then(setTestnet)
      .catch(() => setTestnet({ connected: false }));
  }, [signedIn]); // eslint-disable-line react-hooks/exhaustive-deps

  const chooseAccount = (a) => {
    saveAccount(a);
    setAccount(a);
  };

  useEffect(() => {
    if (!marketKey) return undefined;
    let live = true;
    setGroup(1);
    findMarket(base, net)
      .then((value) => live && setMarket({ key: marketKey, value }))
      .catch(() => live && setMarket({ key: marketKey, value: null }));
    return () => {
      live = false;
    };
  }, [marketKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const toggleWatch = gate(() =>
    dispatch(addItemToWatchlist({ coinId: details?.id, jwt: localStorage.getItem("jwt") }))
  );

  const hasBook = m !== null;
  return (
    <div className="min-h-[calc(100vh-4rem)] bg-[#0b0b0f] p-1 flex flex-col gap-1">
      <TickerBar
        coin={details}
        market={m}
        stream={stream}
        watched={signedIn && details ? existInWatchlist(watchlist.items, details) : false}
        onToggleWatch={toggleWatch}
      />

      <div
        className={`grid gap-1 grid-cols-1 md:grid-cols-2 ${
          hasBook ? "xl:grid-cols-[minmax(0,1fr)_300px_300px]" : "xl:grid-cols-[minmax(0,1fr)_300px]"
        }`}
      >
        <div className={hasBook ? "md:col-span-2 xl:col-span-1" : "md:col-span-1"}>
          <Chart coinId={id} symbol={symbol} height={CHART_HEIGHT} net={net} />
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
              <OrderBook stream={stream} group={group} onGroup={setGroup} />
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
            testnetConnected={Boolean(testnet?.connected)}
            onPlaced={() => setPlaced((n) => n + 1)}
          />
        </div>
      </div>

      <CoinOrders coin={details} vd={stream.meta?.sizeDecimals ?? m?.vd ?? 6} market={net === "testnet" ? m : undefined} placed={placed} />
    </div>
  );
};

export default StockDetails;
