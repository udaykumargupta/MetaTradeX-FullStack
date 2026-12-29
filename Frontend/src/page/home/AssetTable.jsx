import { useNavigate } from "react-router-dom";
import Sparkline from "@/components/Sparkline";
import { fmtCompact, fmtUsd as usd } from "@/lib/marketData";
import { saveKind } from "@/lib/chartMarket";

// The markets table, exchange style: pair (with the exchange markets it has: Spot, Perp), last price, 24 h change,
// high, low, volume, market cap and the last 7 days, sortable by any numeric column (high, low, market cap and the
// 7-day chart only where the table has the room). Clicking a row shows the coin in the chart beside it; Trade opens
// its trade screen (on the futures or spot market when the table is filtered to one).

const COLUMNS = [
  { key: "current_price", label: "Last Price", align: "right" },
  { key: "price_change_percentage_24h", label: "24H Change %", align: "right" },
  { key: "high_24h", label: "24H High", align: "right", wide: true },
  { key: "low_24h", label: "24H Low", align: "right", wide: true },
  { key: "total_volume", label: "24H Volume", align: "right" },
  { key: "market_cap", label: "Market Cap", align: "right", wide: true },
];

function SortMark({ active, dir }) {
  return (
    <span className="inline-flex flex-col ml-1 leading-[6px] text-[8px] align-middle">
      <span className={active && dir === "asc" ? "text-[#dc2626]" : "text-[#5e6673]"}>▲</span>
      <span className={active && dir === "desc" ? "text-[#dc2626]" : "text-[#5e6673]"}>▼</span>
    </span>
  );
}

const Badge = ({ children }) => (
  <span className="rounded px-1 py-px text-[10px] font-medium leading-none bg-[#1e2027] text-[#adb1b8]">{children}</span>
);

const AssetTable = ({ coins, selectedId, onSelect, sort, onSort, loading, listings, market = "all" }) => {
  const navigate = useNavigate();
  const head = "px-3 h-9 text-[12px] font-normal text-[#71757a] whitespace-nowrap";

  return (
    <div className="overflow-x-auto">
      <table className="w-full text-[13px] tabular-nums">
        <thead>
          <tr className="border-b border-[#1f2128]">
            <th className={`${head} text-left`}>Trading Pair</th>
            {COLUMNS.map((c) => (
              <th key={c.key} className={`${head} text-right ${c.wide ? "hidden lg:table-cell xl:hidden min-[1900px]:table-cell" : ""}`}>
                <button type="button" onClick={() => onSort(c.key)} className="hover:text-[#eaecef]">
                  {c.label}
                  <SortMark active={sort.key === c.key} dir={sort.dir} />
                </button>
              </th>
            ))}
            <th className={`${head} text-right hidden md:table-cell xl:hidden min-[1600px]:table-cell`}>Last 7 Days</th>
            <th className={`${head} text-right`}>Action</th>
          </tr>
        </thead>
        <tbody>
          {coins.length === 0 && (
            <tr>
              <td colSpan={COLUMNS.length + 3} className="py-16 text-center text-[#71757a]">
                {loading ? "Loading markets…" : "No coins match"}
              </td>
            </tr>
          )}
          {coins.map((item) => {
            const pct = Number(item.price_change_percentage_24h);
            const up = pct >= 0;
            const base = item.symbol?.toUpperCase();
            const spot = listings?.spot.has(base);
            const perp = listings?.linear.has(base);
            return (
              <tr
                key={item.id}
                onClick={() => onSelect(item.id)}
                className={`h-14 cursor-pointer border-b border-[#17181e] hover:bg-white/[0.03] ${
                  selectedId === item.id ? "bg-white/[0.04]" : ""
                }`}
              >
                <td className="px-3">
                  <div className="flex items-center gap-3">
                    <img src={item.image} alt="" className="h-6 w-6 rounded-full" loading="lazy" />
                    <div className="flex flex-col">
                      <span className="font-semibold text-[#eaecef]">
                        {item.symbol?.toUpperCase()}
                        <span className="text-[#71757a] font-normal">/USD</span>
                      </span>
                      <span className="flex items-center gap-1.5 text-[11px] text-[#71757a]">
                        <span className="truncate max-w-[120px]">{item.name}</span>
                        {spot && <Badge>Spot</Badge>}
                        {perp && <Badge>Perp</Badge>}
                      </span>
                    </div>
                  </div>
                </td>
                <td className="px-3 text-right text-[#eaecef]">{usd(item.current_price)}</td>
                <td className="px-3 text-right">
                  <span
                    className={`inline-block min-w-[72px] rounded px-2 py-1 text-center font-medium ${
                      Number.isFinite(pct)
                        ? up
                          ? "bg-[#20b26c]/15 text-[#20b26c]"
                          : "bg-[#ef454a]/15 text-[#ef454a]"
                        : "text-[#71757a]"
                    }`}
                  >
                    {Number.isFinite(pct) ? `${up ? "+" : ""}${pct.toFixed(2)}%` : "--"}
                  </span>
                </td>
                <td className="px-3 text-right text-[#adb1b8] hidden lg:table-cell xl:hidden min-[1900px]:table-cell">{usd(item.high_24h)}</td>
                <td className="px-3 text-right text-[#adb1b8] hidden lg:table-cell xl:hidden min-[1900px]:table-cell">{usd(item.low_24h)}</td>
                <td className="px-3 text-right text-[#adb1b8]">{fmtCompact(item.total_volume)}</td>
                <td className="px-3 text-right text-[#adb1b8] hidden lg:table-cell xl:hidden min-[1900px]:table-cell">{fmtCompact(item.market_cap)}</td>
                <td className="px-3 hidden md:table-cell xl:hidden min-[1600px]:table-cell">
                  <Sparkline points={item.sparkline_in_7d?.price} width={100} height={32} className="ml-auto" />
                </td>
                <td className="px-3 text-right">
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      if (market !== "all") saveKind(market);
                      navigate(`/market/${item.id}`);
                    }}
                    className="h-7 px-3 rounded border border-[#dc2626] text-[12px] text-[#dc2626] hover:bg-[#dc2626] hover:text-white"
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
  );
};

export default AssetTable;
