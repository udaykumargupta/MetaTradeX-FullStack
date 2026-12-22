import { fmtCompact, fmtUsd as usd } from "@/lib/marketData";

// The cards above the markets table: the biggest coins, the day's top gainers and losers, and the most traded.

function Card({ title, coins, onSelect, value }) {
  return (
    <div className="bg-[#101014] rounded-md p-4 min-w-0">
      <p className="text-[13px] font-semibold text-[#eaecef] mb-3">{title}</p>
      <div className="flex flex-col gap-2.5">
        {coins.map((c) => {
          const pct = Number(c.price_change_percentage_24h);
          return (
            <button
              key={c.id}
              type="button"
              onClick={() => onSelect(c.id)}
              className="grid grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-3 text-[12px] tabular-nums text-left hover:opacity-80"
            >
              <span className="flex items-center gap-2 min-w-0">
                <img src={c.image} alt="" className="h-5 w-5 rounded-full" loading="lazy" />
                <span className="font-medium text-[#eaecef] truncate">{c.symbol?.toUpperCase()}</span>
              </span>
              <span className="text-right text-[#eaecef]">{value ? value(c) : usd(c.current_price)}</span>
              <span className={`w-16 text-right ${pct >= 0 ? "text-[#20b26c]" : "text-[#ef454a]"}`}>
                {Number.isFinite(pct) ? `${pct >= 0 ? "+" : ""}${pct.toFixed(2)}%` : "--"}
              </span>
            </button>
          );
        })}
        {coins.length === 0 && <p className="text-[12px] text-[#71757a]">Loading…</p>}
      </div>
    </div>
  );
}

const byChange = (list, dir) =>
  [...list]
    .filter((c) => Number.isFinite(Number(c.price_change_percentage_24h)))
    .sort((a, b) => dir * (b.price_change_percentage_24h - a.price_change_percentage_24h));

const MarketOverview = ({ coins, onSelect }) => (
  <div className="grid gap-1 grid-cols-1 sm:grid-cols-2 xl:grid-cols-4">
    <Card title="🔥 Hot" coins={coins.slice(0, 3)} onSelect={onSelect} />
    <Card title="Top Gainers" coins={byChange(coins, 1).slice(0, 3)} onSelect={onSelect} />
    <Card title="Top Losers" coins={byChange(coins, -1).slice(0, 3)} onSelect={onSelect} />
    <Card
      title="Top Volume"
      coins={[...coins].sort((a, b) => b.total_volume - a.total_volume).slice(0, 3)}
      onSelect={onSelect}
      value={(c) => fmtCompact(c.total_volume)}
    />
  </div>
);

export default MarketOverview;
