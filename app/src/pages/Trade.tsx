// /trade — where the nav's Trade goes before this browser has opened a market: straight to the market that leads the
// site, the same one the board's hero shows (lib/order.ts leadMarket: the busiest open stock market by 24 h volume, then
// any stock, then the house coin; by pots when the volume figures don't load). Without it, Trade pointed at the board
// itself and did nothing there (owner, 2026-11-07).
import { useEffect } from "react";
import { Link, Navigate } from "react-router-dom";
import { client } from "../data";
import { usePoll } from "../hooks";
import { leadMarket } from "../lib/order";

export default function TradePage() {
  const { data, error, loading } = usePoll(() => client.markets(), [], 15_000);
  const stats = usePoll(() => client.marketStats(24), [], 30_000);
  useEffect(() => {
    document.title = "Trade · Sagitta";
  }, []);
  // wait for the volume figures (or their failure) so this lands where the hero does
  const settled = !!stats.data || !!stats.error;
  const lead = data && settled ? leadMarket(data.markets, stats.data) : null;
  if (lead) return <Navigate to={`/m/${lead.key}`} replace />;
  if (!data ? loading : !settled) return <span className="skeleton" style={{ display: "block", height: 320 }} aria-busy aria-label="Finding a market" />;
  return (
    <div className="empty">
      <div className="display empty-title">No market to open yet.</div>
      <p>{error ? `The market list didn't load: ${error}` : "Nothing is listed on this board yet. Start the first one."}</p>
      <div className="btn-row">
        <Link className="btn primary" to="/new">
          List a market
        </Link>
        <Link className="btn" to="/">
          Back to markets
        </Link>
      </div>
    </div>
  );
}
