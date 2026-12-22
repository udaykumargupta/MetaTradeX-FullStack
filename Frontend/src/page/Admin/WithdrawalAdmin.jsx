import { useEffect, useState } from "react";
import { useDispatch, useSelector, useStore } from "react-redux";
import { MagnifyingGlassIcon } from "@radix-ui/react-icons";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { getAllWithdrawalRequest, proceedWithdrawal } from "@/State/Withdrawal/Action";
import { fmtNum } from "@/lib/marketData";

// Admins review withdrawal requests: totals, then every request (pending first) with who asked and how much.
// Approve marks it paid; Decline returns the amount to the requester's wallet. Both are final, so each asks
// for confirmation. The backend refuses anyone who isn't an admin.

const STATUS = {
  PENDING: ["Pending", "bg-[#f7a600]/15 text-[#f7a600]"],
  SUCCESS: ["Approved", "bg-[#20b26c]/15 text-[#20b26c]"],
  DECLINE: ["Declined", "bg-[#ef454a]/15 text-[#ef454a]"],
};
const FILTERS = [
  ["PENDING", "Pending"],
  ["all", "All"],
  ["SUCCESS", "Approved"],
  ["DECLINE", "Declined"],
];

const failure = (msg = "") =>
  msg.includes("403")
    ? "Only admins can review withdrawals."
    : msg.includes("409")
      ? "That withdrawal was already processed. The list is refreshed."
      : "Something went wrong. Please try again.";

function Stat({ label, children, sub }) {
  return (
    <div className="bg-[#101014] rounded-md px-4 py-3">
      <p className="text-[12px] text-[#71757a]">{label}</p>
      <p className="text-[18px] font-semibold text-[#eaecef] tabular-nums">{children}</p>
      {sub && <p className="text-[12px] text-[#71757a] tabular-nums">{sub}</p>}
    </div>
  );
}

