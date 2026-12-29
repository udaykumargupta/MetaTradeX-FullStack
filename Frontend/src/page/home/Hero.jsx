import { useMemo } from "react";
import { useNavigate } from "react-router-dom";
import { ArrowRight, FlaskConical } from "lucide-react";
import Sparkline from "@/components/Sparkline";
import useLiveTickers from "@/hooks/useLiveTickers";
import { fmtCompact } from "@/lib/marketData";
import { saveAccount } from "@/lib/testnet";

// The top of the markets page: what MetaTradeX is, the way in (sign up, or straight to demo trading when signed
// in), the market at a glance (top-100 market cap, volume, BTC dominance, live markets) and a live price board of
// the major coins (exchange tickers, with their 7-day sparkline).

const BOARD = ["BTC", "ETH", "SOL", "XRP", "BNB", "DOGE"];
const SYMBOLS = BOARD.map((b) => `${b}USDT`);

const price = (p) =>
  p >= 1000 ? p.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : Number(p.toPrecision(6)).toLocaleString("en-US", { maximumFractionDigits: 8 });

// Big dollar amounts: 1.80T, 78.21B
const big = (v) => (v >= 1e12 ? `${(v / 1e12).toFixed(2)}T` : fmtCompact(v));

function Stat({ label, value, sub, subTone }) {
  return (
    <div className="flex flex-col gap-1 min-w-0">
      <span className="text-[12px] text-[#71757a]">{label}</span>
      <span className="text-[20px] md:text-[22px] font-semibold text-[#eaecef] tabular-nums truncate">{value}</span>
      {sub && <span className={`text-[12px] tabular-nums ${subTone || "text-[#71757a]"}`}>{sub}</span>}
    </div>
  );
}

