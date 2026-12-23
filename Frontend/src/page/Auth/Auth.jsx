import { useLocation, useNavigate } from "react-router-dom";
import AuthShell from "./AuthShell";
import SigninForm from "./SigninForm";
import SignupForm from "./SignupForm";

// Log in / Sign up, switched by tabs (and the URL: /signup shows Sign up, anything else Log in). Switching keeps
// the page that asked for the log-in (location.state.from), so either form returns there.

const Auth = () => {
  const navigate = useNavigate();
  const { pathname, state } = useLocation();
  const signup = pathname === "/signup";

  return (
    <AuthShell>
      <div className="flex gap-6 mb-8 border-b border-[#1f2128]" role="tablist">
        {[
          ["/signin", "Log in", !signup],
          ["/signup", "Sign up", signup],
        ].map(([to, label, active]) => (
          <button
            key={to}
            type="button"
            role="tab"
            aria-selected={active}
            onClick={() => navigate(to, { state, replace: true })}
            className={`h-11 text-[18px] font-semibold border-b-2 -mb-px ${
              active ? "text-[#eaecef] border-[#dc2626]" : "text-[#71757a] border-transparent hover:text-[#eaecef]"
            }`}
          >
            {label}
          </button>
        ))}
      </div>
      {signup ? <SignupForm /> : <SigninForm />}
    </AuthShell>
  );
};

export default Auth;
