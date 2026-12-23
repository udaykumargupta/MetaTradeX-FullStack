import { useEffect, useMemo, useRef, useState } from "react";
import { useDispatch, useSelector } from "react-redux";
import { useNavigate } from "react-router-dom";
import { MagnifyingGlassIcon, StarFilledIcon, StarIcon } from "@radix-ui/react-icons";
import { getCoinList } from "@/State/Coin/Action";
import { addItemToWatchlist } from "@/State/Watchlist/Action";
import useLoginGate from "@/hooks/useLoginGate";
import { fmtUsd } from "@/lib/marketData";

// The trade screen's coin list, as exchanges show it beside the chart: search, favourites (the watchlist) or
// all coins, sortable by price or 24 h change; a click opens that coin's trade screen, the star (un)watches it.

const SORTS = [
  ["current_price", "Price"],
  ["price_change_percentage_24h", "24H%"],
];

const NONE = [];

const MarketList = ({ currentId, onPicked, className = "", style, autoFocus = false }) => {
  const dispatch = useDispatch();
  const navigate = useNavigate();
  const coins = useSelector((s) => s.coin.coinList);
  const { signedIn, toLogin } = useLoginGate();
  const watchlist = useSelector((s) => s.watchlist.items);
  const watched = signedIn ? watchlist : NONE; // favourites are an account's
  const [tab, setTab] = useState("all");
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState({ key: null, dir: -1 });
  const inputRef = useRef(null);

  useEffect(() => {
    if (!autoFocus) return undefined;
    const id = requestAnimationFrame(() => inputRef.current?.focus()); // after the click that opened it settles
    return () => cancelAnimationFrame(id);
  }, [autoFocus]);

  useEffect(() => {
    if (coins.length === 0) dispatch(getCoinList(1));
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const watchedIds = useMemo(() => new Set(watched.map((c) => c.id)), [watched]);
  const rows = useMemo(() => {
    const byId = new Map(coins.map((c) => [c.id, c]));
    // Favourites: the watchlist, with the markets list's fresher prices where it has the coin.
    let list = tab === "fav" ? watched.map((w) => byId.get(w.id) || w) : coins;
    const q = query.trim().toLowerCase();
    if (q) list = list.filter((c) => c.symbol?.toLowerCase().includes(q) || c.name?.toLowerCase().includes(q));
    if (sort.key) list = [...list].sort((a, b) => sort.dir * ((Number(a[sort.key]) || 0) - (Number(b[sort.key]) || 0)));
    return list;
  }, [coins, watched, tab, query, sort]);

  const toggleSort = (key) =>
    setSort((s) => (s.key !== key ? { key, dir: -1 } : s.dir === -1 ? { key, dir: 1 } : { key: null, dir: -1 }));

  const pick = (id) => {
    onPicked?.();
    if (id !== currentId) navigate(`/market/${id}`);
  };

  return (
    <div className={`flex flex-col min-h-0 bg-[#101014] text-[12px] tabular-nums ${className}`} style={style}>
      <div className="p-2">
        <label className="flex items-center gap-2 h-8 px-2.5 rounded-md bg-[#1e2027] border border-transparent focus-within:border-[#f7a600]">
          <MagnifyingGlassIcon className="h-3.5 w-3.5 text-[#71757a] shrink-0" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search"
            aria-label="Search coins"
            ref={inputRef}
            className="flex-1 min-w-0 bg-transparent text-[#eaecef] placeholder-[#71757a] outline-none"
          />
        </label>
      </div>
      <div className="flex gap-4 px-3 h-8 items-center border-b border-[#1f2128]" role="tablist">
        {[
          ["fav", "Favorites"],
          ["all", "All"],
        ].map(([id, label]) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={tab === id}
            onClick={() => setTab(id)}
            className={`h-full border-b-2 font-medium ${
              tab === id ? "text-[#eaecef] border-[#f7a600]" : "text-[#71757a] border-transparent hover:text-[#eaecef]"
            }`}
          >
            {label}
          </button>
        ))}
      </div>
      <div className="grid grid-cols-[minmax(0,1fr)_auto_64px] gap-2 px-3 h-7 items-center text-[#71757a]">
        <span>Coin</span>
        {SORTS.map(([key, label]) => (
          <button key={key} type="button" onClick={() => toggleSort(key)} className="text-right hover:text-[#eaecef]">
            {label}
            {sort.key === key && <span className="text-[#f7a600]">{sort.dir === -1 ? " ↓" : " ↑"}</span>}
          </button>
        ))}
      </div>
      <div className="flex-1 min-h-0 overflow-y-auto">
        {rows.length === 0 && (
          <p className="px-3 py-8 text-center text-[#71757a]">
            {tab === "fav" && !query
              ? signedIn
                ? "Star a coin to add it here"
                : "Log in to see your favorites"
              : coins.length === 0 ? "Loading…" : "No coins match"}
          </p>
        )}
        {rows.map((c) => {
          const pct = Number(c.price_change_percentage_24h);
          const fav = watchedIds.has(c.id);
          return (
            <div
              key={c.id}
              role="button"
              tabIndex={0}
              onClick={() => pick(c.id)}
              onKeyDown={(e) => e.key === "Enter" && pick(c.id)}
              className={`grid grid-cols-[minmax(0,1fr)_auto_64px] gap-2 px-3 h-8 items-center cursor-pointer hover:bg-white/5 ${
                c.id === currentId ? "bg-white/[0.06]" : ""
              }`}
            >
              <span className="flex items-center gap-1.5 min-w-0">
                <button
                  type="button"
                  aria-label={fav ? `Remove ${c.symbol} from favorites` : `Add ${c.symbol} to favorites`}
                  onClick={(e) => {
                    e.stopPropagation();
                    if (!signedIn) return toLogin();
                    dispatch(addItemToWatchlist({ coinId: c.id, jwt: localStorage.getItem("jwt") }));
                  }}
                  className={fav ? "text-[#f7a600]" : "text-[#5e6673] hover:text-[#adb1b8]"}
                >
                  {fav ? <StarFilledIcon className="h-3 w-3" /> : <StarIcon className="h-3 w-3" />}
                </button>
                <span className="font-medium text-[#eaecef] truncate">
                  {c.symbol?.toUpperCase()}
                  <span className="text-[#71757a] font-normal">/USD</span>
                </span>
              </span>
              <span className="text-right text-[#eaecef]">{fmtUsd(c.current_price)}</span>
              <span className={`text-right ${pct >= 0 ? "text-[#20b26c]" : "text-[#ef454a]"}`}>
                {Number.isFinite(pct) ? `${pct >= 0 ? "+" : ""}${pct.toFixed(2)}%` : "--"}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
};

export default MarketList;
