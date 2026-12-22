import { useEffect, useState } from "react";
import { useDispatch, useSelector } from "react-redux";
import { useNavigate } from "react-router-dom";
import { Landmark, Pencil, ShieldCheck } from "lucide-react";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import PaymentDetailsform from "./PaymentDetailsform";
import { addPaymentDetails, getPaymentDetails } from "@/State/Withdrawal/Action";
import { bankAccount, maskAccount } from "@/utils/maskAccount";

// The bank account withdrawals are paid to, shown as a card (account number masked) with Add / Edit.

const PaymentDetails = () => {
  const { withdrawal } = useSelector((store) => store);
  const dispatch = useDispatch();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const details = bankAccount(withdrawal.paymentDetails);

  useEffect(() => {
    dispatch(getPaymentDetails({ jwt: localStorage.getItem("jwt") }));
  }, [dispatch]);

  const save = async (paymentDetails) => {
    const jwt = localStorage.getItem("jwt");
    await dispatch(addPaymentDetails({ paymentDetails, jwt }));
    dispatch(getPaymentDetails({ jwt }));
    setOpen(false);
  };

  return (
    <div className="min-h-[calc(100vh-4rem)] bg-[#0b0b0f] p-1">
      <section className="bg-[#101014] rounded-md p-6">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <h1 className="text-[20px] font-semibold text-[#eaecef]">Payment Details</h1>
            <p className="mt-1 text-[13px] text-[#71757a]">The bank account your withdrawals are paid to.</p>
          </div>
          {details && (
            <button
              type="button"
              onClick={() => setOpen(true)}
              className="h-9 px-4 flex items-center gap-2 rounded-md bg-[#1e2027] text-[13px] text-[#eaecef] hover:bg-[#2a2d35]"
            >
              <Pencil size={14} /> Edit
            </button>
          )}
        </div>

        <div className="mt-6 grid gap-6 lg:grid-cols-[420px_minmax(0,1fr)]">
          {details ? (
            <div className="relative overflow-hidden rounded-xl p-6 h-[220px] flex flex-col justify-between bg-gradient-to-br from-[#2a2d35] via-[#1e2027] to-[#17181e] border border-[#2a2d35]">
              <div className="absolute -right-10 -top-10 h-40 w-40 rounded-full bg-[#f7a600]/10" aria-hidden="true" />
              <div className="flex items-center justify-between">
                <span className="flex items-center gap-2 text-[15px] font-semibold text-[#eaecef]">
                  <Landmark size={18} className="text-[#f7a600]" /> {details.bankName}
                </span>
                <span className="text-[11px] px-2 py-0.5 rounded bg-[#20b26c]/15 text-[#20b26c]">Default</span>
              </div>
              <p className="text-[22px] tracking-[0.15em] text-[#eaecef] tabular-nums">{maskAccount(details.accountNumber)}</p>
              <div className="flex justify-between text-[12px]">
                <span>
                  <span className="block text-[#71757a]">Account holder</span>
                  <span className="text-[#eaecef]">{details.accountHolderName}</span>
                </span>
                <span className="text-right">
                  <span className="block text-[#71757a]">IFSC</span>
                  <span className="text-[#eaecef]">{details.ifsc}</span>
                </span>
              </div>
            </div>
          ) : (
            <div className="rounded-xl border border-dashed border-[#2a2d35] h-[220px] flex flex-col items-center justify-center gap-3 text-center px-6">
              <Landmark size={28} className="text-[#5e6673]" />
              <p className="text-[14px] text-[#eaecef]">No bank account yet</p>
              <p className="text-[12px] text-[#71757a]">Add one to withdraw from your wallet.</p>
              <button
                type="button"
                onClick={() => setOpen(true)}
                className="mt-1 h-9 px-5 rounded-md bg-[#f7a600] text-[13px] font-semibold text-[#101014] hover:bg-[#ffb11a]"
              >
                Add bank account
              </button>
            </div>
          )}

          <div className="flex flex-col gap-4 text-[13px]">
            <div className="flex gap-3 rounded-md bg-[#17181e] p-4">
              <ShieldCheck size={18} className="shrink-0 text-[#f7a600]" />
              <p className="text-[#adb1b8]">
                Withdrawals go only to this account. Check the account number and IFSC before saving — money sent to a
                wrong account may not come back.
              </p>
            </div>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => navigate("/wallet")}
                className="h-9 px-4 rounded-md bg-[#1e2027] text-[#eaecef] hover:bg-[#2a2d35]"
              >
                Go to wallet
              </button>
              <button
                type="button"
                onClick={() => navigate("/withdrawal")}
                className="h-9 px-4 rounded-md bg-[#1e2027] text-[#eaecef] hover:bg-[#2a2d35]"
              >
                Withdrawal history
              </button>
            </div>
          </div>
        </div>
      </section>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="bg-[#17181e] border-[#2a2d35]">
          <DialogHeader>
            <DialogTitle>{details ? "Edit bank account" : "Add bank account"}</DialogTitle>
          </DialogHeader>
          <PaymentDetailsform initialData={details} onSubmit={save} />
        </DialogContent>
      </Dialog>
    </div>
  );
};

export default PaymentDetails;
