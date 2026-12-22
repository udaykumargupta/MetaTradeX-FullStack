import { memo, useEffect, useState } from "react";
import { useDispatch, useSelector } from "react-redux";
import { useParams } from "react-router-dom";
import CoinChart from "@/components/CoinChart";
import TickerBar from "@/components/trade/TickerBar";
import OrderBook from "@/components/trade/OrderBook";
import RecentTrades from "@/components/trade/RecentTrades";
import OrderPanel from "@/components/trade/OrderPanel";
import CoinOrders from "@/components/trade/CoinOrders";
import MarketList from "@/components/trade/MarketList";
import useMarketStream from "@/hooks/useMarketStream";
import { baseOf, findMarket } from "@/lib/chartMarket";
import { fetchCoinDetails } from "@/State/Coin/Action";
import { addItemToWatchlist, getUserWatchlist } from "@/State/Watchlist/Action";
import { existInWatchlist } from "@/utils/existInWatchlist";

// The coin's trade screen: the market header, the chart, the live order book and trades (from the MarketData
// service), the order form and, below, the user's orders in the coin. A coin with no exchange market keeps
// the CoinGecko chart and price and has no book.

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
  const details = coin.coinDetails?.id === id ? coin.coinDetails : null; // the details are this coin's
  const symbol = details?.symbol || null;
  const base = baseOf(symbol);

  const [market, setMarket] = useState({ base: null, value: undefined }); // value: undefined = looking it up
  const [group, setGroup] = useState(1);
  const [panel, setPanel] = useState("book");
  const m = market.base === base ? market.value : undefined;
  const stream = useMarketStream(m || null, group);

  useEffect(() => {
    dispatch(fetchCoinDetails({ coinId: id, jwt: localStorage.getItem("jwt") }));
    dispatch(getUserWatchlist(localStorage.getItem("jwt")));
  }, [id]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!base) return undefined;
    let live = true;
    setGroup(1);
    findMarket(base)
      .then((value) => live && setMarket({ base, value }))
      .catch(() => live && setMarket({ base, value: null }));
    return () => {
      live = false;
    };
  }, [base]);

  const toggleWatch = () =>
    dispatch(addItemToWatchlist({ coinId: details?.id, jwt: localStorage.getItem("jwt") }));

  const hasBook = m !== null;
  return (
    <div className="min-h-[calc(100vh-4rem)] bg-[#0b0b0f] p-1 flex flex-col gap-1">
      <TickerBar
        coin={details}
        market={m}
        stream={stream}
        watched={details ? existInWatchlist(watchlist.items, details) : false}
        onToggleWatch={toggleWatch}
      />

      <div
        className={`grid gap-1 grid-cols-1 md:grid-cols-2 ${
          hasBook
            ? "xl:grid-cols-[minmax(0,1fr)_300px_300px] min-[1440px]:grid-cols-[250px_minmax(0,1fr)_300px_300px]"
            : "xl:grid-cols-[minmax(0,1fr)_300px] min-[1440px]:grid-cols-[250px_minmax(0,1fr)_300px]"
        }`}
      >
        {/* the coin list beside the chart where there is room; elsewhere it drops down from the header */}
        <MarketList
          currentId={id}
          className="hidden min-[1440px]:flex rounded-md overflow-hidden"
          style={{ height: CHART_HEIGHT + 42 }}
        />
        <div className={hasBook ? "md:col-span-2 xl:col-span-1" : "md:col-span-1"}>
          <Chart coinId={id} symbol={symbol} height={CHART_HEIGHT} />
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
                      ? "text-[#eaecef] border-[#f7a600]"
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
          <OrderPanel coin={details} market={m} stream={stream} />
        </div>
      </div>

      <CoinOrders coin={details} vd={stream.meta?.sizeDecimals ?? m?.vd ?? 6} />
    </div>
  );
};

export default StockDetails;
