import { useSelector } from "react-redux";
import { useLocation, useNavigate } from "react-router-dom";

// Signed-out visitors can browse markets and charts; anything that needs an account (trading, favourites,
// the wallet) sends them to log in and, once they have, back to this page.
//   signedIn      a user is loaded
//   toLogin(path) go to /signin (or /signup) remembering this page
//   gate(fn)      fn when signed in, else toLogin()
export default function useLoginGate() {
  const signedIn = useSelector((s) => Boolean(s.auth.user));
  const navigate = useNavigate();
  const { pathname, search } = useLocation();

  const toLogin = (path = "/signin") => navigate(path, { state: { from: pathname + search } });
  const gate =
    (fn) =>
    (...args) =>
      signedIn ? fn(...args) : toLogin();

  return { signedIn, toLogin, gate };
}
