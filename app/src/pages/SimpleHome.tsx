// / in Simple mode (lib/mode.ts): the rotating headline the Pro board opens with, what this is in a sentence, how it works in three steps, and the markets as cards
// (stocks first), one card per stock or coin, the one with the most volume (its siblings stay in Pro), and the house
// coin's "30% of fees → burn" strip once $SAGITTA has an address, as the Pro board closes with. The exact rules
// fold away under #math, so the house rules' link lands here too. Polled from /api/markets and /api/market-stats.
import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { CoinStrip } from "../components/CoinStrip";
import { Hero } from "../components/Hero";
import { MarketCard } from "../components/Simple";
import { DOCS_URL, HOUSE } from "../config";
import { useCat } from "../components/CatFilter";
import { client, type MarketView } from "../data";
import { usePoll } from "../hooks";
import { CAT_PLURAL, CATS, type Cat } from "../lib/category";
import { setMode } from "../lib/mode";
import { byCategory, houseTokenMarket, leadMarket, siblingGroups, sortMarkets } from "../lib/order";

// always all four, in this order, even when one is empty (owner, 2026-11-07)
const TAB_LABEL: Record<Cat, string> = { stock: "Stocks", crypto: "Crypto", memecoin: "Memecoins" };
const FIRST = 9;

function Check() {
  return (
    <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden className="s-check">
      <path d="M3 8.5L6.5 12L13 4.5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

export default function SimpleHome() {
  const { data, error, loading } = usePoll(() => client.markets(), [], 6_000);
  const stats = usePoll(() => client.marketStats(24), [], 60_000);
  // the same ?cat= as Pro's filter, so the choice carries between the views
  const [cat, setCat] = useCat();
  const [more, setMore] = useState(false);
  const views = useMemo(() => (data?.markets ?? []).filter((v) => v.status === "active"), [data]);
  // one card per stock or coin: the group's best-ranked market, groups in board order (stocks, crypto, memecoins)
  const leads = useMemo(() => siblingGroups(byCategory(sortMarkets(views, stats.data, "volume").rows)).map((g) => g.lead), [views, stats.data]);
  const featured = useMemo(() => leadMarket(views, stats.data), [views, stats.data]);
  const shown = cat === null ? leads : leads.filter((v) => v.category === cat);
  const cards: MarketView[] = more ? shown : shown.slice(0, FIRST);

  return (
    <div className="simple">
      <section className="s-hero">
        <div className="s-hero-copy">
          <p className="s-eyebrow">Tokenized stocks on Elysium</p>
          <Hero className="s-hero-title" />
          <p className="s-lede">
            Pick a stock or crypto market and decide where it’s heading. When the price moves, money shifts from the people who called it wrong to the people who called it
            right. You can cash out at any point, and you can never lose more than you put in.
          </p>
          <div className="s-ctas">
            <a className="s-btn primary" href="#markets">
              Browse markets
            </a>
            <a className="s-btn" href="#how">
              How it works
            </a>
          </div>
          <ul className="s-assure">
            <li>
              <Check /> No liquidations
            </li>
            <li>
              <Check /> Cash out anytime
            </li>
            <li>
              <Check /> Signed, public prices
            </li>
          </ul>
        </div>
        <div className="s-hero-card">{featured ? <MarketCard v={featured} featured /> : <div className="s-card skeleton" aria-hidden />}</div>
      </section>

      <section className="s-section" id="how" aria-labelledby="how-h">
        <h2 className="s-h2 display" id="how-h">
          How it works
        </h2>
        <ol className="s-steps">
          <li>
            <span className="s-step-n display">1</span>
            <b>Pick a market</b>
            <p>NVIDIA, Tesla, the S&amp;P 500, Bitcoin and more. Each stock token is priced from its own market and each crypto market from Chainlink, every price signed and posted on chain.</p>
          </li>
          <li>
            <span className="s-step-n display">2</span>
            <b>Call it Up or Down</b>
            <p>Put in as much or as little HYPE as you like. The side fewer people pick earns more when it’s right.</p>
          </li>
          <li>
            <span className="s-step-n display">3</span>
            <b>Cash out anytime</b>
            <p>Every price update moves money from the wrong side to the right one. Take your share out whenever you want.</p>
          </li>
        </ol>
        <details className="s-rules" id="math">
          <summary>The exact rules</summary>
          <ul>
            <li>Each market holds two pots of HYPE, one for Up and one for Down.</li>
            <li>At every price update, the side that called it wrong pays the side that called it right. A 1% move shifts about 63% of the wrong side’s pot; it never takes all of it.</li>
            <li>Your share of a side follows what you put in. The smaller side earns more per HYPE when it’s right, and loses its pot faster when it’s wrong.</li>
            <li>An order fills at the first price update after you place it, never at a price you could already see.</li>
            <li>There’s a 4% fee when you enter and 4% when you leave. Nothing is ever liquidated.</li>
          </ul>
          <a href={`${DOCS_URL}/trading/pots/`}>All the rules, in the docs</a>
        </details>
      </section>

      <section className="s-section" id="markets" aria-labelledby="markets-h">
        <div className="s-section-head">
          <div>
            <h2 className="s-h2 display" id="markets-h">
              Markets
            </h2>
            <p className="s-sub">Stocks first, then crypto. Each market has an Up side and a Down side.</p>
          </div>
          <div className="s-tabs" role="tablist" aria-label="Kind of market">
            <button role="tab" aria-selected={cat === null} onClick={() => setCat(null)}>
              All
            </button>
            {CATS.map((c) => (
              <button key={c} role="tab" aria-selected={cat === c} onClick={() => setCat(c)}>
                {TAB_LABEL[c]}
              </button>
            ))}
          </div>
        </div>
        {loading && !data ? (
          <div className="s-grid" aria-busy>
            {Array.from({ length: 6 }, (_, i) => (
              <div key={i} className="s-card skeleton" aria-hidden />
            ))}
          </div>
        ) : error && !data ? (
          <p className="s-note">Couldn’t load the markets: {error}. Trying again shortly.</p>
        ) : cards.length === 0 ? (
          <p className="s-note">{cat ? `No ${CAT_PLURAL[cat]} yet.` : "No markets yet."}</p>
        ) : (
          <div className="s-grid">
            {cards.map((v) => (
              <MarketCard key={v.key} v={v} />
            ))}
          </div>
        )}
        {shown.length > FIRST && (
          <div className="s-more">
            <button className="s-btn" onClick={() => setMore((m) => !m)}>
              {more ? "Show fewer" : `Show all ${shown.length} markets`}
            </button>
          </div>
        )}
      </section>

      {HOUSE.address && (
        <div className="s-section s-coin">
          <CoinStrip id="coin" burn={data?.burn ?? null} house={houseTokenMarket(data?.markets)} />
        </div>
      )}

      <section className="s-section s-pro-cta">
        <div>
          <h2 className="s-h3">Want every number?</h2>
          <p className="s-sub">Pro shows the full terminal: live trades, the pots, every price reading, the leaderboard, and listing a new market.</p>
        </div>
        <div className="s-ctas">
          <button className="s-btn" onClick={() => setMode("pro")}>
            Switch to Pro
          </button>
          <Link className="s-btn ghost" to="/me">
            My positions
          </Link>
        </div>
      </section>
    </div>
  );
}
