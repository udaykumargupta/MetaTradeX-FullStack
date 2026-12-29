import { useEffect, useRef, useState } from "react";
import { ChevronDownIcon, StarFilledIcon, StarIcon } from "@radix-ui/react-icons";
import MarketList from "./MarketList";
import { fmtCompact, fmtNum, lastPrice, withCommas } from "@/lib/marketData";

// The trade screen's header: the market, a Spot / Futures switch (a kind the coin has no market of is greyed
// out), its last price and the 24 h statistics (and, for a perpetual, mark and index price, open interest and the
// funding rate with its countdown).

const KINDS = [
  ["spot", "Spot"],
  ["linear", "Futures"],
];

function KindSwitch({ kinds, kind, onKind }) {
  return (
    <div className="flex shrink-0 rounded-md bg-[#1e2027] p-0.5 text-[12px]" role="radiogroup" aria-label="Market type">
      {KINDS.map(([id, label]) => {
        const has = Boolean(kinds?.[id]);
        return (
          <button
            key={id}
            type="button"
            role="radio"
            aria-checked={kind === id}
            disabled={!has}
            onClick={() => onKind(id)}
            title={has ? undefined : `No ${label.toLowerCase()} market for this coin`}
            className={`h-7 px-3 rounded font-medium disabled:cursor-not-allowed disabled:opacity-30 ${
              kind === id ? "bg-[#dc2626] text-white" : "text-[#adb1b8] hover:text-[#eaecef]"
            }`}
          >
            {label}
          </button>
        );
      })}
    </div>
  );
}

function Countdown({ to }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);
  const left = Math.max(0, Number(to) - now);
  const pad = (n) => String(n).padStart(2, "0");
  const s = Math.floor(left / 1000);
  return `${pad(Math.floor(s / 3600))}:${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)}`;
}

function Stat({ label, children, className = "" }) {
  return (
    <div className="flex flex-col justify-center whitespace-nowrap">
      <span className="text-[11px] text-[#71757a]">{label}</span>
      <span className={`text-[12px] text-[#eaecef] ${className}`}>{children}</span>
    </div>
  );
}

