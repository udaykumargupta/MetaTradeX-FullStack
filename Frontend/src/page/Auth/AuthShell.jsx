import { BarChart3, BookOpen, Zap } from "lucide-react";
import { ArrowLeftIcon } from "@radix-ui/react-icons";
import { Link } from "react-router-dom";

// The log-in screens' frame, exchange style: a brand panel on the left (wide screens) and the form card. The logo
// and "Back to markets" return to the public site.

const FEATURES = [
  [BookOpen, "Live order books", "Every coin's book and trades, streamed as they happen"],
  [BarChart3, "Pro charts", "Indicators, drawing tools and depth in one view"],
  [Zap, "Instant market orders", "Filled at the live best bid or ask"],
];

const Logo = ({ className = "" }) => (
  <span className={`font-bold tracking-tight ${className}`}>
    <span className="text-[#dc2626]">Meta</span>
    <span className="text-[#eaecef]">TradeX</span>
  </span>
);

// A quiet candlestick backdrop for the brand panel.
function Candles() {
  const bars = [40, 55, 48, 62, 58, 70, 66, 78, 72, 85, 80, 92, 88, 96];
  return (
    <svg viewBox="0 0 280 120" className="absolute bottom-0 left-0 w-full opacity-[0.12]" aria-hidden="true">
      {bars.map((h, i) => {
        const up = i === 0 || h >= bars[i - 1];
        const x = 10 + i * 19;
        return (
          <g key={i} fill={up ? "#20b26c" : "#ef454a"} stroke={up ? "#20b26c" : "#ef454a"}>
            <line x1={x + 4} x2={x + 4} y1={120 - h - 8} y2={120 - h + 26} strokeWidth="1.5" />
            <rect x={x} y={120 - h} width="8" height="18" rx="1" />
          </g>
        );
      })}
    </svg>
  );
}

const AuthShell = ({ children }) => (
  <div className="min-h-screen flex bg-[#0b0b0f] text-[#eaecef]">
    <aside className="relative hidden lg:flex w-[45%] max-w-[640px] flex-col justify-between overflow-hidden p-12 bg-gradient-to-br from-[#17181e] via-[#101014] to-[#0b0b0f] border-r border-[#1f2128]">
      <Link to="/" className="self-start">
        <Logo className="text-[22px]" />
      </Link>
      <div className="relative z-10">
        <h1 className="text-[36px] font-bold leading-tight">
          Trade crypto on <span className="text-[#dc2626]">live markets</span>
        </h1>
        <p className="mt-3 text-[15px] text-[#adb1b8]">Real-time prices, a full trading chart and your portfolio in one place.</p>
        <ul className="mt-10 flex flex-col gap-6">
          {FEATURES.map(([Icon, title, text]) => (
            <li key={title} className="flex gap-4">
              <span className="h-10 w-10 shrink-0 rounded-lg bg-[#dc2626]/10 text-[#dc2626] flex items-center justify-center">
                <Icon size={18} />
              </span>
              <span>
                <span className="block text-[15px] font-semibold">{title}</span>
                <span className="block text-[13px] text-[#71757a]">{text}</span>
              </span>
            </li>
          ))}
        </ul>
      </div>
      <p className="relative z-10 text-[12px] text-[#5e6673]">© {new Date().getFullYear()} MetaTradeX</p>
      <Candles />
    </aside>
    <main className="flex-1 flex items-center justify-center p-6">
      <div className="w-full max-w-[400px]">
        <Link to="/" className="lg:hidden block text-center mb-8">
          <Logo className="text-[24px]" />
        </Link>
        <Link to="/" className="inline-flex items-center gap-1.5 mb-6 text-[13px] text-[#71757a] hover:text-[#eaecef]">
          <ArrowLeftIcon /> Back to markets
        </Link>
        {children}
      </div>
    </main>
  </div>
);

export default AuthShell;
