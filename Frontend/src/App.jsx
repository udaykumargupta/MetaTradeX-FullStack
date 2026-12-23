import { Outlet, Route, Routes } from "react-router-dom";
import Home from "./page/home/Home";
import Navbar from "./page/Navbar/Navbar";
import Portfolio from "./page/Portfolio/Portfolio";
import Wallet from "./page/Wallet/Wallet";
import Withdrawal from "./page/Withdrawal/Withdrawal";
import PaymentDetails from "./page/PaymentDetails/PaymentDetails";
import Watchlist from "./page/Watchlist/Watchlist";
import StockDetails from "./page/StockDetails/StockDetails";
import Profile from "./page/Profile/Profile";
import SearchCoin from "./page/Search/SearchCoin";
import NotFound from "./page/NotFound/NotFound";
import Activity from "./page/Activity/Activity";
import Auth from "./page/Auth/Auth";
import { useDispatch, useSelector } from "react-redux";
import { useEffect } from "react";
import { getUser } from "./State/Auth/Action";
import ForgotPasswordForm from "./page/Auth/ForgotPasswordForm";
import ResetPasswordForm from "./page/Auth/ResetPasswordForm";
import TwoFactorAuthForm from "./page/Profile/TwoFactorAuthForm";
import WithdrawalAdmin from "./page/Admin/WithdrawalAdmin";
import TestnetConnect from "./page/Testnet/TestnetConnect";
import { GuestOnly, RequireAuth } from "./components/RequireAuth";


function App() {
  const { auth } = useSelector(store => store);
  const dispatch = useDispatch();

  // Signed in = a token that the server accepts; without one the visitor browses signed out.
  useEffect(() => {
    const jwt = auth.jwt || localStorage.getItem("jwt");
    if (jwt) dispatch(getUser(jwt));
  }, [auth.jwt]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <Routes>
      {/* Log-in screens (their own full-page layout) */}
      <Route path="/signin" element={<GuestOnly><Auth /></GuestOnly>} />
      <Route path="/signup" element={<GuestOnly><Auth /></GuestOnly>} />
      <Route path="/forgot-password" element={<ForgotPasswordForm />} />
      <Route path="/reset-password" element={<ResetPasswordForm />} />
      <Route path="/two-factor-auth" element={<TwoFactorAuthForm />} />

      <Route element={<WithNavbar />}>
        {/* Public, as on any exchange: markets, coin search and the trade screen (its order panel asks to log in) */}
        <Route path="/" element={<Home />} />
        <Route path="/market/:id" element={<StockDetails />} />
        <Route path="/search" element={<SearchCoin />} />

        {/* Account pages: signed-out visitors go to log in, then come back */}
        <Route path="/portfolio" element={<RequireAuth><Portfolio /></RequireAuth>} />
        <Route path="/activity" element={<RequireAuth><Activity /></RequireAuth>} />
        <Route path="/wallet" element={<RequireAuth><Wallet /></RequireAuth>} />
        <Route path="/withdrawal" element={<RequireAuth><Withdrawal /></RequireAuth>} />
        <Route path="/payment-details" element={<RequireAuth><PaymentDetails /></RequireAuth>} />
        <Route path="/watchlist" element={<RequireAuth><Watchlist /></RequireAuth>} />
        <Route path="/profile" element={<RequireAuth><Profile /></RequireAuth>} />
        <Route path="/admin/withdrawal" element={<RequireAuth><WithdrawalAdmin /></RequireAuth>} />
        <Route path="/testnet" element={<RequireAuth><TestnetConnect /></RequireAuth>} />
        <Route path="*" element={<NotFound />} />
      </Route>
    </Routes>
  );
}

const WithNavbar = () => (
  <>
    <Navbar />
    <Outlet />
  </>
);

export default App;
