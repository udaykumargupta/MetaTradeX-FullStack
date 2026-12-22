import { useState } from "react";
import { useDispatch, useSelector } from "react-redux";
import { useNavigate } from "react-router-dom";
import axios from "axios";
import { EnvelopeClosedIcon, ExitIcon, LockClosedIcon } from "@radix-ui/react-icons";
import { Landmark, ShieldCheck, Wallet } from "lucide-react";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import AccountVerificationForm from "./AccountVerificationForm";
import { disableTwoFactorAuth, getUser, logout } from "@/State/Auth/Action";
import { API_BASE_URL } from "@/config/api";

// Account & security, exchange style: who you are, then security settings (two-factor authentication on or
// off via an emailed code) and shortcuts to payment details and the wallet.

const maskEmail = (email = "") => {
  const [name, domain] = email.split("@");
  if (!domain) return email;
  return `${name.slice(0, 2)}${"*".repeat(Math.max(1, name.length - 2))}@${domain}`;
};

function Row({ icon, title, text, status, children }) {
  return (
    <div className="flex flex-wrap items-center gap-4 px-6 py-5 border-t border-[#1f2128] first:border-t-0">
      <span className="h-10 w-10 shrink-0 rounded-full bg-[#1e2027] text-[#adb1b8] flex items-center justify-center">{icon}</span>
      <div className="flex-1 min-w-[180px]">
        <p className="text-[14px] font-medium text-[#eaecef]">{title}</p>
        <p className="text-[12px] text-[#71757a]">{text}</p>
      </div>
      {status}
      <div className="w-32 flex justify-end">{children}</div>
    </div>
  );
}

const btn = "h-8 px-4 rounded-md text-[13px] font-medium";

