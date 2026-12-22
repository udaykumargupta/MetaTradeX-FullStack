import { useState } from "react";
import { useDispatch, useSelector, useStore } from "react-redux";
import { transferMoney, getUserWallet, getWalletTransaction } from "@/State/Wallet/Action";
import { fmtNum } from "@/lib/marketData";

// Send money to another MetaTradeX wallet by its wallet ID: a whole-dollar amount up to the balance and an
// optional note. The dialog stays open to show the result.

const TransferForm = () => {
  const dispatch = useDispatch();
  const store = useStore();
  const { wallet } = useSelector((s) => s);
  const [form, setForm] = useState({ amount: "", walletId: "", purpose: "" });
  const [sent, setSent] = useState(null); // the transfer last sent and its outcome: { amount, to, ok? }
  const balance = Number(wallet.userWallet?.balance) || 0;
  const ownId = String(wallet.userWallet?.id ?? "");

  const set = (e) => {
    setSent(null);
    setForm({ ...form, [e.target.name]: e.target.value });
  };

  const value = Number(form.amount);
  const id = form.walletId.trim().replace(/^#/, "");
  const errors = {
    amount:
      form.amount === ""
        ? null
        : !Number.isInteger(value) || value <= 0
          ? "Enter a whole dollar amount"
          : value > balance
            ? "More than your balance"
            : null,
    walletId: id === "" ? null : !/^\d+$/.test(id) ? "Wallet IDs are numbers" : id === ownId ? "That's your own wallet" : null,
  };
  const ok = form.amount !== "" && id !== "" && !errors.amount && !errors.walletId;
  const busy = !!sent && sent.ok === undefined;

  const submit = async (e) => {
    e.preventDefault();
    if (!ok) return;
    const jwt = localStorage.getItem("jwt");
    setSent({ amount: value, to: id });
    await dispatch(transferMoney({ jwt, walletId: id, reqData: { amount: value, purpose: form.purpose.trim() } }));
    const ok = !store.getState().wallet.error; // read before the refreshes below clear it
    setSent({ amount: value, to: id, ok });
    if (ok) {
      setForm({ amount: "", walletId: "", purpose: "" });
      dispatch(getUserWallet(jwt));
      dispatch(getWalletTransaction({ jwt }));
    }
  };

  const field = (name, label, props, err) => (
    <label className="block">
      <span className="mb-1.5 block text-[#adb1b8]">{label}</span>
      <span
        className={`flex items-center h-11 px-3 rounded-md bg-[#1e2027] border ${
          err ? "border-[#ef454a]" : "border-transparent focus-within:border-[#f7a600]"
        }`}
      >
        {props.prefix && <span className="text-[#71757a] mr-1">{props.prefix}</span>}
        <input
          name={name}
          value={form[name]}
          onChange={set}
          className="flex-1 min-w-0 bg-transparent text-[14px] text-[#eaecef] placeholder-[#5e6673] outline-none [appearance:textfield] tabular-nums"
          {...props.input}
        />
        {props.suffix}
      </span>
      {err && <span className="mt-1 block text-[12px] text-[#ef454a]">{err}</span>}
    </label>
  );

  return (
    <form onSubmit={submit} className="flex flex-col gap-5 pt-2 text-[13px]" noValidate>
      <div className="flex justify-between rounded-md bg-[#1e2027] px-4 py-3">
        <span className="text-[#71757a]">Available</span>
        <span className="text-[#eaecef] font-medium tabular-nums">${fmtNum(balance, 2)}</span>
      </div>
      {field(
        "walletId",
        "To wallet ID",
        { prefix: "#", input: { inputMode: "numeric", placeholder: "Recipient's wallet ID", autoComplete: "off" } },
        errors.walletId
      )}
      {field(
        "amount",
        "Amount",
        {
          prefix: "$",
          input: { type: "number", inputMode: "numeric", min: "1", step: "1", placeholder: "0" },
          suffix: (
            <button
              type="button"
              onClick={() => set({ target: { name: "amount", value: String(Math.floor(balance)) } })}
              className="text-[#f7a600] text-[12px] font-medium hover:underline"
            >
              Max
            </button>
          ),
        },
        errors.amount
      )}
      {field("purpose", "Note (optional)", { input: { placeholder: "What's it for?", maxLength: 100 } })}

      {sent && sent.ok !== undefined && (
        <p className={sent.ok ? "text-[#20b26c]" : "text-[#ef454a]"}>
          {sent.ok
            ? `Sent $${fmtNum(sent.amount, 2)} to wallet #${sent.to}.`
            : "The transfer failed. Check the wallet ID and try again."}
        </p>
      )}
      <button
        type="submit"
        disabled={!ok || busy}
        className="h-11 rounded-md bg-[#f7a600] text-[14px] font-semibold text-[#101014] hover:bg-[#ffb11a] disabled:opacity-40"
      >
        {busy ? "Sending…" : "Send"}
      </button>
      <p className="text-[12px] text-[#5e6673]">Transfers between wallets are instant and can&apos;t be undone.</p>
    </form>
  );
};

export default TransferForm;
