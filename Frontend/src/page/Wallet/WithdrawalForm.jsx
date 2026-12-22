import { useEffect, useState } from "react";
import { useDispatch, useSelector } from "react-redux";
import { useNavigate } from "react-router-dom";
import { Landmark } from "lucide-react";
import { DialogClose } from "@/components/ui/dialog";
import { getPaymentDetails, getWithdrawalHistory, withdrawalRequest } from "@/State/Withdrawal/Action";
import { getUserWallet } from "@/State/Wallet/Action";
import { fmtNum } from "@/lib/marketData";
import { bankAccount, maskAccount } from "@/utils/maskAccount";

// Request a withdrawal to the saved bank account: a whole-dollar amount up to the wallet balance.

const WithdrawalForm = () => {
  const dispatch = useDispatch();
  const navigate = useNavigate();
  const { wallet, withdrawal } = useSelector((store) => store);
  const [amount, setAmount] = useState("");
  const jwt = localStorage.getItem("jwt");
  const balance = Number(wallet.userWallet?.balance) || 0;
  const bank = bankAccount(withdrawal.paymentDetails);

  useEffect(() => {
    if (!bank) dispatch(getPaymentDetails({ jwt }));
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const value = Number(amount);
  const error =
    amount === "" ? null : !Number.isInteger(value) || value <= 0 ? "Enter a whole dollar amount" : value > balance ? "More than your balance" : null;
  const ok = !!bank && amount !== "" && !error;

  const submit = async () => {
    await dispatch(withdrawalRequest({ amount: value, jwt }));
    dispatch(getUserWallet(jwt));
    dispatch(getWithdrawalHistory(jwt));
  };

  return (
    <div className="flex flex-col gap-5 pt-2 text-[13px]">
      <div className="flex justify-between rounded-md bg-[#1e2027] px-4 py-3">
        <span className="text-[#71757a]">Available</span>
        <span className="text-[#eaecef] font-medium tabular-nums">${fmtNum(balance, 2)}</span>
      </div>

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
          <button
            type="button"
            onClick={() => setAmount(String(Math.floor(balance)))}
            className="text-[#f7a600] text-[12px] font-medium hover:underline"
          >
            Max
          </button>
        </span>
        {error && <span className="mt-1 block text-[12px] text-[#ef454a]">{error}</span>}
      </label>

      <div>
        <p className="mb-1.5 text-[#adb1b8]">To</p>
        {bank ? (
          <div className="flex items-center gap-3 rounded-md border border-[#2a2d35] px-4 py-3">
            <Landmark size={18} className="text-[#f7a600]" />
            <div>
              <p className="text-[14px] font-medium text-[#eaecef]">{bank.bankName}</p>
              <p className="text-[12px] text-[#71757a] tabular-nums">
                {maskAccount(bank.accountNumber)} · {bank.accountHolderName}
              </p>
            </div>
          </div>
        ) : (
          <div className="rounded-md border border-dashed border-[#2a2d35] px-4 py-3 text-[#71757a]">
            No bank account yet.{" "}
            <DialogClose asChild>
              <button type="button" onClick={() => navigate("/payment-details")} className="text-[#f7a600] hover:underline">
                Add one
              </button>
            </DialogClose>
          </div>
        )}
      </div>

      <DialogClose asChild>
        <button
          type="button"
          disabled={!ok}
          onClick={submit}
          className="h-11 rounded-md bg-[#f7a600] text-[14px] font-semibold text-[#101014] hover:bg-[#ffb11a] disabled:opacity-40"
        >
          Withdraw
        </button>
      </DialogClose>
      <p className="text-[12px] text-[#5e6673]">Withdrawals are reviewed before they are paid; you&apos;ll see the status in your history.</p>
    </div>
  );
};

export default WithdrawalForm;
