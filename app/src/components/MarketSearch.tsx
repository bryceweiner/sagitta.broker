// The masthead search (owner, 2026-11-07): a ticker, a name or a contract address, a list of the markets it names as you
// type, and the one you pick opens. In Simple and Pro alike. It reads the board only once opened (and at most every 30
// s after), so the masthead adds no polling. Keys: / or ⌘K focuses it, ↑ ↓ move, Enter opens, Esc closes. Where the
// masthead has no room (below 1280 px) it is a button that opens the field and its list as a floating panel. Memecoins
// from all three origins list with their origin badge, and an origin's or a launchpad's name finds its coins (lib/
// search.ts); listing a coin from the site comes after launch, so an address with no market on it offers no listing.
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { Link, useNavigate } from "react-router-dom";
import { isAddress } from "viem";
import { client, type MarketView } from "../data";
import { usePrices } from "../hooks/price";
import { quoteLabel } from "../lib/format";
import { useMode } from "../lib/mode";
import { siblingsOf, siblingTag } from "../lib/order";
import { searchMarkets } from "../lib/search";
import { tickerOf } from "../lib/stocks";
import { markKind, TokenMark } from "./Brand";
import { OriginBadge } from "./Origin";
import { dayMove, displayName, signedPct, useDisplayPrice } from "./Simple";

const FRESH_MS = 30_000;

function SearchIcon() {
  return (
    <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden className="msearch-icon">
      <circle cx="7" cy="7" r="4.75" fill="none" stroke="currentColor" strokeWidth="1.6" />
      <path d="M10.6 10.6L14 14" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
    </svg>
  );
}

export function MarketSearch() {
  const navigate = useNavigate();
  const simple = useMode() === "simple";
  const px = usePrices();
  const show = useDisplayPrice();
  const [q, setQ] = useState("");
  const [open, setOpen] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [active, setActive] = useState(0);
  const [board, setBoard] = useState<MarketView[] | null>(null);
  const [failed, setFailed] = useState(false);
  const fetchedAt = useRef(0);
  const box = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);

  const load = () => {
    if (Date.now() - fetchedAt.current < FRESH_MS) return;
    fetchedAt.current = Date.now();
    client
      .markets()
      .then((s) => {
        setBoard(s.markets);
        setFailed(false);
      })
      .catch(() => {
        fetchedAt.current = 0;
        setFailed(true);
      });
  };
  const hits = useMemo(() => (board ? searchMarkets(board, q) : []), [board, q]);
  const query = q.trim();
  const showList = open && query.length > 0;

  useEffect(() => setActive(0), [q]);
  // close on a click anywhere else
  useEffect(() => {
    const away = (e: MouseEvent) => {
      if (box.current && !box.current.contains(e.target as Node)) {
        setOpen(false);
        if (!input.current?.value) setExpanded(false);
      }
    };
    document.addEventListener("mousedown", away);
    return () => document.removeEventListener("mousedown", away);
  }, []);
  // "/" or ⌘K / Ctrl+K from anywhere that isn't already a text field
  useEffect(() => {
    const key = (e: globalThis.KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      const typing = !!t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable);
      if ((e.key === "k" && (e.metaKey || e.ctrlKey)) || (e.key === "/" && !typing)) {
        e.preventDefault();
        setExpanded(true);
        requestAnimationFrame(() => input.current?.focus());
      }
    };
    document.addEventListener("keydown", key);
    return () => document.removeEventListener("keydown", key);
  }, []);

  const go = (v: MarketView) => {
    navigate(`/m/${v.key}`);
    setQ("");
    setOpen(false);
    setExpanded(false);
    input.current?.blur();
  };
  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowDown" && hits.length) {
      e.preventDefault();
      setOpen(true);
      setActive((i) => (i + 1) % hits.length);
    } else if (e.key === "ArrowUp" && hits.length) {
      e.preventDefault();
      setActive((i) => (i - 1 + hits.length) % hits.length);
    } else if (e.key === "Enter") {
      const v = hits[active];
      if (v) {
        e.preventDefault();
        go(v);
      }
    } else if (e.key === "Escape") {
      setOpen(false);
      if (!q) setExpanded(false);
      input.current?.blur();
    }
  };

  const listId = "msearch-list";
  const optionId = (v: MarketView) => `msearch-${v.key.toLowerCase()}`;
  return (
    <div className={`msearch ${expanded ? "expanded" : ""}`} ref={box}>
      <button
        type="button"
        className="msearch-toggle"
        aria-label="Search markets"
        onClick={() => {
          setExpanded(true);
          requestAnimationFrame(() => input.current?.focus());
        }}
      >
        <SearchIcon />
      </button>
      <div className="msearch-panel">
      <label className="msearch-field">
        <SearchIcon />
        <span className="sr-only">Search markets by ticker, name or contract address</span>
        <input
          ref={input}
          type="search"
          role="combobox"
          aria-expanded={showList}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={showList && hits[active] ? optionId(hits[active]) : undefined}
          placeholder="Ticker or address"
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          value={q}
          onChange={(e) => {
            setQ(e.target.value);
            setOpen(true);
            load();
          }}
          onFocus={() => {
            setOpen(true);
            load();
          }}
          onKeyDown={onKey}
        />
        <kbd className="msearch-kbd" aria-hidden>
          /
        </kbd>
      </label>
      {showList && (
        <div className="msearch-pop" id={listId} role="listbox" aria-label="Markets">
          {board === null ? (
            <p className="msearch-note">{failed ? "Couldn’t load the markets. Type again to retry." : "Loading markets…"}</p>
          ) : hits.length ? (
            hits.map((v, i) => {
              const day = dayMove(v);
              const sibs = siblingsOf(v, board).length > 0;
              return (
                <div
                  key={v.key}
                  id={optionId(v)}
                  role="option"
                  aria-selected={i === active}
                  className="msearch-row"
                  onMouseEnter={() => setActive(i)}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => go(v)}
                >
                  <TokenMark ticker={v.ticker} kind={markKind(v)} size={32} />
                  <span className="msearch-id">
                    <span className="msearch-top">
                      <b>{tickerOf(v)}</b>
                      <span className="msearch-quote">/{quoteLabel(v.oracle.quote)}</span>
                      {v.category === "stock" && <span className="chip stock">Stock</span>}
                      <OriginBadge v={v} />
                    </span>
                    <span className="msearch-sub">
                      {displayName(v)}
                      {sibs ? ` · ${siblingTag(v)}` : ""}
                    </span>
                  </span>
                  <span className="msearch-px">
                    <span className="num">{simple ? show(v) : px.quote(v.oracle.price, v.oracle.quote)}</span>
                    <span className={`msearch-move num ${day.x > 0 ? "up" : day.x < 0 ? "down" : "muted"}`}>{signedPct(day.x)}</span>
                  </span>
                </div>
              );
            })
          ) : (
            <p className="msearch-note">
              {isAddress(query) ? (
                <>No market on this address.</>
              ) : (
                <>
                  No market matches “{query}”.{" "}
                  <Link to={`/new?q=${encodeURIComponent(query)}#feeds`} onClick={() => setOpen(false)}>
                    Find its feed
                  </Link>
                </>
              )}
            </p>
          )}
        </div>
      )}
      </div>
    </div>
  );
}
