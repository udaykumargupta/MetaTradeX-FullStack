import { useEffect, useState } from "react";
import { useDispatch, useSelector } from "react-redux";
import { useLocation, useNavigate } from "react-router-dom";
import { CheckIcon, CopyIcon, ReloadIcon } from "@radix-ui/react-icons";
import { ArrowDownLeft, ArrowUpRight, FlaskConical, Landmark, Repeat, ShoppingCart } from "lucide-react";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import TopupForm from "./TopupForm";
import WithdrawalForm from "./WithdrawalForm";
import TransferForm from "./TransferForm";
import { depositMoney, getUserWallet, getWalletTransaction } from "@/State/Wallet/Action";
import { fmtNum } from "@/lib/marketData";

// The funding wallet, exchange style: balance with Deposit / Withdraw / Transfer, and the transaction history
// with type filters. A return from the payment page (?order_id=…) completes the deposit.

const TYPES = {
  ADD_MONEY: { label: "Deposit", credit: true, Icon: ArrowDownLeft },
  SELL_ASSET: { label: "Sell", credit: true, Icon: ShoppingCart },
  BUY_ASSET: { label: "Buy", credit: false, Icon: ShoppingCart },
  WITHDRAWAL: { label: "Withdrawal", credit: false, Icon: ArrowUpRight },
  WALLET_TRANSFER: { label: "Transfer", credit: false, Icon: Repeat },
};
const FILTERS = [
  ["all", "All"],
  ["ADD_MONEY", "Deposits"],
  ["WITHDRAWAL", "Withdrawals"],
  ["WALLET_TRANSFER", "Transfers"],
  ["trades", "Trades"],
];

function ActionDialog({ label, title, primary, children }) {
  return (
    <Dialog>
      <DialogTrigger asChild>
        <button
          type="button"
          className={`h-9 px-6 rounded-md text-[13px] font-semibold ${
            primary ? "bg-[#dc2626] text-white hover:bg-[#ef4444]" : "bg-[#1e2027] text-[#eaecef] hover:bg-[#2a2d35]"
          }`}
        >
          {label}
        </button>
      </DialogTrigger>
      <DialogContent className="bg-[#17181e] border-[#2a2d35]">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
        </DialogHeader>
        {children}
      </DialogContent>
    </Dialog>
  );
}

