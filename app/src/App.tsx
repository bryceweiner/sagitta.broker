// The shell: the masthead (SAGITTA .broker, the LIVE pill and the race clock), the side rail, the routes, the hype
// toasts and the footer. The site is one host, dark only, with no agents footer (owner, 2026-11-07): the footer is the
// docs on the left; X, Telegram, GitHub and the hype toggle on the right; Privacy and Terms under.
// The masthead search (components/MarketSearch.tsx) sits beside the wordmark in both views.
// Simple and Pro (lib/mode.ts, owner 2026-11-07): both share one masthead menu (Markets, Trade, Portfolio, Leaderboard,
// the burner and Connect); Simple drops the live chip and the hype toasts, keeps a three-tab phone bar, and
// routes / and /m/:key to their Simple pages. On wide screens the masthead carries every section and the rail is the
// phone's tab bar only (theme.css, 2026-11-07).
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Link, NavLink, Route, Routes, useLocation } from "react-router-dom";
import { useAccount } from "wagmi";
import { HYPE, NAV } from "@sagitta/copy";
import { Glyph, Wordmark } from "./components/Brand";
import { carriedCat, withCat } from "./components/CatFilter";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { Icon } from "./components/Icons";
import { MarketSearch } from "./components/MarketSearch";
import { ModeToggle } from "./components/ModeToggle";
import { Notice } from "./components/Notice";
import { Flash, useNow } from "./components/Pulse";
import { useToasts, type Toast } from "./components/Toasts";
import { WalletButton } from "./components/bits";
import { DOCS_URL, GITHUB_URL, TELEGRAM_URL, X_HANDLE, X_URL } from "./config";
import { client, SIDE } from "./data";
import { usePoll } from "./hooks";
import { held, short, hype, hypeNum } from "./lib/format";
import { lastMarket, subscribeMarket } from "./lib/market-navigation";
import { modeFromSearch, setMode, useMode } from "./lib/mode";
import { captureRef } from "./lib/ref";
import { revealTarget } from "./lib/url";
import Board from "./pages/Board";
import MarketPage from "./pages/MarketPage";
import NewMarket from "./pages/NewMarket";
import PortfolioPage from "./pages/Portfolio";
import SimpleHome from "./pages/SimpleHome";
import SimpleMarket from "./pages/SimpleMarket";
import TradePage from "./pages/Trade";
import WinnersPage from "./pages/Winners";
import ArenaPage from "./pages/Arena";
import { tickerFor } from "./lib/stocks";

/** The front page and a market's page, each in the chosen mode. */
const Home = () => (useMode() === "simple" ? <SimpleHome /> : <Board />);
const Market = () => (useMode() === "simple" ? <SimpleMarket /> : <MarketPage />);

/** Every page the site routes to; anything else is the not-found page. links.test.tsx resolves every link against it. */
export const ROUTES: readonly { path: string; Page: () => JSX.Element | null }[] = [
  { path: "/", Page: Home },
  { path: "/m/:key", Page: Market },
  { path: "/trade", Page: TradePage },
  { path: "/new", Page: NewMarket },
  { path: "/me", Page: PortfolioPage },
  { path: "/p/:wallet", Page: PortfolioPage },
  { path: "/winners", Page: WinnersPage },
  // the agents' arena: out of the menus (owner, 2026-11-09), reachable by URL only
  { path: "/arena", Page: ArenaPage },
];

const pad = (n: number) => String(n).padStart(2, "0");
const clock = (s: number) => `${pad(Math.floor(s / 3600))}:${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)}`;

/**
 * The masthead's live chip: wallets trading today (/api/leaders?active=24) and, while a race runs, its prize and clock
 * (/api/winners). One chip, both into the leaderboard; the race turns amber in its last hour.
 */
