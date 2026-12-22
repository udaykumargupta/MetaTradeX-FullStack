import { useEffect } from "react";
import { useDispatch, useSelector } from "react-redux";
import { useNavigate } from "react-router-dom";
import { getUserAssets } from "@/State/Asset/Action";
import { getUserWallet } from "@/State/Wallet/Action";
import { getCoinList } from "@/State/Coin/Action";
import { fmtNum, fmtUsd } from "@/lib/marketData";

// The portfolio, exchange "assets overview" style: total value (cash + holdings), unrealised P&L, how it is
// split, and each holding with its average buy price, value and P&L. Prices come from the markets list when
// the coin is in it, else from the coin's last stored price.

const COLORS = ["#f7a600", "#20b26c", "#3b82f6", "#a855f7", "#ef454a", "#14b8a6", "#eab308", "#ec4899"];
const CASH = "#5e6673";

const signed = (v, d = 2) => `${v >= 0 ? "+" : "-"}$${fmtNum(Math.abs(v), d)}`;

function Metric({ label, children, sub }) {
  return (
    <div className="flex flex-col gap-1 min-w-0">
      <span className="text-[12px] text-[#71757a]">{label}</span>
      <span className="text-[18px] font-semibold text-[#eaecef] tabular-nums truncate">{children}</span>
      {sub}
    </div>
  );
}