const TickerBar = ({ coin, market, stream, watched, onToggleWatch, kinds, onKind }) => {
  const { ticker } = stream;
  const [picker, setPicker] = useState(false);
  const pickerRef = useRef(null);
  useEffect(() => {
    if (!picker) return undefined;
    const close = (e) => {
      if (e.type === "keydown" ? e.key === "Escape" : !pickerRef.current?.contains(e.target)) setPicker(false);
    };
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", close);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", close);
    };
  }, [picker]);
  const { price, dir } = lastPrice(stream);
  const perp = market?.category === "linear";
  const pct = ticker?.price24hPcnt !== undefined ? Number(ticker.price24hPcnt) * 100 : null;
  const change = ticker?.lastPrice && ticker?.prevPrice24h ? Number(ticker.lastPrice) - Number(ticker.prevPrice24h) : null;
  const pd = stream.meta?.priceDecimals ?? market?.pd ?? 2;
  const base = market?.base || coin?.symbol?.toUpperCase() || "";

  return (
    <div className="flex items-center gap-6 px-4 h-14 bg-[#101014] rounded-md tabular-nums">
      <div className="flex items-center gap-2 shrink-0">
        <button
          type="button"
          onClick={onToggleWatch}
          aria-label={watched ? "Remove from watchlist" : "Add to watchlist"}
          className={watched ? "text-[#dc2626]" : "text-[#71757a] hover:text-[#eaecef]"}
        >
          {watched ? <StarFilledIcon className="h-4 w-4" /> : <StarIcon className="h-4 w-4" />}
        </button>
        {coin?.image?.large && <img src={coin.image.large} alt="" className="h-6 w-6 rounded-full" />}
        <div className="relative" ref={pickerRef}>
          <button
            type="button"
            onClick={() => setPicker((v) => !v)}
            aria-expanded={picker}
            aria-label="Choose a coin"
            className="flex items-center gap-1.5 text-left"
          >
            <span className="flex flex-col">
              <span className="text-[15px] font-semibold text-[#eaecef]">{market ? market.symbol : `${base}`}</span>
              <span className="text-[11px] text-[#71757a]">
                {market ? (perp ? "USDT Perpetual" : "Spot") : coin?.name}
              </span>
            </span>
            <ChevronDownIcon className={`h-4 w-4 text-[#adb1b8] transition-transform ${picker ? "rotate-180" : ""}`} />
          </button>
          {picker && (
            <div className="absolute left-0 top-full mt-2 z-50 w-80 h-[460px] rounded-md border border-[#2a2d35] shadow-2xl overflow-hidden">
              <MarketList currentId={coin?.id} onPicked={() => setPicker(false)} className="h-full" autoFocus />
            </div>
          )}
        </div>
      </div>

      {kinds && onKind && <KindSwitch kinds={kinds} kind={market?.category} onKind={onKind} />}

      <div className="flex items-center gap-6 min-w-0 flex-1 overflow-x-auto">
      <div className="shrink-0">
        <div className={`text-[18px] font-semibold ${dir > 0 ? "text-[#20b26c]" : dir < 0 ? "text-[#ef454a]" : "text-[#eaecef]"}`}>
          {price
            ? withCommas(price)
            : market || !coin?.market_data
              ? "--"
              : `$${fmtNum(coin.market_data.current_price?.usd, 2)}`}
        </div>
        {perp && ticker?.markPrice && (
          <div className="text-[11px] text-[#adb1b8] underline decoration-dotted underline-offset-2" title="Mark price">
            {withCommas(ticker.markPrice)}
          </div>
        )}
      </div>

      {market ? (
        <>
          {perp && <Stat label="Index Price">{withCommas(ticker?.indexPrice)}</Stat>}
          <Stat label="24H Change %" className={pct === null ? "" : pct >= 0 ? "text-[#20b26c]" : "text-[#ef454a]"}>
            {change === null ? "--" : `${change >= 0 ? "+" : ""}${fmtNum(change, pd)}`}{" "}
            {pct === null ? "" : `(${pct >= 0 ? "+" : ""}${pct.toFixed(2)}%)`}
          </Stat>
          <Stat label="24H High">{withCommas(ticker?.highPrice24h)}</Stat>
          <Stat label="24H Low">{withCommas(ticker?.lowPrice24h)}</Stat>
          <Stat label={`24H Volume(${base})`}>{fmtCompact(ticker?.volume24h)}</Stat>
          <Stat label="24H Turnover(USDT)">{fmtCompact(ticker?.turnover24h)}</Stat>
          {perp && <Stat label={`Open Interest(${base})`}>{fmtCompact(ticker?.openInterest)}</Stat>}
          {perp && (
            <Stat label="Funding Rate / Countdown">
              <span className="text-[#dc2626]">
                {ticker?.fundingRate ? `${(Number(ticker.fundingRate) * 100).toFixed(4)}%` : "--"}
              </span>
              {" / "}
              {ticker?.nextFundingTime ? <Countdown to={ticker.nextFundingTime} /> : "--"}
            </Stat>
          )}
          {stream.status !== "live" && (
            <span className="text-[11px] text-[#dc2626] shrink-0">
              {stream.status === "offline" ? "Market data offline" : stream.status === "reconnecting" ? "Reconnecting…" : "Connecting…"}
            </span>
          )}
        </>
      ) : (
        <Stat label="24H Change %">
          {coin?.market_data?.price_change_percentage_24h !== undefined
            ? `${Number(coin.market_data.price_change_percentage_24h).toFixed(2)}%`
            : "--"}
        </Stat>
      )}
      </div>
    </div>
  );
};

export default TickerBar;
