import { useState } from "react";
import { useDispatch, useSelector } from "react-redux";
import { CreditCard, Zap } from "lucide-react";
import { paymentHandler } from "@/State/Wallet/Action";

// Top up the wallet: a whole-dollar amount (quick picks or typed) and a payment provider; Continue opens the
// provider's payment page, which brings you back to the wallet to finish the deposit.

const QUICK = [100, 500, 1000, 5000];
const METHODS = [
  ["RAZORPAY", "Razorpay", "UPI, cards, net banking", Zap],
  ["STRIPE", "Stripe", "International cards", CreditCard],
];

const TopupForm = () => {
  const dispatch = useDispatch();
  const { wallet } = useSelector((s) => s);
  const [amount, setAmount] = useState("");
  const [method, setMethod] = useState("RAZORPAY");
  const [sent, setSent] = useState(false);

  const value = Number(amount);
  const error = amount === "" ? null : !Number.isInteger(value) || value <= 0 ? "Enter a whole dollar amount" : null;
  const busy = sent && wallet.loading;
  const failed = sent && !wallet.loading && wallet.error;

  const submit = (e) => {
    e.preventDefault();
    if (amount === "" || error) return;
    setSent(true);
    dispatch(paymentHandler({ jwt: localStorage.getItem("jwt"), paymentMethod: method, amount: value }));
  };

  return (
    <form onSubmit={submit} className="flex flex-col gap-5 pt-2 text-[13px]" noValidate>
      <label className="block">
        <span className="mb-1.5 block text-[#adb1b8]">Amount</span>
        <span
          className={`flex items-center h-12 px-3 rounded-md bg-[#1e2027] border ${
            error ? "border-[#ef454a]" : "border-transparent focus-within:border-[#f7a600]"
          }`}
        >
          <span className="text-[#71757a] mr-1">$</span>
          <input
            type="number"
            inputMode="numeric"
            min="1"
            step="1"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            placeholder="0"
            className="flex-1 min-w-0 bg-transparent text-[18px] text-[#eaecef] outline-none [appearance:textfield] tabular-nums"
          />
          <span className="text-[#71757a]">USD</span>
        </span>
        {error && <span className="mt-1 block text-[12px] text-[#ef454a]">{error}</span>}
      </label>

      <div className="grid grid-cols-4 gap-2">
        {QUICK.map((q) => (
          <button
            key={q}
            type="button"
            onClick={() => setAmount(String(q))}
            className={`h-8 rounded-md text-[12px] ${
              value === q ? "bg-[#f7a600]/15 text-[#f7a600]" : "bg-[#1e2027] text-[#adb1b8] hover:text-[#eaecef]"
            }`}
          >
            ${q.toLocaleString("en-US")}
          </button>
        ))}
      </div>

      <div>
        <p className="mb-1.5 text-[#adb1b8]">Pay with</p>
        <div className="grid grid-cols-2 gap-2" role="radiogroup" aria-label="Payment method">
          {METHODS.map(([id, name, note, Icon]) => (
            <button
              key={id}
              type="button"
              role="radio"
              aria-checked={method === id}
              onClick={() => setMethod(id)}
              className={`flex items-center gap-3 rounded-md border px-3 py-3 text-left ${
                method === id ? "border-[#f7a600] bg-[#f7a600]/5" : "border-[#2a2d35] hover:border-[#5e6673]"
              }`}
            >
              <Icon size={18} className={method === id ? "text-[#f7a600]" : "text-[#71757a]"} />
              <span>
                <span className="block text-[14px] font-medium text-[#eaecef]">{name}</span>
                <span className="block text-[11px] text-[#71757a]">{note}</span>
              </span>
            </button>
          ))}
        </div>
      </div>

      {failed && <p className="text-[#ef454a]">Couldn&apos;t start the payment. Please try again.</p>}
      <button
        type="submit"
        disabled={amount === "" || !!error || busy}
        className="h-11 rounded-md bg-[#f7a600] text-[14px] font-semibold text-[#101014] hover:bg-[#ffb11a] disabled:opacity-40"
      >
        {busy ? "Opening payment page…" : `Continue to ${METHODS.find(([id]) => id === method)[1]}`}
      </button>
      <p className="text-[12px] text-[#5e6673]">You&apos;ll pay on the provider&apos;s page; the balance updates when you return.</p>
    </form>
  );
};

export default TopupForm;