function Pills() {
  const active = usePoll(() => client.active(24), [], 60_000);
  const winners = usePoll(() => client.winners(), [], 60_000);
  const now = useNow();
  const live = winners.data?.race?.live ?? null;
  const racing = !!live && live.end > now;
  const traders = active.data?.length ?? 0;
  if (!traders && !racing) return null;
  return (
    <Link to="/winners" className={`pill live-pill ${racing && live.end - now < 3600 ? "hot" : ""}`} title="Wallets with a trade in the past day, and the race running now">
      <span className="live-dot" aria-hidden />
      {traders > 0 && (
        <span>
          <Flash watch={traders}>{traders}</Flash> sagittarii
        </span>
      )}
      {racing && (
        <span className="live-race">
          {live.prize_hype} HYPE race <span className="num">{clock(live.end - now)}</span>
        </span>
      )}
    </Link>
  );
}

const HYPE_KEY = "hype";
const hypeOn = () => {
  try {
    return localStorage.getItem(HYPE_KEY) !== "off";
  } catch {
    return true;
  }
};

/**
 * The live tape, thrown at you: every real fill, cash-out and listing from the feed and every win that lands becomes a
 * hype toast, site-wide. Never on first load: only what arrived since the last poll. Your own moves are skipped
 * (useSend narrates them). Paced to one every ~2.2 s so a burst reads as a drumroll, not a wall.
 */
function LiveToasts() {
  const feed = usePoll(() => client.feed(), [], 6_000);
  const winners = usePoll(() => client.winners(), [], 20_000);
  // the board's categories, so a stock's toast names it the way the board does (NVDA, not $NVDA) on every page
  usePoll(() => client.markets(), [], 60_000);
  const toasts = useToasts();
  const { address } = useAccount();
  const me = address?.toLowerCase();
  const seenEv = useRef<Set<string> | null>(null);
  const seenWin = useRef<Set<string> | null>(null);
  const queue = useRef<Omit<Toast, "id">[]>([]);
  const pump = useRef<ReturnType<typeof setTimeout> | null>(null);
  const enqueue = (t: Omit<Toast, "id">) => {
    if (!hypeOn()) return;
    queue.current.push(t);
    if (queue.current.length > 4) queue.current = queue.current.slice(-4);
    if (pump.current) return;
    const tick = () => {
      const n = queue.current.shift();
      if (!n) {
        pump.current = null;
        return;
      }
      toasts.push(n);
      pump.current = setTimeout(tick, 2200);
    };
    tick();
  };
  useEffect(
    () => () => {
      if (pump.current) clearTimeout(pump.current);
    },
    [],
  );
  useEffect(() => {
    const evs = feed.data;
    if (!evs) return;
    if (!seenEv.current) {
      seenEv.current = new Set(evs.map((e) => e.id));
      return;
    }
    for (const e of [...evs].reverse()) {
      if (seenEv.current.has(e.id)) continue;
      seenEv.current.add(e.id);
      if (e.actor.toLowerCase() === me) continue;
      if (e.kind !== "mint" && e.kind !== "redeem" && e.kind !== "listed") continue;
      const size = hypeNum(e.eth ?? "0");
      // the tape's floor, on the HYPE scale (copy's HYPE.minHype, at or above minMint)
      if (e.kind !== "listed" && size < HYPE.minHype) continue;
      const side = e.side === 1 ? "DOWN" : "UP";
      const tone = e.side === 1 ? "down" : "up";
      if (e.kind === "mint") enqueue({ s: "ok", tone, big: `Bought ${side} · ${tickerFor(e)}`, title: `${short(e.actor)} · ${hype(size, 3)}` });
      else if (e.kind === "redeem") enqueue({ s: "ok", tone, big: `Cashed out ${side} · ${tickerFor(e)}`, title: `${short(e.actor)} · ${hype(size, 3)}` });
      else enqueue({ s: "ok", tone: "signal", big: `New market · ${tickerFor(e)}`, title: `${short(e.actor)} listed it`, body: "the first commit on the empty side earns the biggest multiple" });
    }
  }, [feed.data, me]);
  useEffect(() => {
    const wins = winners.data?.wins;
    if (!wins) return;
    if (!seenWin.current) {
      seenWin.current = new Set(wins.map((w) => w.id));
      return;
    }
    for (const w of wins) {
      if (seenWin.current.has(w.id)) continue;
      seenWin.current.add(w.id);
      if (w.wallet.toLowerCase() === me) continue;
      const m = w.ret + 1;
      // a multiplier needs a real cost basis (copy's HYPE.costFloorHype, under the smallest ticket's)
      const big = w.cost_hype >= HYPE.costFloorHype ? `${m >= 10 ? m.toFixed(0) : m.toFixed(1)}× on ${tickerFor(w)}` : `+${w.gain_hype.toFixed(4)} HYPE on ${tickerFor(w)}`;
      enqueue({ s: "ok", tone: w.side === 1 ? "down" : "up", big, title: `${short(w.wallet)} ${SIDE[w.side]} · +${w.gain_hype.toFixed(4)} HYPE in ${held(w.hold_s)}`, ttl: 5200 });
    }
  }, [winners.data, me]);
  return null;
}