const Profile = () => {
  const { auth } = useSelector((store) => store);
  const dispatch = useDispatch();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [note, setNote] = useState(null); // { ok, text }
  const user = auth.user;
  const twoFactor = !!user?.twoFactorAuth?.enabled;
  const token = () => localStorage.getItem("jwt");

  // Turning 2FA on: email a code, then verify it in the dialog.
  const startEnable = async () => {
    setNote(null);
    try {
      await axios.post(`${API_BASE_URL}/api/users/verification/EMAIL/send-otp`, {}, { headers: { Authorization: `Bearer ${token()}` } });
      setOpen(true);
    } catch {
      setNote({ ok: false, text: "Couldn't send the verification code. Please try again." });
    }
  };

  const verify = async (otp) => {
    try {
      await axios.patch(`${API_BASE_URL}/api/users/enable-two-factor/verify-otp/${otp}`, {}, { headers: { Authorization: `Bearer ${token()}` } });
      dispatch(getUser(token()));
      setOpen(false);
      setNote({ ok: true, text: "Two-factor authentication is on." });
    } catch {
      setNote({ ok: false, text: "That code didn't work. Try again." });
    }
  };

  const disable = async () => {
    await dispatch(disableTwoFactorAuth(token()));
    dispatch(getUser(token()));
    setNote({ ok: true, text: "Two-factor authentication is off." });
  };

  const badge = (on, onText, offText) => (
    <span
      className={`text-[12px] px-2 py-0.5 rounded ${on ? "bg-[#20b26c]/15 text-[#20b26c]" : "bg-[#f7a600]/15 text-[#f7a600]"}`}
    >
      {on ? onText : offText}
    </span>
  );

  return (
    <div className="min-h-[calc(100vh-4rem)] bg-[#0b0b0f] p-1 flex flex-col gap-1">
      <section className="bg-[#101014] rounded-md p-6 flex flex-wrap items-center gap-5">
        <span className="h-16 w-16 rounded-full bg-[#f7a600] text-[#101014] text-[26px] font-bold flex items-center justify-center">
          {user?.fullName?.[0]?.toUpperCase() || "?"}
        </span>
        <div className="flex-1 min-w-0">
          <p className="text-[20px] font-semibold text-[#eaecef]">{user?.fullName}</p>
          <p className="text-[13px] text-[#71757a]">{user?.email}</p>
          <div className="mt-2 flex flex-wrap gap-2 text-[12px]">
            <span className="px-2 py-0.5 rounded bg-[#1e2027] text-[#adb1b8]">UID {user?.id ?? "--"}</span>
            <span className="px-2 py-0.5 rounded bg-[#1e2027] text-[#adb1b8]">
              {user?.role === "ROLE_ADMIN" ? "Admin" : "Customer"}
            </span>
            {badge(twoFactor, "2FA on", "2FA off")}
          </div>
        </div>
        <button
          type="button"
          onClick={() => {
            dispatch(logout());
            navigate("/");
          }}
          className={`${btn} flex items-center gap-2 bg-[#1e2027] text-[#eaecef] hover:bg-[#2a2d35]`}
        >
          <ExitIcon /> Log out
        </button>
      </section>

      <section className="bg-[#101014] rounded-md">
        <h2 className="px-6 pt-5 pb-3 text-[16px] font-semibold text-[#eaecef]">Security</h2>
        <Row icon={<EnvelopeClosedIcon />} title="Email" text="Used to log in and to receive verification codes" status={<span className="text-[13px] text-[#adb1b8]">{maskEmail(user?.email)}</span>} />
        <Row
          icon={<ShieldCheck size={16} />}
          title="Two-factor authentication"
          text="Ask for a code from your email every time you log in"
          status={badge(twoFactor, "On", "Off")}
        >
          {twoFactor ? (
            <AlertDialog>
              <AlertDialogTrigger asChild>
                <button type="button" className={`${btn} bg-[#1e2027] text-[#ef454a] hover:bg-[#2a2d35]`}>
                  Turn off
                </button>
              </AlertDialogTrigger>
              <AlertDialogContent className="bg-[#17181e] border-[#2a2d35]">
                <AlertDialogHeader>
                  <AlertDialogTitle>Turn off two-factor authentication?</AlertDialogTitle>
                  <AlertDialogDescription>Logging in will only need your password.</AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogCancel>Cancel</AlertDialogCancel>
                  <AlertDialogAction onClick={disable} className="bg-[#ef454a] text-white hover:bg-[#ef454a]/90">
                    Turn off
                  </AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
          ) : (
            <button type="button" onClick={startEnable} className={`${btn} bg-[#f7a600] text-[#101014] hover:bg-[#ffb11a]`}>
              Turn on
            </button>
          )}
        </Row>
        <Row icon={<LockClosedIcon />} title="Login password" text="Forgot it? Log out and use “Forgot password?” to reset it with an email code" />
        {note && <p className={`px-6 pb-4 text-[13px] ${note.ok ? "text-[#20b26c]" : "text-[#ef454a]"}`}>{note.text}</p>}
      </section>

      <section className="bg-[#101014] rounded-md">
        <h2 className="px-6 pt-5 pb-3 text-[16px] font-semibold text-[#eaecef]">Account</h2>
        <Row icon={<Landmark size={16} />} title="Payment details" text="The bank account withdrawals are paid to">
          <button type="button" onClick={() => navigate("/payment-details")} className={`${btn} bg-[#1e2027] text-[#eaecef] hover:bg-[#2a2d35]`}>
            Manage
          </button>
        </Row>
        <Row icon={<Wallet size={16} />} title="Wallet" text="Balance, deposits, withdrawals and transfers">
          <button type="button" onClick={() => navigate("/wallet")} className={`${btn} bg-[#1e2027] text-[#eaecef] hover:bg-[#2a2d35]`}>
            Open
          </button>
        </Row>
      </section>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="bg-[#17181e] border-[#2a2d35]">
          <DialogHeader>
            <DialogTitle>Verify your email</DialogTitle>
          </DialogHeader>
          <AccountVerificationForm onSubmit={verify} />
        </DialogContent>
      </Dialog>
    </div>
  );
};

export default Profile;