export const Wallet = () => {
  const dispatch = useDispatch();
  const navigate = useNavigate();
  const { wallet } = useSelector((store) => store);
  const query = new URLSearchParams(useLocation().search);
  const orderId = query.get("order_id");
  const paymentId = query.get("razorpay_payment_id") || query.get("payment_id");
  const [filter, setFilter] = useState("all");
  const [copied, setCopied] = useState(false);
  const jwt = localStorage.getItem("jwt");

  const refresh = () => {
    dispatch(getUserWallet(jwt));
    dispatch(getWalletTransaction({ jwt }));
  };

  useEffect(refresh, []); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (orderId) dispatch(depositMoney({ jwt, orderId, paymentId, navigate }));
  }, [orderId, paymentId]); // eslint-disable-line react-hooks/exhaustive-deps

  const copyId = async () => {
    try {
      await navigator.clipboard.writeText(String(wallet.userWallet?.id ?? ""));
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      /* clipboard blocked: nothing to do */
    }
  };

  const txs = [...(wallet.transactions || [])]
    .sort((a, b) => String(b.timestamp).localeCompare(String(a.timestamp)))
    .filter((t) =>
      filter === "all" ? true : filter === "trades" ? t.type === "BUY_ASSET" || t.type === "SELL_ASSET" : t.type === filter
    );

  return (
    <div className="min-h-[calc(100vh-4rem)] bg-[#0b0b0f] p-1 flex flex-col gap-1">
      <section className="bg-[#101014] rounded-md p-6">
        <div className="flex flex-wrap items-start justify-between gap-6">
          <div>
            <div className="flex items-center gap-3 text-[13px] text-[#71757a]">
              <span>Funding Account</span>
              <button
                type="button"
                onClick={copyId}
                title="Copy wallet ID"
                className="flex items-center gap-1 hover:text-[#eaecef]"
              >
                ID #{wallet.userWallet?.id ?? "--"}
                {copied ? <CheckIcon className="text-[#20b26c]" /> : <CopyIcon />}
              </button>
              <button type="button" onClick={refresh} aria-label="Refresh" className="hover:text-[#eaecef]">
                <ReloadIcon />
              </button>
            </div>
            <p className="mt-2 text-[32px] font-semibold text-[#eaecef] tabular-nums leading-tight">
              ${fmtNum(wallet.userWallet?.balance ?? 0, 2)} <span className="text-[14px] font-normal text-[#71757a]">USD</span>
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <ActionDialog label="Deposit" title="Top up your wallet" primary>
              <TopupForm />
            </ActionDialog>
            <ActionDialog label="Withdraw" title="Request a withdrawal">
              <WithdrawalForm />
            </ActionDialog>
            <ActionDialog label="Transfer" title="Transfer to another wallet">
              <TransferForm />
            </ActionDialog>
          </div>
        </div>
        <div className="mt-6 flex flex-wrap gap-6 text-[13px]">
          <button type="button" onClick={() => navigate("/payment-details")} className="flex items-center gap-2 text-[#adb1b8] hover:text-[#dc2626]">
            <Landmark size={15} /> Payment details
          </button>
          <button type="button" onClick={() => navigate("/withdrawal")} className="flex items-center gap-2 text-[#adb1b8] hover:text-[#dc2626]">
            <ArrowUpRight size={15} /> Withdrawal history
          </button>
          <button type="button" onClick={() => navigate("/portfolio")} className="flex items-center gap-2 text-[#adb1b8] hover:text-[#dc2626]">
            <ShoppingCart size={15} /> Portfolio
          </button>
          <button type="button" onClick={() => navigate("/testnet")} className="flex items-center gap-2 text-[#adb1b8] hover:text-[#dc2626]">
            <FlaskConical size={15} /> Bybit testnet
          </button>
        </div>
      </section>

      <section className="bg-[#101014] rounded-md">
        <div className="flex flex-wrap items-center justify-between gap-3 px-4 border-b border-[#1f2128]">
          <div className="flex gap-5" role="tablist">
            {FILTERS.map(([id, label]) => (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={filter === id}
                onClick={() => setFilter(id)}
                className={`h-11 text-[13px] font-medium border-b-2 ${
                  filter === id ? "text-[#eaecef] border-[#dc2626]" : "text-[#71757a] border-transparent hover:text-[#eaecef]"
                }`}
              >
                {label}
              </button>
            ))}
          </div>
          <span className="text-[12px] text-[#71757a]">{txs.length} records</span>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-[13px] tabular-nums">
            <thead>
              <tr className="text-[12px] text-[#71757a]">
                <th className="px-4 h-9 font-normal text-left">Type</th>
                <th className="px-4 h-9 font-normal text-left">Details</th>
                <th className="px-4 h-9 font-normal text-left">Time</th>
                <th className="px-4 h-9 font-normal text-right">Amount</th>
              </tr>
            </thead>
            <tbody>
              {txs.length === 0 && (
                <tr>
                  <td colSpan={4} className="py-16 text-center text-[#71757a]">
                    {wallet.loading ? "Loading history…" : "No transactions yet"}
                  </td>
                </tr>
              )}
              {txs.map((t, i) => {
                const meta = TYPES[t.type] || { label: t.type, credit: false, Icon: Repeat };
                const { Icon } = meta;
                return (
                  <tr key={t.id ?? i} className="h-14 border-t border-[#17181e] hover:bg-white/[0.03]">
                    <td className="px-4">
                      <span className="flex items-center gap-3">
                        <span
                          className={`h-8 w-8 rounded-full flex items-center justify-center ${
                            meta.credit ? "bg-[#20b26c]/15 text-[#20b26c]" : "bg-[#ef454a]/15 text-[#ef454a]"
                          }`}
                        >
                          <Icon size={15} />
                        </span>
                        <span className="text-[#eaecef]">{meta.label}</span>
                      </span>
                    </td>
                    <td className="px-4 text-[#adb1b8]">{t.purpose || t.description || "--"}</td>
                    <td className="px-4 text-[#adb1b8] whitespace-nowrap">
                      {t.timestamp ? new Date(t.timestamp).toLocaleString() : t.date || "--"}
                    </td>
                    <td className={`px-4 text-right font-medium ${meta.credit ? "text-[#20b26c]" : "text-[#ef454a]"}`}>
                      {meta.credit ? "+" : "-"}${fmtNum(t.amount, 2)}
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

export default Wallet;
