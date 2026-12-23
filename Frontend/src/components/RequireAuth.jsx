import { useSelector } from "react-redux";
import { Navigate, useLocation } from "react-router-dom";

// Route guards.
// RequireAuth: account pages. Signed out → /signin, remembering this page so the log-in returns here. While a
// saved token is still being checked, a short loading line instead of bouncing a signed-in user to the log-in.
// GuestOnly: the log-in and sign-up screens. Already signed in → the page that asked for them, or home.

const Checking = () => (
  <p className="min-h-[calc(100vh-4rem)] bg-[#0b0b0f] pt-24 text-center text-[13px] text-[#71757a]">Loading…</p>
);

export const RequireAuth = ({ children }) => {
  const { user, error } = useSelector((s) => s.auth);
  const { pathname, search } = useLocation();
  if (user) return children;
  if (localStorage.getItem("jwt") && !error) return <Checking />;
  return <Navigate to="/signin" replace state={{ from: pathname + search }} />;
};

export const GuestOnly = ({ children }) => {
  const user = useSelector((s) => s.auth.user);
  const { state } = useLocation();
  return user ? <Navigate to={state?.from || "/"} replace /> : children;
};