const Hero = ({ coins, listings, signedIn }) => {
  const navigate = useNavigate();
  const tickers = useLiveTickers(SYMBOLS);

  const stats = useMemo(() => {
    if (!coins.length) return null;
    const cap = coins.reduce((s, c) => s + (Number(c.market_cap) || 0), 0);
    const capChange = coins.reduce((s, c) => s + (Number(c.market_cap_change_24h) || 0), 0);
    const volume = coins.reduce((s, c) => s + (Number(c.total_volume) || 0), 0);
    const btc = coins.find((c) => c.id === "bitcoin");
    return {
      cap,
      capPct: cap - capChange > 0 ? (capChange / (cap - capChange)) * 100 : 0,
      volume,
      btcDominance: btc && cap ? (btc.market_cap / cap) * 100 : null,
    };
  }, [coins]);

  const board = BOARD.map((b) => ({ base: b, coin: coins.find((c) => c.symbol?.toUpperCase() === b), live: tickers[`${b}USDT`] }));

  const startDemo = () => {
    saveAccount("demo");
    navigate("/market/bitcoin");
  };
  const toMarkets = () => document.getElementById("markets")?.scrollIntoView({ behavior: "smooth", block: "start" });

  return (
    <section className="relative overflow-hidden rounded-md bg-[#101014]">
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0"
        style={{
          background:
            "radial-gradient(55% 75% at 12% 0%, rgba(220,38,38,0.20), transparent 60%), radial-gradient(45% 60% at 100% 100%, rgba(220,38,38,0.08), transparent 65%)",
        }}
      />
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 opacity-[0.06]"
        style={{
          backgroundImage: "linear-gradient(#fff 1px, transparent 1px), linear-gradient(90deg, #fff 1px, transparent 1px)",
          backgroundSize: "44px 44px",
          maskImage: "radial-gradient(ellipse at 25% 20%, black 10%, transparent 70%)",
          WebkitMaskImage: "radial-gradient(ellipse at 25% 20%, black 10%, transparent 70%)",
        }}
      />

      <div className="relative grid gap-10 px-5 py-10 md:px-10 md:py-14 lg:grid-cols-[minmax(0,1.15fr)_minmax(0,0.85fr)] lg:items-center">
        <div className="flex flex-col gap-7 min-w-0">
          <button
            type="button"
            onClick={startDemo}
            className="self-start flex items-center gap-2 h-8 pl-1.5 pr-3 rounded-full border border-[#dc2626]/40 bg-[#dc2626]/10 text-[12px] text-[#fca5a5] hover:bg-[#dc2626]/20"
          >
            <span className="flex items-center gap-1 h-5 px-2 rounded-full bg-[#dc2626] text-white font-semibold">
              <FlaskConical size={12} /> New
            </span>
            Demo trading with 10,000 USDT
            <ArrowRight size={14} />
          </button>

          <div className="flex flex-col gap-4">
            <h1 className="text-[34px] leading-[1.1] md:text-[48px] xl:text-[54px] font-bold tracking-tight text-[#eaecef] [text-wrap:balance]">
              Trade crypto with <span className="text-[#dc2626]">live order books</span> and pro charts
            </h1>
            <p className="max-w-[560px] text-[15px] md:text-[16px] leading-relaxed text-[#adb1b8]">
              Spot and perpetual futures at live exchange prices, with depth, recent trades and a full charting
              suite. Practise risk-free with demo trading, then track it all in one portfolio.
            </p>
          </div>

          <div className="flex flex-wrap gap-3">
            {signedIn ? (
              <>
                <button
                  type="button"
                  onClick={startDemo}
                  className="flex items-center gap-2 h-12 px-6 rounded-md bg-[#dc2626] text-[15px] font-semibold text-white hover:bg-[#ef4444]"
                >
                  Start demo trading <ArrowRight size={16} />
                </button>
                <button
                  type="button"
                  onClick={() => navigate("/portfolio")}
                  className="h-12 px-6 rounded-md border border-[#2a2d35] text-[15px] font-semibold text-[#eaecef] hover:border-[#dc2626] hover:text-[#dc2626]"
                >
                  View portfolio
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  onClick={() => navigate("/signup")}
                  className="flex items-center gap-2 h-12 px-6 rounded-md bg-[#dc2626] text-[15px] font-semibold text-white hover:bg-[#ef4444]"
                >
                  Sign up, it&apos;s free <ArrowRight size={16} />
                </button>
                <button
                  type="button"
                  onClick={toMarkets}
                  className="h-12 px-6 rounded-md border border-[#2a2d35] text-[15px] font-semibold text-[#eaecef] hover:border-[#dc2626] hover:text-[#dc2626]"
                >
                  Explore markets
                </button>
              </>
            )}
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-6 pt-6 border-t border-[#1f2128]">
            <Stat
              label="Market cap (top 100)"
              value={stats ? `$${big(stats.cap)}` : "--"}
              sub={stats ? `${stats.capPct >= 0 ? "+" : ""}${stats.capPct.toFixed(2)}% 24h` : null}
              subTone={stats ? (stats.capPct >= 0 ? "text-[#20b26c]" : "text-[#ef454a]") : ""}
            />
            <Stat label="24h volume" value={stats ? `$${big(stats.volume)}` : "--"} sub="Top 100 coins" />
            <Stat
              label="BTC dominance"
              value={stats?.btcDominance ? `${stats.btcDominance.toFixed(1)}%` : "--"}
              sub="Share of top-100 cap"
            />
            <Stat
              label="Live markets"
              value={listings ? `${listings.spot.size + listings.linear.size}` : "--"}
              sub={listings ? `${listings.spot.size} spot · ${listings.linear.size} futures` : "Spot and futures"}
            />
          </div>
        </div>

        <div className="rounded-lg border border-[#1f2128] bg-[#0b0b0f]/80 backdrop-blur-sm overflow-hidden">
          <div className="flex items-center justify-between px-4 h-12 border-b border-[#1f2128]">
            <span className="text-[14px] font-semibold text-[#eaecef]">Live prices</span>
            <span className="flex items-center gap-1.5 text-[11px] text-[#20b26c]">
              <span className="relative flex h-2 w-2">
                <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-[#20b26c] opacity-60" />
                <span className="relative inline-flex h-2 w-2 rounded-full bg-[#20b26c]" />
              </span>
              Live
            </span>
          </div>
          <div className="divide-y divide-[#17181e]">
            {board.map(({ base, coin, live }) => {
              const p = live?.price ?? (coin ? Number(coin.current_price) : null);
              const pct = live?.change ?? (coin ? Number(coin.price_change_percentage_24h) : null);
              const up = (pct ?? 0) >= 0;
              const flash = live?.at && Date.now() - live.at < 1200 ? live.dir : 0; // a price that just moved
              return (
                <button
                  key={base}
                  type="button"
                  onClick={() => coin && navigate(`/market/${coin.id}`)}
                  className="grid w-full grid-cols-[minmax(0,1fr)_auto_auto] sm:grid-cols-[minmax(0,1fr)_auto_auto_auto] items-center gap-4 px-4 h-14 text-left hover:bg-white/[0.03]"
                >
                  <span className="flex items-center gap-3 min-w-0">
                    {coin?.image ? (
                      <img src={coin.image} alt="" className="h-7 w-7 rounded-full" />
                    ) : (
                      <span className="h-7 w-7 rounded-full bg-[#1e2027]" />
                    )}
                    <span className="flex flex-col min-w-0">
                      <span className="text-[14px] font-semibold text-[#eaecef]">{base}</span>
                      <span className="text-[11px] text-[#71757a] truncate">{coin?.name || " "}</span>
                    </span>
                  </span>
                  <Sparkline points={coin?.sparkline_in_7d?.price} width={84} height={28} className="hidden sm:block" />
                  <span
                    className={`text-right text-[14px] font-medium tabular-nums transition-colors duration-500 ${
                      flash > 0 ? "text-[#20b26c]" : flash < 0 ? "text-[#ef454a]" : "text-[#eaecef]"
                    }`}
                  >
                    {p ? `$${price(p)}` : "--"}
                  </span>
                  <span
                    className={`min-w-[72px] rounded px-2 py-1 text-center text-[12px] font-medium tabular-nums ${
                      pct === null || !Number.isFinite(pct)
                        ? "text-[#71757a]"
                        : up
                          ? "bg-[#20b26c]/15 text-[#20b26c]"
                          : "bg-[#ef454a]/15 text-[#ef454a]"
                    }`}
                  >
                    {pct === null || !Number.isFinite(pct) ? "--" : `${up ? "+" : ""}${pct.toFixed(2)}%`}
                  </span>
                </button>
              );
            })}
          </div>
          <button
            type="button"
            onClick={toMarkets}
            className="flex w-full items-center justify-center gap-1.5 h-11 border-t border-[#1f2128] text-[13px] text-[#adb1b8] hover:text-[#dc2626]"
          >
            View all markets <ArrowRight size={14} />
          </button>
        </div>
      </div>
    </section>
  );
};

export default Hero;
