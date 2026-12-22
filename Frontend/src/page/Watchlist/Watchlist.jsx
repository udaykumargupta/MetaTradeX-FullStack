import { useEffect } from "react";
import { useDispatch, useSelector } from "react-redux";
import { useNavigate } from "react-router-dom";
import { StarFilledIcon } from "@radix-ui/react-icons";
import { addItemToWatchlist, getUserWatchlist } from "@/State/Watchlist/Action";
import { getCoinList } from "@/State/Coin/Action";
import { fmtCompact, fmtUsd } from "@/lib/marketData";

// The watchlist as exchange "Favorites": each starred coin with its price, 24 h change, range, volume and
// market cap (the markets list's fresher figures where it has the coin), a star to remove it and Trade.

const Watchlist = () => {
  const dispatch = useDispatch();
  const navigate = useNavigate();
  const { watchlist, coin } = useSelector((s) => s);
  const jwt = localStorage.getItem("jwt");

  useEffect(() => {
    dispatch(getUserWatchlist(jwt));
    if (coin.coinList.length === 0) dispatch(getCoinList(1));
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const byId = new Map(coin.coinList.map((c) => [c.id, c]));
  const rows = (watchlist.items || []).map((w) => ({ ...w, ...(byId.get(w.id) || {}) }));
  const head = "px-4 h-9 font-normal whitespace-nowrap";

  return (
    <div className="min-h-[calc(100vh-4rem)] bg-[#0b0b0f] p-1">
      <section className="bg-[#101014] rounded-md">
        <div className="flex items-center justify-between px-4 h-14 border-b border-[#1f2128]">
          <div className="flex items-center gap-2">
            <StarFilledIcon className="h-4 w-4 text-[#f7a600]" />
            <h1 className="text-[16px] font-semibold text-[#eaecef]">Favorites</h1>
            <span className="text-[12px] text-[#71757a]">{rows.length} coins</span>
          </div>
          <button
            type="button"
            onClick={() => navigate("/")}
            className="h-8 px-4 rounded-md bg-[#1e2027] text-[13px] text-[#eaecef] hover:bg-[#2a2d35]"
          >
            Browse markets
          </button>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-[13px] tabular-nums">
            <thead>
              <tr className="text-[12px] text-[#71757a]">
                <th className={`${head} text-left`}>Trading Pair</th>
                <th className={`${head} text-right`}>Last Price</th>
                <th className={`${head} text-right`}>24H Change %</th>
                <th className={`${head} text-right hidden lg:table-cell`}>24H High</th>
                <th className={`${head} text-right hidden lg:table-cell`}>24H Low</th>
                <th className={`${head} text-right`}>24H Volume</th>
                <th className={`${head} text-right hidden md:table-cell`}>Market Cap</th>
                <th className={`${head} text-right`}>Action</th>
              </tr>
            </thead>
            <tbody>
              {rows.length === 0 && (
                <tr>
                  <td colSpan={8} className="py-20 text-center text-[#71757a]">
                    {watchlist.loading ? (
                      "Loading favorites…"
                    ) : (
                      <>
                        No favorites yet. Star a coin on its trade screen or in the coin list to follow it here.
                      </>
                    )}
                  </td>
                </tr>
              )}
              {rows.map((c) => {
                const pct = Number(c.price_change_percentage_24h);
                return (
                  <tr
                    key={c.id}
                    onClick={() => navigate(`/market/${c.id}`)}
                    className="h-14 border-t border-[#17181e] cursor-pointer hover:bg-white/[0.03]"
                  >
                    <td className="px-4">
                      <div className="flex items-center gap-3">
                        <button
                          type="button"
                          aria-label={`Remove ${c.symbol} from favorites`}
                          title="Remove from favorites"
                          onClick={(e) => {
                            e.stopPropagation();
                            dispatch(addItemToWatchlist({ coinId: c.id, jwt }));
                          }}
                          className="text-[#f7a600] hover:text-[#71757a]"
                        >
                          <StarFilledIcon className="h-4 w-4" />
                        </button>
                        <img src={c.image} alt="" className="h-6 w-6 rounded-full" />
                        <div className="flex flex-col">
                          <span className="font-semibold text-[#eaecef]">
                            {c.symbol?.toUpperCase()}
                            <span className="text-[#71757a] font-normal">/USD</span>
                          </span>
                          <span className="text-[11px] text-[#71757a]">{c.name}</span>
                        </div>
                      </div>
                    </td>
                    <td className="px-4 text-right text-[#eaecef]">{fmtUsd(c.current_price)}</td>
                    <td className="px-4 text-right">
                      <span
                        className={`inline-block min-w-[72px] rounded px-2 py-1 text-center font-medium ${
                          pct >= 0 ? "bg-[#20b26c]/15 text-[#20b26c]" : "bg-[#ef454a]/15 text-[#ef454a]"
                        }`}
                      >
                        {Number.isFinite(pct) ? `${pct >= 0 ? "+" : ""}${pct.toFixed(2)}%` : "--"}
                      </span>
                    </td>
                    <td className="px-4 text-right text-[#adb1b8] hidden lg:table-cell">{fmtUsd(c.high_24h)}</td>
                    <td className="px-4 text-right text-[#adb1b8] hidden lg:table-cell">{fmtUsd(c.low_24h)}</td>
                    <td className="px-4 text-right text-[#adb1b8]">{fmtCompact(c.total_volume)}</td>
                    <td className="px-4 text-right text-[#adb1b8] hidden md:table-cell">{fmtCompact(c.market_cap)}</td>
                    <td className="px-4 text-right">
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          navigate(`/market/${c.id}`);
                        }}
                        className="h-7 px-3 rounded border border-[#f7a600] text-[12px] text-[#f7a600] hover:bg-[#f7a600] hover:text-[#101014]"
                      >
                        Trade
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
};

export default Watchlist;
