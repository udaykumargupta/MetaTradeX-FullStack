import { Button } from "@/components/ui/button";
import { SheetClose } from "@/components/ui/sheet";
import { logout } from "@/State/Auth/Action";
import {
  ActivityLogIcon,
  BookmarkIcon,
  DashboardIcon,
  ExitIcon,
  EnterIcon,
  HomeIcon,
  PersonIcon,
  PlusIcon,
} from "@radix-ui/react-icons";
import { CandlestickChart, CreditCardIcon, LandmarkIcon, WalletIcon } from "lucide-react";

import { useDispatch } from "react-redux";
import { useNavigate } from "react-router-dom";
import useLoginGate from "@/hooks/useLoginGate";

// account: shown only when signed in; guest: only when signed out; neither: always.
const menu = [
  { name: "Home", path: "/", icon: <HomeIcon className="h-6 w-6" /> },
  { name: "Trade", path: "/market/bitcoin", icon: <CandlestickChart className="h-6 w-6" /> },
  {
    name: "Portfolio",
    account: true,
    path: "/portfolio",
    icon: <DashboardIcon className="h-6 w-6" />,
  },
  {
    name: "Watchlist",
    account: true,
    path: "/watchlist",
    icon: <BookmarkIcon className="h-6 w-6" />,
  },
  {
    name: "Activity",
    account: true,
    path: "/activity",
    icon: <ActivityLogIcon className="h-6 w-6" />,
  },
  { name: "Wallet", path: "/wallet", icon: <WalletIcon />, account: true },
  {
    name: "Payment Details",
    account: true,
    path: "/payment-details",
    icon: <LandmarkIcon className="h-6 w-6" />,
  },
  {
    name: "Withdrawal",
    account: true,
    path: "/withdrawal",
    icon: <CreditCardIcon className="h-6 w-6" />,
  },
  {
    name: "Profile",
    account: true,
    path: "/profile",
    icon: <PersonIcon className="h-6 w-6" />,
  },
  { name: "Logout", path: "/", icon: <ExitIcon className="h-6 w-6" />, account: true },
  { name: "Log in", path: "/signin", icon: <EnterIcon className="h-6 w-6" />, guest: true },
  { name: "Sign up", path: "/signup", icon: <PlusIcon className="h-6 w-6" />, guest: true },
];

const Sidebar = () => {
  const navigate = useNavigate();
  const dispatch = useDispatch();
  const { signedIn, toLogin } = useLoginGate();
  const handleLogout = () => {
    dispatch(logout());
  };
  const items = menu.filter((item) => (signedIn ? !item.guest : !item.account));
  return (
    <div className="mt-10 space-y-5">
      {items.map((item) => (
        <div key={item.name}>
          <SheetClose className="w-full">
            <Button
              variant="outline"
              className="flex items-center gap-5 py-6 w-full"
              onClick={() => {
                if (item.name === "Logout") handleLogout();
                else if (item.guest) toLogin(item.path);
                else navigate(item.path);
              }}
            >
              <span className="w-8">{item.icon}</span>
              <p>{item.name}</p>
            </Button>
          </SheetClose>
        </div>
      ))}
    </div>
  );
};

export default Sidebar;