const WithdrawalAdmin = () => {
  const dispatch = useDispatch();
  const store = useStore();
  const { auth, withdrawal } = useSelector((s) => s);
  const [filter, setFilter] = useState("PENDING");
  const [query, setQuery] = useState("");
  const [confirm, setConfirm] = useState(null); // { item, accept }
  const [note, setNote] = useState(null); // { ok, text }
  const jwt = localStorage.getItem("jwt");
  const isAdmin = auth.user?.role === "ROLE_ADMIN";

  useEffect(() => {
    if (isAdmin) dispatch(getAllWithdrawalRequest(jwt));
  }, [isAdmin]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!isAdmin) {
    return (
      <div className="min-h-[calc(100vh-4rem)] bg-[#0b0b0f] p-1">
        <div className="bg-[#101014] rounded-md py-24 text-center">
          <p className="text-[16px] font-semibold text-[#eaecef]">Admins only</p>
          <p className="mt-1 text-[13px] text-[#71757a]">This page is for reviewing withdrawal requests.</p>
        </div>
      </div>
    );
  }

  const all = [...(withdrawal.requests || [])].sort(
    (a, b) => (a.status === "PENDING" ? 0 : 1) - (b.status === "PENDING" ? 0 : 1) || String(b.date).localeCompare(String(a.date))
  );
  const q = query.trim().toLowerCase();
  const rows = all.filter(
    (w) =>
      (filter === "all" || w.status === filter) &&
      (!q || w.user?.fullName?.toLowerCase().includes(q) || w.user?.email?.toLowerCase().includes(q) || String(w.id) === q)
  );
  const count = (s) => all.filter((w) => w.status === s);
  const total = (list) => list.reduce((sum, w) => sum + Number(w.amount || 0), 0);

  const act = async () => {
    const { item, accept } = confirm;
    setConfirm(null);
    await dispatch(proceedWithdrawal({ id: item.id, jwt, accept }));
    const err = store.getState().withdrawal.error;
    if (err) {
      setNote({ ok: false, text: failure(err) });
      dispatch(getAllWithdrawalRequest(jwt));
    } else {
      setNote({
        ok: true,
        text: accept
          ? `Approved $${fmtNum(item.amount, 2)} for ${item.user?.fullName || `request #${item.id}`}.`
          : `Declined; $${fmtNum(item.amount, 2)} went back to ${item.user?.fullName || "the requester"}'s wallet.`,
      });
    }
  };

  return (
    <div className="min-h-[calc(100vh-4rem)] bg-[#0b0b0f] p-1 flex flex-col gap-1">
      <div className="grid gap-1 grid-cols-2 lg:grid-cols-4">
        <Stat label="Waiting for review" sub={`$${fmtNum(total(count("PENDING")), 2)}`}>
          {count("PENDING").length}
        </Stat>
        <Stat label="Approved" sub={`$${fmtNum(total(count("SUCCESS")), 2)}`}>
          {count("SUCCESS").length}
        </Stat>
        <Stat label="Declined" sub={`$${fmtNum(total(count("DECLINE")), 2)}`}>
          {count("DECLINE").length}
        </Stat>
        <Stat label="All requests">{all.length}</Stat>
      </div>

      <section className="bg-[#101014] rounded-md">
        <div className="flex flex-wrap items-center justify-between gap-3 px-4 border-b border-[#1f2128]">
          <div className="flex items-center gap-6">
            <h1 className="text-[15px] font-semibold text-[#eaecef]">Withdrawal Requests</h1>
            <div className="flex gap-4" role="tablist">
              {FILTERS.map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  role="tab"
                  aria-selected={filter === id}
                  onClick={() => setFilter(id)}
                  className={`h-12 text-[13px] font-medium border-b-2 ${
                    filter === id ? "text-[#eaecef] border-[#f7a600]" : "text-[#71757a] border-transparent hover:text-[#eaecef]"
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
          <label className="flex items-center gap-2 h-8 w-56 px-3 rounded-full bg-[#1e2027] border border-transparent focus-within:border-[#f7a600]">
            <MagnifyingGlassIcon className="h-4 w-4 text-[#71757a] shrink-0" />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Name, email or request #"
              aria-label="Filter requests"
              className="flex-1 min-w-0 bg-transparent text-[13px] text-[#eaecef] placeholder-[#71757a] outline-none"
            />
          </label>
        </div>
        {note && <p className={`px-4 pt-3 text-[13px] ${note.ok ? "text-[#20b26c]" : "text-[#ef454a]"}`}>{note.text}</p>}
        <div className="overflow-x-auto">
          <table className="w-full text-[13px] tabular-nums">
            <thead>
              <tr className="text-[12px] text-[#71757a]">
                <th className="px-4 h-9 font-normal text-left">Request</th>
                <th className="px-4 h-9 font-normal text-left">User</th>
                <th className="px-4 h-9 font-normal text-left">Time</th>
                <th className="px-4 h-9 font-normal text-right">Amount</th>
                <th className="px-4 h-9 font-normal text-right">Status</th>
                <th className="px-4 h-9 font-normal text-right">Action</th>
              </tr>
            </thead>
            <tbody>
              {rows.length === 0 && (
                <tr>
                  <td colSpan={6} className="py-16 text-center text-[#71757a]">
                    {withdrawal.loading ? "Loading requests…" : filter === "PENDING" && !q ? "Nothing waiting for review" : "No requests match"}
                  </td>
                </tr>
              )}
              {rows.map((w) => {
                const [label, cls] = STATUS[w.status] || [w.status, "bg-[#1e2027] text-[#adb1b8]"];
                return (
                  <tr key={w.id} className="h-14 border-t border-[#17181e] hover:bg-white/[0.03]">
                    <td className="px-4 text-[#adb1b8]">#{w.id}</td>
                    <td className="px-4">
                      <span className="block text-[#eaecef]">{w.user?.fullName || "--"}</span>
                      <span className="block text-[11px] text-[#71757a]">
                        {w.user?.email} · UID {w.user?.id ?? "--"}
                      </span>
                    </td>
                    <td className="px-4 text-[#adb1b8] whitespace-nowrap">{w.date ? new Date(w.date).toLocaleString() : "--"}</td>
                    <td className="px-4 text-right text-[#eaecef] font-medium">${fmtNum(w.amount, 2)}</td>
                    <td className="px-4 text-right">
                      <span className={`text-[12px] px-2 py-0.5 rounded ${cls}`}>{label}</span>
                    </td>
                    <td className="px-4 text-right whitespace-nowrap">
                      {w.status === "PENDING" ? (
                        <span className="inline-flex gap-2">
                          <button
                            type="button"
                            disabled={withdrawal.loading}
                            onClick={() => setConfirm({ item: w, accept: true })}
                            className="h-7 px-3 rounded bg-[#20b26c] text-[12px] font-medium text-white hover:bg-[#20b26c]/90 disabled:opacity-40"
                          >
                            Approve
                          </button>
                          <button
                            type="button"
                            disabled={withdrawal.loading}
                            onClick={() => setConfirm({ item: w, accept: false })}
                            className="h-7 px-3 rounded bg-[#1e2027] text-[12px] font-medium text-[#ef454a] hover:bg-[#2a2d35] disabled:opacity-40"
                          >
                            Decline
                          </button>
                        </span>
                      ) : (
                        <span className="text-[12px] text-[#5e6673]">—</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>

      <AlertDialog open={!!confirm} onOpenChange={(o) => !o && setConfirm(null)}>
        <AlertDialogContent className="bg-[#17181e] border-[#2a2d35]">
          <AlertDialogHeader>
            <AlertDialogTitle>
              {confirm?.accept ? "Approve" : "Decline"} ${fmtNum(confirm?.item.amount ?? 0, 2)} for{" "}
              {confirm?.item.user?.fullName || `request #${confirm?.item.id}`}?
            </AlertDialogTitle>
            <AlertDialogDescription>
              {confirm?.accept
                ? "This marks the withdrawal as paid out to their bank account. It can't be undone."
                : "The amount goes back to their wallet. It can't be undone."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={act}
              className={confirm?.accept ? "bg-[#20b26c] text-white hover:bg-[#20b26c]/90" : "bg-[#ef454a] text-white hover:bg-[#ef454a]/90"}
            >
              {confirm?.accept ? "Approve" : "Decline"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
};

export default WithdrawalAdmin;