/**
 * A new page starts at its top; a link with a #hash (the board's #math, #coin) scrolls to that section, even when it
 * points at the page you are already on. React Router moves no scroll by itself, which left the rules card's link doing
 * nothing on the board. The section may render a frame after the route does, so the lookup waits one frame. Data that
 * loads above the section afterwards would push it down again, so for a short while the page keeps it at the top as the
 * layout grows, and lets go the moment the reader scrolls, touches or types (the nav's Markets link, owner 2026-11-09).
 */
function useScrollOnNavigate(loc: ReturnType<typeof useLocation>) {
  const page = useRef(loc.pathname);
  useEffect(() => {
    const changed = page.current !== loc.pathname;
    page.current = loc.pathname;
    const id = loc.hash ? decodeURIComponent(loc.hash.slice(1)) : "";
    if (!id) {
      if (changed) window.scrollTo({ top: 0 });
      return;
    }
    let held: ResizeObserver | null = null;
    let release: ReturnType<typeof setTimeout> | null = null;
    const letGo = () => {
      held?.disconnect();
      held = null;
      if (release) clearTimeout(release);
      for (const e of ["wheel", "touchstart", "keydown", "mousedown"]) window.removeEventListener(e, letGo);
    };
    const frame = requestAnimationFrame(() => {
      const el = document.getElementById(id);
      if (!el) {
        if (changed) window.scrollTo({ top: 0 });
        return;
      }
      revealTarget(el);
      el.scrollIntoView({ block: "start" });
      // keep the section in place while what renders above it settles, for at most 2 s
      held = new ResizeObserver(() => {
        if (Math.abs(el.getBoundingClientRect().top) > 4) el.scrollIntoView({ block: "start" });
      });
      held.observe(document.body);
      for (const e of ["wheel", "touchstart", "keydown", "mousedown"]) window.addEventListener(e, letGo, { passive: true });
      release = setTimeout(letGo, 2000);
    });
    return () => {
      cancelAnimationFrame(frame);
      letGo();
    };
  }, [loc.pathname, loc.hash, loc.key]);
}

/**
 * The slim side rail: every section as an icon, labels on hover; on narrow screens it becomes a scroll row. In Simple it
 * is the phone's tab bar only (Markets, Positions, How it works), hidden on wide screens where the masthead carries the links.
 */
function RailNav({ trade, cat, simple }: { trade: string; cat: ReturnType<typeof carriedCat>; simple: boolean }) {
  const loc = useLocation();
  const items: { to: string; label: string; icon: () => JSX.Element; end?: boolean; on?: boolean }[] = simple
    ? [
        { to: "/#markets", label: "Markets", icon: Icon.markets, end: true, on: (loc.pathname === "/" && loc.hash.slice(1) !== "how") || loc.pathname.startsWith("/m/") },
        { to: "/me", label: "Positions", icon: Icon.bag },
        { to: "/#how", label: "How it works", icon: Icon.docs, on: loc.pathname === "/" && loc.hash.slice(1) === "how" },
      ]
    : [
        { to: `${withCat("/", cat)}#markets`, label: "Markets", icon: Icon.markets, end: true },
        { to: trade, label: "Trade", icon: Icon.trade, on: loc.pathname.startsWith("/m/") },
        { to: "/new", label: "List", icon: Icon.plus },
        { to: "/me", label: "Portfolio", icon: Icon.bag },
        { to: "/winners", label: "Leaderboard", icon: Icon.trophy },
      ];
  return (
    <nav className="rail" aria-label="Sections">
      {items.map((it) => (
        <NavLink key={it.label} to={it.to} end={it.end} className={({ isActive }) => ((it.on ?? isActive) ? "active" : "")} aria-current={it.on ? "page" : undefined} title={it.label}>
          <it.icon />
          <span>{it.label}</span>
        </NavLink>
      ))}
      <a href={DOCS_URL} title="Docs" className="rail-docs">
        <Icon.docs />
        <span>Docs</span>
      </a>
    </nav>
  );
}

