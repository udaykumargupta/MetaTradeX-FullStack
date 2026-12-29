import { Link } from "react-router-dom";

// The site footer: the brand, links to the main pages, and what demo trading and the prices are (and aren't).

const COLUMNS = [
  [
    "Markets",
    [
      ["All markets", "/#markets"],
      ["Trade BTC", "/market/bitcoin"],
      ["Trade ETH", "/market/ethereum"],
      ["Search coins", "/search"],
    ],
  ],
  [
    "Account",
    [
      ["Portfolio", "/portfolio"],
      ["Wallet", "/wallet"],
      ["Watchlist", "/watchlist"],
      ["Orders", "/activity"],
    ],
  ],
  [
    "Learn",
    [
      ["Features", "/#features"],
      ["Demo trading", "/#features"],
      ["FAQ", "/#faq"],
    ],
  ],
];

const Footer = () => (
  <footer className="bg-[#101014] rounded-md px-5 pt-12 pb-8 md:px-10 text-[13px]">
    <div className="grid gap-10 md:grid-cols-[minmax(0,1.4fr)_repeat(3,minmax(0,1fr))]">
      <div className="max-w-[320px]">
        <Link to="/" className="text-[20px] font-bold tracking-tight">
          <span className="text-[#dc2626]">Meta</span>
          <span className="text-[#eaecef]">TradeX</span>
        </Link>
        <p className="mt-3 leading-relaxed text-[#71757a]">
          Live crypto markets, pro charts and risk-free demo trading for spot and perpetual futures.
        </p>
      </div>
      {COLUMNS.map(([title, links]) => (
        <div key={title}>
          <p className="font-semibold text-[#eaecef]">{title}</p>
          <ul className="mt-4 flex flex-col gap-3">
            {links.map(([label, to]) => (
              <li key={label}>
                {to.startsWith("/#") ? (
                  <a href={to} className="text-[#71757a] hover:text-[#dc2626]">
                    {label}
                  </a>
                ) : (
                  <Link to={to} className="text-[#71757a] hover:text-[#dc2626]">
                    {label}
                  </Link>
                )}
              </li>
            ))}
          </ul>
        </div>
      ))}
    </div>
    {/* (kept clear of the chat button in the bottom-right corner) */}
    <div className="mt-10 flex flex-col gap-2 border-t border-[#1f2128] pt-6 pb-14 md:pb-0 text-[12px] text-[#5e6673]">
      <p className="text-[#71757a]">© {new Date().getFullYear()} MetaTradeX</p>
      <p className="max-w-[760px] leading-relaxed">
        Demo trading uses play money at live prices and never places orders on an exchange. Market data is for
        information only and is not financial advice. Crypto prices are volatile.
      </p>
    </div>
  </footer>
);

export default Footer;
