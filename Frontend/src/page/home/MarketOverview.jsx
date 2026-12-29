import { Activity, Flame, TrendingDown, TrendingUp } from "lucide-react";
import Sparkline from "@/components/Sparkline";
import { fmtCompact, fmtUsd as usd } from "@/lib/marketData";

// The cards above the markets table: the biggest coins, the day's top gainers and losers, and the most traded,
// each with its 7-day sparkline.

function Card({ title, icon: Icon, tone, coins, onSelect, value }) {
  return (
    <div className="bg-[#101014] rounded-md p-4 min-w-0">
      <p className="flex items-center gap-2 text-[13px] font-semibold text-[#eaecef] mb-3">
        <Icon size={15} className={tone} />
        {title}
      </p>
      <div className="flex flex-col gap-2.5">
        {coins.map((c) => {
          const pct = Number(c.price_change_percentage_24h);
          return (
            <button
              key={c.id}
              type="button"
              onClick={() => onSelect(c.id)}
              className="grid grid-cols-[minmax(0,1fr)_auto_auto_auto] items-center gap-3 text-[12px] tabular-nums text-left rounded -mx-1 px-1 py-0.5 hover:bg-white/[0.04]"
            >
              <span className="flex items-center gap-2 min-w-0">
                <img src={c.image} alt="" className="h-5 w-5 rounded-full" loading="lazy" />
                <span className="font-medium text-[#eaecef] truncate">{c.symbol?.toUpperCase()}</span>
              </span>
              <Sparkline points={c.sparkline_in_7d?.price} width={56} height={20} />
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
    <Card title="Hot" icon={Flame} tone="text-[#dc2626]" coins={coins.slice(0, 3)} onSelect={onSelect} />
    <Card title="Top Gainers" icon={TrendingUp} tone="text-[#20b26c]" coins={byChange(coins, 1).slice(0, 3)} onSelect={onSelect} />
    <Card title="Top Losers" icon={TrendingDown} tone="text-[#ef454a]" coins={byChange(coins, -1).slice(0, 3)} onSelect={onSelect} />
    <Card
      title="Top Volume"
      icon={Activity}
      tone="text-[#adb1b8]"
      coins={[...coins].sort((a, b) => b.total_volume - a.total_volume).slice(0, 3)}
      onSelect={onSelect}
      value={(c) => fmtCompact(c.total_volume)}
    />
  </div>
);

export default MarketOverview;