export default function App() {
  const loc = useLocation();
  useEffect(() => captureRef(loc.search), [loc.search]);
  useScrollOnNavigate(loc);
  // "Trade" reopens the last market that loaded (the market page writes it); before that, /trade opens the lead market
  const last = useSyncExternalStore(subscribeMarket, lastMarket, () => null);
  const trade = last ? `/m/${last}` : "/trade";
  const cat = carriedCat(loc.search);
  const [hype, setHype] = useState(hypeOn);
  const mode = useMode();
  const simple = mode === "simple";
  // a link can carry the view it was shared in (?view=simple|pro)
  useEffect(() => {
    const m = modeFromSearch(loc.search);
    if (m) setMode(m);
  }, [loc.search]);
  return (
    <>
      <a className="skip" href="#main">
        Skip to content
      </a>
      <RailNav trade={trade} cat={cat} simple={simple} />
      <div className="shell">
        <header className="masthead">
          <Link to="/" className="wordmark" aria-label="sagitta.broker home">
            <Glyph size={28} />
            <Wordmark />
          </Link>
          <MarketSearch />
          <div className="dateline">{!simple && <Pills />}</div>
          <nav className="nav" aria-label="Main">
            <span className="top-links">
              <NavLink to={`${withCat("/", cat)}#markets`} end>
                Markets
              </NavLink>
              <NavLink to={trade} className={() => (loc.pathname.startsWith("/m/") ? "active" : "")}>
                Trade
              </NavLink>
              <NavLink to="/me">Portfolio</NavLink>
              <NavLink to="/winners">Leaderboard</NavLink>
            </span>
            <NavLink to="/new" className="btn small nav-new" title={NAV.newButtonTitle}>
              + New market
            </NavLink>
            <ModeToggle />
            <WalletButton />
          </nav>
        </header>
        <Notice />
        <main id="main">
          <ErrorBoundary resetKey={loc.pathname + loc.search}>
          <Routes>
            {ROUTES.map((r) => (
              <Route key={r.path} path={r.path} element={<r.Page />} />
            ))}
            <Route
              path="*"
              element={
                <div className="empty">
                  <div className="display empty-title">No such page.</div>
                  <p>That address doesn't lead anywhere on Sagitta.</p>
                  <Link className="btn" to="/">
                    Back to markets
                  </Link>
                </div>
              }
            />
          </Routes>
          </ErrorBoundary>
        </main>
        <footer className="site-foot">
          <div className="foot-group foot-docs">
            <span className="micro">Complete documentation</span>
            <a href={DOCS_URL}>docs.sagitta.broker</a>
          </div>
          <div className="foot-group foot-social">
            <a href={X_URL}>
              <Icon.x />@{X_HANDLE}
            </a>
            <a href={TELEGRAM_URL}>
              <Icon.telegram />
              t.me/sagittabroker
            </a>
            <a href={GITHUB_URL}>
              <Icon.github />
              GitHub
            </a>
            {!simple && (
            <button
              type="button"
              className="linkish"
              aria-pressed={hype}
              onClick={() => {
                const next = !hype;
                setHype(next);
                try {
                  localStorage.setItem(HYPE_KEY, next ? "on" : "off");
                } catch {
                  /* private mode */
                }
              }}
            >
              hype toasts {hype ? "on" : "off"}
            </button>
            )}
          </div>
          <nav className="foot-legal" aria-label="Policies">
            <a href={`${DOCS_URL}/privacy/`}>Privacy</a>
            <a href={`${DOCS_URL}/terms/`}>Terms</a>
          </nav>
        </footer>
      </div>
      {!simple && <LiveToasts />}
    </>
  );
}
