import { forwardRef, useState } from "react";
import { EyeClosedIcon, EyeOpenIcon } from "@radix-ui/react-icons";

// Inputs and buttons shared by the sign-in, sign-up, password and 2FA screens.

export const AuthInput = forwardRef(function AuthInput({ label, type = "text", error, ...props }, ref) {
  const [show, setShow] = useState(false);
  const password = type === "password";
  return (
    <label className="block">
      {label && <span className="mb-1.5 block text-[13px] text-[#adb1b8]">{label}</span>}
      <span
        className={`flex items-center h-11 px-3 rounded-md bg-[#1e2027] border ${
          error ? "border-[#ef454a]" : "border-transparent focus-within:border-[#f7a600]"
        }`}
      >
        <input
          ref={ref}
          type={password && show ? "text" : type}
          className="flex-1 min-w-0 bg-transparent text-[14px] text-[#eaecef] placeholder-[#5e6673] outline-none"
          {...props}
        />
        {password && (
          <button
            type="button"
            onClick={() => setShow((s) => !s)}
            aria-label={show ? "Hide password" : "Show password"}
            className="ml-2 text-[#71757a] hover:text-[#eaecef]"
          >
            {show ? <EyeOpenIcon /> : <EyeClosedIcon />}
          </button>
        )}
      </span>
      {error && <span className="mt-1 block text-[12px] text-[#ef454a]">{error}</span>}
    </label>
  );
});

export function SubmitButton({ loading, children }) {
  return (
    <button
      type="submit"
      disabled={loading}
      className="w-full h-11 rounded-md bg-[#f7a600] text-[14px] font-semibold text-[#101014] hover:bg-[#ffb11a] disabled:opacity-50"
    >
      {loading ? "Please wait…" : children}
    </button>
  );
}

export function FormNote({ error, children }) {
  if (!children) return null;
  return <p className={`text-[13px] ${error ? "text-[#ef454a]" : "text-[#20b26c]"}`}>{children}</p>;
}
