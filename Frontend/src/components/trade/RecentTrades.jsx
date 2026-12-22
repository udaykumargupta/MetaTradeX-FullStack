import { fmtSize, withCommas } from "@/lib/marketData";

// The market's latest trades, newest first, coloured by the taker's side.

const time = (ms) => new Date(ms).toLocaleTimeString("en-GB", { hour12: false });

const RecentTrades = ({ stream, rows = 30 }) => {
  const { meta, trades, status } = stream;
  const vd = meta?.sizeDecimals ?? 3;
  return (
    <div className="flex flex-col text-[12px] tabular-nums">
      <div className="grid grid-cols-3 px-3 h-6 items-center text-[#71757a]">
        <span>Price({meta?.quote || "USDT"})</span>
        <span className="text-right">Qty({meta?.base || ""})</span>
        <span className="text-right">Time</span>
      </div>
      {trades.length === 0 && (
        <div className="py-10 text-center text-[#71757a]">
          {status === "offline" ? "Market data service is offline" : "Waiting for trades…"}
        </div>
      )}
      {trades.slice(0, rows).map((t) => (
        <div key={t.i} className="grid grid-cols-3 px-3 h-5 items-center hover:bg-white/5">
          <span className={t.s === "Buy" ? "text-[#20b26c]" : "text-[#ef454a]"}>{withCommas(t.p)}</span>
          <span className="text-right text-[#eaecef]">{fmtSize(t.q, vd)}</span>
          <span className="text-right text-[#adb1b8]">{time(t.t)}</span>
        </div>
      ))}
    </div>
  );
};

export default RecentTrades;
