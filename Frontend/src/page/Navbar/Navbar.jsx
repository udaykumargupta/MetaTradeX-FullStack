import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetTrigger } from "@/components/ui/sheet";
import { DragHandleHorizontalIcon, MagnifyingGlassIcon } from "@radix-ui/react-icons";
import { useState } from "react";
import Sidebar from "./Sidebar";
import { useSelector } from "react-redux";
import { NavLink, useNavigate } from "react-router-dom";
import useLoginGate from "@/hooks/useLoginGate";

// The top bar, in the exchange's style: logo, the main sections, coin search, then Deposit and the account, or
// Log In / Sign Up for a signed-out visitor (who sees only the public sections).

const LINKS = [
  ["/", "Markets"],
  ["/market/bitcoin", "Trade"],
];
const ACCOUNT_LINKS = [
  ["/portfolio", "Portfolio"],
  ["/watchlist", "Watchlist"],
  ["/activity", "Orders"],
  ["/wallet", "Wallet"],
];

const Logo = () => (
  <span className="text-[17px] font-bold tracking-tight">
    <span className="text-[#f7a600]">Meta</span>
    <span className="text-[#eaecef]">TradeX</span>
  </span>
);

const Navbar = () => {
  const { auth } = useSelector((store) => store);
  const navigate = useNavigate();
  const { signedIn, toLogin } = useLoginGate();
  const links = [
    ...LINKS,
    ...(signedIn ? ACCOUNT_LINKS : []),
    ...(auth.user?.role === "ROLE_ADMIN" ? [["/admin/withdrawal", "Admin"]] : []),
  ];
  const [coinId, setCoinId] = useState("");

  const handleSearch = (e) => {
    e.preventDefault();
    const id = coinId.trim().toLowerCase();
    if (id) navigate(`/market/${encodeURIComponent(id)}`);
  };

  return (
    <div className="sticky top-0 z-50 flex items-center justify-between gap-4 h-16 px-4 bg-[#0b0b0f] border-b border-[#1f2128]">
      <div className="flex items-center gap-6 min-w-0">
        <Sheet>
          <SheetTrigger asChild>
            <button
              type="button"
              aria-label="Menu"
              className="h-9 w-9 flex items-center justify-center rounded-md text-[#adb1b8] hover:bg-white/5"
            >
              <DragHandleHorizontalIcon className="h-5 w-5" />
            </button>
          </SheetTrigger>
          <SheetContent className="w-72 border-r-0 flex flex-col justify-center" side="left">
            <SheetHeader>
              <SheetTitle className="flex justify-center">
                <Logo />
              </SheetTitle>
            </SheetHeader>
            <Sidebar />
          </SheetContent>
        </Sheet>
        <button type="button" onClick={() => navigate("/")} className="shrink-0">
          <Logo />
        </button>
        <nav className="hidden lg:flex items-center gap-5 text-[14px]">
          {links.map(([to, label]) => (
            <NavLink
              key={to}
              to={to}
              end={to === "/"}
              className={({ isActive }) =>
                isActive ? "text-[#f7a600] font-medium" : "text-[#eaecef] hover:text-[#f7a600]"
              }
            >
              {label}
            </NavLink>
          ))}
        </nav>
      </div>

      <div className="flex items-center gap-3">
        <form
          onSubmit={handleSearch}
          className="hidden sm:flex items-center gap-2 h-9 w-56 px-3 rounded-full bg-[#1e2027] border border-transparent focus-within:border-[#f7a600]"
        >
          <MagnifyingGlassIcon className="h-4 w-4 text-[#71757a] shrink-0" />
          <input
            type="text"
            placeholder="Search coin (e.g. bitcoin)"
            value={coinId}
            onChange={(e) => setCoinId(e.target.value)}
            className="flex-1 min-w-0 bg-transparent text-[13px] text-[#eaecef] placeholder-[#71757a] outline-none"
          />
        </form>
        {signedIn ? (
          <>
            <button
              type="button"
              onClick={() => navigate("/wallet")}
              className="h-8 px-4 rounded-md bg-[#f7a600] text-[13px] font-semibold text-[#101014] hover:bg-[#ffb11a]"
            >
              Deposit
            </button>
            <button type="button" onClick={() => navigate("/profile")} title={auth.user?.fullName} aria-label="Profile">
              <Avatar className="h-8 w-8">
                <AvatarFallback className="bg-[#1e2027] text-[#eaecef] text-sm font-semibold">
                  {auth.user?.fullName?.[0]?.toUpperCase()}
                </AvatarFallback>
              </Avatar>
            </button>
          </>
        ) : (
          <>
            <button
              type="button"
              onClick={() => toLogin("/signin")}
              className="h-8 px-3 text-[13px] font-semibold text-[#eaecef] hover:text-[#f7a600]"
            >
              Log In
            </button>
            <button
              type="button"
              onClick={() => toLogin("/signup")}
              className="h-8 px-4 rounded-md bg-[#f7a600] text-[13px] font-semibold text-[#101014] hover:bg-[#ffb11a]"
            >
              Sign Up
            </button>
          </>
        )}
      </div>
    </div>
  );
};

export default Navbar;
