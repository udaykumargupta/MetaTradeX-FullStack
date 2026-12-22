import { useEffect, useState } from "react";
import { useDispatch, useSelector } from "react-redux";
import { useNavigate } from "react-router-dom";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import WithdrawalForm from "@/page/Wallet/WithdrawalForm";
import { getPaymentDetails, getWithdrawalHistory } from "@/State/Withdrawal/Action";
import { getUserWallet } from "@/State/Wallet/Action";
import { fmtNum } from "@/lib/marketData";
import { bankAccount, maskAccount } from "@/utils/maskAccount";

// Withdrawals, exchange style: balance and totals with a Withdraw button, then every request with its
// destination and status, filterable by status.

const STATUS = {
  PENDING: ["Processing", "bg-[#f7a600]/15 text-[#f7a600]"],
  SUCCESS: ["Completed", "bg-[#20b26c]/15 text-[#20b26c]"],
  DECLINE: ["Declined", "bg-[#ef454a]/15 text-[#ef454a]"],
};
const FILTERS = [
  ["all", "All"],
  ["PENDING", "Processing"],
  ["SUCCESS", "Completed"],
  ["DECLINE", "Declined"],
];

function Stat({ label, children }) {
  return (
    <div>
      <p className="text-[12px] text-[#71757a]">{label}</p>
      <p className="text-[18px] font-semibold text-[#eaecef] tabular-nums">{children}</p>
    </div>
  );
}

const Withdrawal = () => {
  const dispatch = useDispatch();
  const navigate = useNavigate();
  const { wallet, withdrawal } = useSelector((store) => store);
  const [filter, setFilter] = useState("all");

  useEffect(() => {
    const jwt = localStorage.getItem("jwt");
    dispatch(getWithdrawalHistory(jwt));
    dispatch(getUserWallet(jwt));
    dispatch(getPaymentDetails({ jwt }));
  }, [dispatch]);

  const all = [...(withdrawal.history || [])].sort((a, b) => String(b.date).localeCompare(String(a.date)));
  const rows = all.filter((w) => filter === "all" || w.status === filter);
  const sum = (status) => all.filter((w) => w.status === status).reduce((s, w) => s + Number(w.amount || 0), 0);
  const bank = bankAccount(withdrawal.paymentDetails);

  return (
    <div className="min-h-[calc(100vh-4rem)] bg-[#0b0b0f] p-1 flex flex-col gap-1">
      <section className="bg-[#101014] rounded-md p-6">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <h1 className="text-[20px] font-semibold text-[#eaecef]">Withdrawals</h1>
            <p className="mt-1 text-[13px] text-[#71757a]">
              {bank ? `Paid to ${bank.bankName} ${maskAccount(bank.accountNumber)}` : "Add a bank account to withdraw."}
            </p>
          </div>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => navigate("/payment-details")}
              className="h-9 px-4 rounded-md bg-[#1e2027] text-[13px] text-[#eaecef] hover:bg-[#2a2d35]"
            >
              Bank account
            </button>
            <Dialog>
              <DialogTrigger asChild>
                <button
                  type="button"
                  className="h-9 px-5 rounded-md bg-[#f7a600] text-[13px] font-semibold text-[#101014] hover:bg-[#ffb11a]"
                >
                  Withdraw
                </button>
              </DialogTrigger>
              <DialogContent className="bg-[#17181e] border-[#2a2d35]">
                <DialogHeader>
                  <DialogTitle>Withdraw to bank</DialogTitle>
                </DialogHeader>
                <WithdrawalForm />
              </DialogContent>
            </Dialog>
          </div>
        </div>
        <div className="mt-6 grid grid-cols-2 lg:grid-cols-3 gap-6">
          <Stat label="Available balance">${fmtNum(wallet.userWallet?.balance ?? 0, 2)}</Stat>
          <Stat label="Processing">${fmtNum(sum("PENDING"), 2)}</Stat>
          <Stat label="Withdrawn">${fmtNum(sum("SUCCESS"), 2)}</Stat>
        </div>
      </section>

      <section className="bg-[#101014] rounded-md">
        <div className="flex items-center justify-between gap-3 px-4 border-b border-[#1f2128]">
          <div className="flex gap-5" role="tablist">
            {FILTERS.map(([id, label]) => (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={filter === id}
                onClick={() => setFilter(id)}
                className={`h-11 text-[13px] font-medium border-b-2 ${
                  filter === id ? "text-[#eaecef] border-[#f7a600]" : "text-[#71757a] border-transparent hover:text-[#eaecef]"
                }`}
              >
                {label}
              </button>
            ))}
          </div>
          <span className="text-[12px] text-[#71757a]">{rows.length} records</span>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-[13px] tabular-nums">
            <thead>
              <tr className="text-[12px] text-[#71757a]">
                <th className="px-4 h-9 font-normal text-left">Time</th>
                <th className="px-4 h-9 font-normal text-left">To</th>
                <th className="px-4 h-9 font-normal text-right">Amount</th>
                <th className="px-4 h-9 font-normal text-right">Status</th>
              </tr>
            </thead>
            <tbody>
              {rows.length === 0 && (
                <tr>
                  <td colSpan={4} className="py-16 text-center text-[#71757a]">
                    {withdrawal.loading ? "Loading withdrawals…" : "No withdrawals yet"}
                  </td>
                </tr>
              )}
              {rows.map((w) => {
                const [label, cls] = STATUS[w.status] || [w.status, "bg-[#1e2027] text-[#adb1b8]"];
                return (
                  <tr key={w.id} className="h-14 border-t border-[#17181e] hover:bg-white/[0.03]">
                    <td className="px-4 text-[#adb1b8] whitespace-nowrap">{w.date ? new Date(w.date).toLocaleString() : "--"}</td>
                    <td className="px-4 text-[#eaecef]">{bank ? `${bank.bankName} ${maskAccount(bank.accountNumber)}` : "Bank"}</td>
                    <td className="px-4 text-right text-[#eaecef] font-medium">${fmtNum(w.amount, 2)}</td>
                    <td className="px-4 text-right">
                      <span className={`text-[12px] px-2 py-0.5 rounded ${cls}`}>{label}</span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
};

export default Withdrawal;