const Portfolio = () => {
  const dispatch = useDispatch();
  const navigate = useNavigate();
  const { asset, wallet, coin } = useSelector((s) => s);

  useEffect(() => {
    const jwt = localStorage.getItem("jwt");
    dispatch(getUserAssets(jwt));
    dispatch(getUserWallet(jwt));
    if (coin.coinList.length === 0) dispatch(getCoinList(1));
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const market = new Map(coin.coinList.map((c) => [c.id, c]));
  const rows = (asset.userAssets || [])
    .filter((a) => a.coin && a.quantity > 0)
    .map((a) => {
      const m = market.get(a.coin.id);
      const price = Number(m?.current_price ?? a.coin.current_price) || 0;
      const change = Number(m?.price_change_percentage_24h ?? a.coin.price_change_percentage_24h);
      const value = a.quantity * price;
      const cost = a.quantity * (Number(a.buyPrice) || 0);
      return { ...a, price, change, value, cost, pnl: value - cost };
    })
    .sort((x, y) => y.value - x.value);

  const cash = Number(wallet.userWallet?.balance) || 0;
  const holdings = rows.reduce((s, r) => s + r.value, 0);
  const cost = rows.reduce((s, r) => s + r.cost, 0);
  const pnl = holdings - cost;
  const total = cash + holdings;
  const slices = [
    ...rows.map((r, i) => ({ label: r.coin.symbol.toUpperCase(), value: r.value, color: COLORS[i % COLORS.length] })),
    { label: "Cash", value: cash, color: CASH },
  ].filter((s) => s.value > 0);

  return (
    <div className="min-h-[calc(100vh-4rem)] bg-[#0b0b0f] p-1 flex flex-col gap-1">
      <section className="bg-[#101014] rounded-md p-6 flex flex-col gap-6">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <p className="text-[13px] text-[#71757a]">Total Assets</p>
            <p className="text-[32px] font-semibold text-[#eaecef] tabular-nums leading-tight">
              ${fmtNum(total, 2)} <span className="text-[14px] font-normal text-[#71757a]">USD</span>
            </p>
          </div>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => navigate("/wallet")}
              className="h-9 px-5 rounded-md bg-[#f7a600] text-[13px] font-semibold text-[#101014] hover:bg-[#ffb11a]"
            >
              Deposit
            </button>
            <button
              type="button"
              onClick={() => navigate("/wallet")}
              className="h-9 px-5 rounded-md bg-[#1e2027] text-[13px] font-medium text-[#eaecef] hover:bg-[#2a2d35]"
            >
              Withdraw
            </button>
            <button
              type="button"
              onClick={() => navigate("/")}
              className="h-9 px-5 rounded-md bg-[#1e2027] text-[13px] font-medium text-[#eaecef] hover:bg-[#2a2d35]"
            >
              Trade
            </button>
          </div>
        </div>

        <div className="grid grid-cols-2 lg:grid-cols-4 gap-6">
          <Metric label="Cash (Wallet)">${fmtNum(cash, 2)}</Metric>
          <Metric label="Holdings Value">${fmtNum(holdings, 2)}</Metric>
          <Metric label="Cost Basis">${fmtNum(cost, 2)}</Metric>
          <Metric
            label="Unrealized P&L"
            sub={
              cost > 0 && (
                <span className={`text-[12px] ${pnl >= 0 ? "text-[#20b26c]" : "text-[#ef454a]"}`}>
                  {pnl >= 0 ? "+" : ""}
                  {((pnl / cost) * 100).toFixed(2)}%
                </span>
              )
            }
          >
            <span className={pnl > 0 ? "text-[#20b26c]" : pnl < 0 ? "text-[#ef454a]" : ""}>{signed(pnl)}</span>
          </Metric>
        </div>

        {total > 0 && (
          <div className="flex flex-col gap-3">
            <div className="flex h-2 rounded-full overflow-hidden bg-[#1e2027]">
              {slices.map((s) => (
                <div key={s.label} style={{ width: `${(s.value / total) * 100}%`, background: s.color }} title={s.label} />
              ))}
            </div>
            <div className="flex flex-wrap gap-x-5 gap-y-1 text-[12px]">
              {slices.map((s) => (
                <span key={s.label} className="flex items-center gap-1.5 text-[#adb1b8]">
                  <span className="h-2 w-2 rounded-full" style={{ background: s.color }} />
                  {s.label}
                  <span className="text-[#eaecef] tabular-nums">{((s.value / total) * 100).toFixed(1)}%</span>
                </span>
              ))}
            </div>
          </div>
        )}
      </section>

      <section className="bg-[#101014] rounded-md">
        <div className="flex items-center justify-between px-4 h-12 border-b border-[#1f2128]">
          <h1 className="text-[15px] font-semibold text-[#eaecef]">Holdings</h1>
          <span className="text-[12px] text-[#71757a]">{rows.length} coins</span>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-[13px] tabular-nums">
            <thead>
              <tr className="text-[12px] text-[#71757a]">
                {["Coin", "Quantity", "Avg. Buy Price", "Last Price", "24H Change", "Value", "Unrealized P&L", "Allocation", ""].map(
                  (h, i) => (
                    <th key={i} className={`px-4 h-9 font-normal whitespace-nowrap ${i === 0 ? "text-left" : "text-right"}`}>
                      {h}
                    </th>
                  )
                )}
              </tr>
            </thead>
            <tbody>
              {rows.length === 0 && (
                <tr>
                  <td colSpan={9} className="py-16 text-center text-[#71757a]">
                    {asset.loading ? "Loading holdings…" : "No holdings yet. Buy a coin from Markets to start."}
                  </td>
                </tr>
              )}
              {rows.map((r) => (
                <tr key={r.id} className="h-14 border-t border-[#17181e] hover:bg-white/[0.03]">
                  <td className="px-4">
                    <div className="flex items-center gap-3">
                      <img src={r.coin.image} alt="" className="h-6 w-6 rounded-full" />
                      <div className="flex flex-col">
                        <span className="font-semibold text-[#eaecef]">{r.coin.symbol.toUpperCase()}</span>
                        <span className="text-[11px] text-[#71757a]">{r.coin.name}</span>
                      </div>
                    </div>
                  </td>
                  <td className="px-4 text-right text-[#eaecef]">{fmtNum(r.quantity, 6).replace(/\.?0+$/, "")}</td>
                  <td className="px-4 text-right text-[#adb1b8]">${fmtUsd(r.buyPrice)}</td>
                  <td className="px-4 text-right text-[#eaecef]">${fmtUsd(r.price)}</td>
                  <td className={`px-4 text-right ${r.change >= 0 ? "text-[#20b26c]" : "text-[#ef454a]"}`}>
                    {Number.isFinite(r.change) ? `${r.change >= 0 ? "+" : ""}${r.change.toFixed(2)}%` : "--"}
                  </td>
                  <td className="px-4 text-right text-[#eaecef]">${fmtNum(r.value, 2)}</td>
                  <td className={`px-4 text-right ${r.pnl >= 0 ? "text-[#20b26c]" : "text-[#ef454a]"}`}>
                    {signed(r.pnl)}
                    {r.cost > 0 && (
                      <span className="block text-[11px]">
                        {r.pnl >= 0 ? "+" : ""}
                        {((r.pnl / r.cost) * 100).toFixed(2)}%
                      </span>
                    )}
                  </td>
                  <td className="px-4 text-right text-[#adb1b8]">{total > 0 ? `${((r.value / total) * 100).toFixed(1)}%` : "--"}</td>
                  <td className="px-4 text-right">
                    <button
                      type="button"
                      onClick={() => navigate(`/market/${r.coin.id}`)}
                      className="h-7 px-3 rounded border border-[#f7a600] text-[12px] text-[#f7a600] hover:bg-[#f7a600] hover:text-[#101014]"
                    >
                      Trade
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
};

export default Portfolio;
