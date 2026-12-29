import { useNavigate } from "react-router-dom";
import { ArrowRight, Bot, CandlestickChart, ChevronDown, FlaskConical, Layers, ShieldCheck, Wallet } from "lucide-react";
import { saveAccount } from "@/lib/testnet";

// Below the markets: what MetaTradeX offers, how demo trading works, and answers to common questions.

const FEATURES = [
  {
    icon: CandlestickChart,
    title: "Pro charts and live order books",
    text: "TradeView charts with indicators and drawing tools, a depth chart, the live order book with grouping, and every recent trade.",
  },
  {
    icon: Layers,
    title: "Spot and perpetual futures",
    text: "Switch any coin between its spot market and its USDT perpetual, with mark price, funding rate and open interest.",
  },
  {
    icon: FlaskConical,
    title: "Demo trading",
    text: "10,000 USDT of play money at live prices. Go long or short with up to 50x leverage and reset whenever you like.",
  },
  {
    icon: Wallet,
    title: "Wallet and portfolio",
    text: "Top up, transfer and withdraw, follow every holding and order, and keep a watchlist of the coins you follow.",
  },
  {
    icon: Bot,
    title: "AI crypto assistant",
    text: "Ask about any coin's price, market cap or recent moves and get an answer in seconds, right from the markets page.",
  },
  {
    icon: ShieldCheck,
    title: "Secure by default",
    text: "Two-factor sign-in, signed session tokens and encrypted keys. Demo orders never leave MetaTradeX.",
  },
];

const STEPS = [
  ["Create your account", "Sign up with your email in under a minute. No deposit is needed."],
  ["Get 10,000 USDT to practise", "Your demo account opens with play USDT the first time you trade."],
  ["Trade spot and futures", "Market orders fill at the live best bid or ask, with fees, margin and P&L like the real thing."],
];

const FAQ = [
  [
    "Is demo trading real money?",
    "No. Demo trading uses play USDT kept by MetaTradeX. Orders fill at live exchange prices, but nothing is sent to an exchange and nothing can be lost or withdrawn.",
  ],
  [
    "Where do the prices come from?",
    "Live order books, trades and tickers come straight from a major exchange's public market data. Coin details, market caps and the 7-day charts come from CoinGecko.",
  ],
  [
    "How do leverage and liquidation work in demo trading?",
    "Choose 1x to 50x before opening a futures position. Opening needs the initial margin plus a 0.055% fee. If the price reaches the liquidation price, the position is closed there, just as it would be on an exchange.",
  ],
  [
    "Can I start over?",
    "Yes. Use Reset balance under the order form to go back to 10,000 USDT with no positions and an empty history.",
  ],
];

const Features = ({ signedIn }) => {
  const navigate = useNavigate();
  const startDemo = () => {
    if (!signedIn) return navigate("/signup");
    saveAccount("demo");
    return navigate("/market/bitcoin");
  };

  return (
    <>
      <section id="features" className="bg-[#101014] rounded-md px-5 py-12 md:px-10 md:py-16">
        <div className="max-w-[640px]">
          <p className="text-[13px] font-semibold uppercase tracking-wider text-[#dc2626]">Why MetaTradeX</p>
          <h2 className="mt-2 text-[28px] md:text-[34px] font-bold tracking-tight text-[#eaecef]">Everything you need to trade with confidence</h2>
          <p className="mt-3 text-[15px] leading-relaxed text-[#adb1b8]">
            The tools of a professional exchange, in one place, with a risk-free way to learn them.
          </p>
        </div>
        <div className="mt-10 grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
          {FEATURES.map(({ icon: Icon, title, text }) => (
            <div key={title} className="group rounded-lg border border-[#1f2128] bg-[#0b0b0f] p-6 transition-colors hover:border-[#dc2626]/50">
              <span className="flex h-11 w-11 items-center justify-center rounded-lg bg-[#dc2626]/10 text-[#dc2626] transition-colors group-hover:bg-[#dc2626] group-hover:text-white">
                <Icon size={22} />
              </span>
              <h3 className="mt-5 text-[16px] font-semibold text-[#eaecef]">{title}</h3>
              <p className="mt-2 text-[14px] leading-relaxed text-[#adb1b8]">{text}</p>
            </div>
          ))}
        </div>
      </section>

      <section className="relative overflow-hidden rounded-md bg-[#101014] px-5 py-12 md:px-10 md:py-16">
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0"
          style={{ background: "radial-gradient(50% 90% at 100% 50%, rgba(220,38,38,0.14), transparent 70%)" }}
        />
        <div className="relative grid gap-10 lg:grid-cols-[minmax(0,0.9fr)_minmax(0,1.1fr)] lg:items-center">
          <div>
            <p className="text-[13px] font-semibold uppercase tracking-wider text-[#dc2626]">Demo trading</p>
            <h2 className="mt-2 text-[28px] md:text-[34px] font-bold tracking-tight text-[#eaecef]">Practise with 10,000 USDT</h2>
            <p className="mt-3 max-w-[520px] text-[15px] leading-relaxed text-[#adb1b8]">
              Learn how orders, leverage and liquidation work on real markets before you risk anything. Your demo
              account keeps positions, holdings and history between visits.
            </p>
            <button
              type="button"
              onClick={startDemo}
              className="mt-7 flex items-center gap-2 h-12 px-6 rounded-md bg-[#dc2626] text-[15px] font-semibold text-white hover:bg-[#ef4444]"
            >
              {signedIn ? "Start demo trading" : "Create a free account"} <ArrowRight size={16} />
            </button>
          </div>
          <ol className="grid gap-4">
            {STEPS.map(([title, text], i) => (
              <li key={title} className="flex gap-4 rounded-lg border border-[#1f2128] bg-[#0b0b0f] p-5">
                <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full border border-[#dc2626] text-[14px] font-semibold text-[#dc2626]">
                  {i + 1}
                </span>
                <span>
                  <span className="block text-[15px] font-semibold text-[#eaecef]">{title}</span>
                  <span className="mt-1 block text-[14px] leading-relaxed text-[#adb1b8]">{text}</span>
                </span>
              </li>
            ))}
          </ol>
        </div>
      </section>

      <section id="faq" className="bg-[#101014] rounded-md px-5 py-12 md:px-10 md:py-16">
        <div className="grid gap-8 lg:grid-cols-[minmax(0,0.7fr)_minmax(0,1.3fr)]">
          <div>
            <p className="text-[13px] font-semibold uppercase tracking-wider text-[#dc2626]">FAQ</p>
            <h2 className="mt-2 text-[28px] md:text-[34px] font-bold tracking-tight text-[#eaecef]">Questions, answered</h2>
          </div>
          <div className="divide-y divide-[#1f2128] border-y border-[#1f2128]">
            {FAQ.map(([q, a]) => (
              <details key={q} className="group py-1">
                <summary className="flex cursor-pointer list-none items-center justify-between gap-4 py-4 text-[15px] font-medium text-[#eaecef] hover:text-[#dc2626] [&::-webkit-details-marker]:hidden">
                  {q}
                  <ChevronDown size={18} className="shrink-0 text-[#71757a] transition-transform group-open:rotate-180" />
                </summary>
                <p className="pb-5 pr-8 text-[14px] leading-relaxed text-[#adb1b8]">{a}</p>
              </details>
            ))}
          </div>
        </div>
      </section>
    </>
  );
};

export default Features;
