import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { ExternalLinkIcon } from "@radix-ui/react-icons";
import { errorText, saveAccount, testnetApi, TESTNET_API_PAGE, TESTNET_SITE } from "@/lib/testnet";
import { fmtNum } from "@/lib/marketData";

// Connect the user's own exchange testnet API key, then see the testnet balance and go trade with it. Test funds
// only: the key is checked by the backend (no withdraw permission, must be able to trade) and stored encrypted.

const input =
  "w-full h-10 px-3 rounded-md bg-[#1e2027] border border-transparent text-[13px] text-[#eaecef] placeholder-[#5e6673] outline-none focus:border-[#dc2626]";

const Step = ({ n, children }) => (
  <li className="flex gap-3">
    <span className="h-6 w-6 shrink-0 rounded-full bg-[#1e2027] text-[12px] text-[#eaecef] flex items-center justify-center">{n}</span>
    <div className="text-[13px] text-[#adb1b8] leading-6">{children}</div>
  </li>
);

const A = ({ href, children }) => (
  <a href={href} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-[#dc2626] hover:underline">
    {children}
    <ExternalLinkIcon className="h-3 w-3" />
  </a>
);

const TestnetConnect = () => {
  const navigate = useNavigate();
  const [status, setStatus] = useState(null); // null = loading
  const [balance, setBalance] = useState(null);
  const [form, setForm] = useState({ apiKey: "", apiSecret: "" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [confirmOff, setConfirmOff] = useState(false);

  const loadBalance = () =>
    testnetApi
      .balance()
      .then(setBalance)
      .catch((e) => setBalance({ error: errorText(e) }));

  useEffect(() => {
    testnetApi
      .status()
      .then((s) => {
        setStatus(s);
        if (s.connected) loadBalance();
      })
      .catch((e) => setStatus({ connected: false, loadError: errorText(e) }));
  }, []);

  const connect = async (e) => {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      const s = await testnetApi.connect(form.apiKey.trim(), form.apiSecret.trim());
      setStatus(s);
      setForm({ apiKey: "", apiSecret: "" }); // the secret is not kept in the page
      loadBalance();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const disconnect = async () => {
    setBusy(true);
    try {
      setStatus(await testnetApi.disconnect());
      setBalance(null);
      saveAccount("paper");
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
      setConfirmOff(false);
    }
  };

  const trade = () => {
    saveAccount("testnet");
    navigate("/market/bitcoin");
  };

  return (
    <div className="min-h-[calc(100vh-4rem)] bg-[#0b0b0f] px-4 py-8">
      <div className="mx-auto max-w-3xl flex flex-col gap-4">
        <div className="flex items-center gap-3">
          <h1 className="text-[22px] font-semibold text-[#eaecef]">Bybit testnet</h1>
          <span className="px-2 py-0.5 rounded bg-[#dc2626]/15 text-[12px] text-[#dc2626]">Test funds only</span>
        </div>
        <p className="text-[13px] text-[#71757a] -mt-2">
          Trade with your own Bybit testnet account from MetaTradeX: real orders on the exchange&apos;s test network, with
          free test coins. Testnet prices are the testnet&apos;s own and differ from the real market.
        </p>

        {status === null ? (
          <p className="py-10 text-center text-[13px] text-[#71757a]">Loading…</p>
        ) : status.connected ? (
          <>
            <section className="bg-[#101014] rounded-md p-5 flex flex-wrap items-center justify-between gap-4">
              <div className="text-[13px]">
                <p className="text-[#71757a]">Connected key</p>
                <p className="text-[16px] text-[#eaecef] font-mono">{status.apiKey}</p>
                {status.permissions && <p className="mt-1 text-[12px] text-[#5e6673]">{status.permissions}</p>}
              </div>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={trade}
                  className="h-9 px-4 rounded-md bg-[#dc2626] text-[13px] font-semibold text-white hover:bg-[#ef4444]"
                >
                  Trade on testnet
                </button>
                {confirmOff ? (
                  <>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={disconnect}
                      className="h-9 px-4 rounded-md bg-[#1e2027] text-[13px] font-semibold text-[#ef454a] hover:bg-[#2a2d35] disabled:opacity-50"
                    >
                      Yes, disconnect
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmOff(false)}
                      className="h-9 px-3 text-[13px] text-[#adb1b8] hover:text-[#eaecef]"
                    >
                      Cancel
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    onClick={() => setConfirmOff(true)}
                    className="h-9 px-4 rounded-md bg-[#1e2027] text-[13px] font-semibold text-[#eaecef] hover:bg-[#2a2d35]"
                  >
                    Disconnect
                  </button>
                )}
              </div>
            </section>

            <section className="bg-[#101014] rounded-md">
              <div className="flex items-center justify-between px-5 pt-4 pb-2">
                <h2 className="text-[15px] font-semibold text-[#eaecef]">Testnet balance</h2>
                <button type="button" onClick={loadBalance} className="text-[12px] text-[#adb1b8] hover:text-[#dc2626]">
                  Refresh
                </button>
              </div>
              {!balance ? (
                <p className="px-5 pb-5 text-[13px] text-[#71757a]">Loading…</p>
              ) : balance.error ? (
                <p className="px-5 pb-5 text-[13px] text-[#ef454a]">{balance.error}</p>
              ) : (
                <div className="px-5 pb-5 text-[13px] tabular-nums">
                  <div className="flex gap-10 mb-4">
                    <div>
                      <p className="text-[#71757a]">Total equity</p>
                      <p className="text-[20px] text-[#eaecef]">${fmtNum(balance.totalEquity, 2)}</p>
                    </div>
                    <div>
                      <p className="text-[#71757a]">Available</p>
                      <p className="text-[20px] text-[#eaecef]">${fmtNum(balance.totalAvailableBalance, 2)}</p>
                    </div>
                  </div>
                  {balance.coins.length === 0 ? (
                    <p className="text-[#71757a]">
                      No test coins yet. Request some from the Assets page on <A href={TESTNET_SITE}>testnet.bybit.com</A>.
                    </p>
                  ) : (
                    <div className="grid grid-cols-3 text-[#71757a] border-t border-[#1f2128]">
                      <span className="py-2">Coin</span>
                      <span className="py-2 text-right">Balance</span>
                      <span className="py-2 text-right">Value (USD)</span>
                      {balance.coins.map((c) => (
                        <div key={c.coin} className="contents text-[#eaecef]">
                          <span className="py-1.5">{c.coin}</span>
                          <span className="py-1.5 text-right">{fmtNum(c.walletBalance, 6)}</span>
                          <span className="py-1.5 text-right">{fmtNum(c.usdValue, 2)}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </section>
          </>
        ) : (
          <section className="bg-[#101014] rounded-md p-5 grid gap-6 md:grid-cols-2">
            <ol className="flex flex-col gap-3">
              <Step n={1}>
                Sign up at <A href={TESTNET_SITE}>testnet.bybit.com</A>. It&apos;s separate from bybit.com and free.
              </Step>
              <Step n={2}>Request test coins from the Assets page there.</Step>
              <Step n={3}>
                In <A href={TESTNET_API_PAGE}>API management</A>, create a system-generated key with{" "}
                <b className="text-[#eaecef]">Read-Write</b> access and the Contract (Orders, Positions) and Spot trade
                permissions. <b className="text-[#eaecef]">Leave Withdraw off</b>: MetaTradeX refuses keys that can
                withdraw.
              </Step>
              <Step n={4}>Paste the key and secret here. The secret is stored encrypted and never shown again.</Step>
            </ol>

            <form onSubmit={connect} className="flex flex-col gap-3" autoComplete="off">
              <label className="flex flex-col gap-1.5 text-[13px] text-[#adb1b8]">
                API key
                <input
                  className={input}
                  value={form.apiKey}
                  onChange={(e) => setForm({ ...form, apiKey: e.target.value })}
                  placeholder="Testnet API key"
                  spellCheck={false}
                />
              </label>
              <label className="flex flex-col gap-1.5 text-[13px] text-[#adb1b8]">
                API secret
                <input
                  type="password"
                  className={input}
                  value={form.apiSecret}
                  onChange={(e) => setForm({ ...form, apiSecret: e.target.value })}
                  placeholder="Testnet API secret"
                  autoComplete="new-password"
                />
              </label>
              {(error || status.loadError) && <p className="text-[13px] text-[#ef454a]">{error || status.loadError}</p>}
              <button
                type="submit"
                disabled={busy || !form.apiKey.trim() || !form.apiSecret.trim()}
                className="h-10 rounded-md bg-[#dc2626] text-[14px] font-semibold text-white hover:bg-[#ef4444] disabled:opacity-40"
              >
                {busy ? "Checking the key…" : "Connect"}
              </button>
              <p className="text-[12px] text-[#5e6673]">
                The key is checked with the testnet before it&apos;s saved. You can disconnect it here at any time, and
                delete it on the testnet too.
              </p>
            </form>
          </section>
        )}
      </div>
    </div>
  );
};

export default TestnetConnect;
