// Stocks · Crypto · Memecoins: one filter for every list of markets on the site. The choice is the `cat` query param
// (shareable, carried across pages by the nav), remembered in localStorage.
import { useEffect, useMemo } from "react";
import { Link } from "react-router-dom";
import type { Category } from "../data/types";
import { CATS, CAT_LABEL, CAT_PLURAL, inCat, parseCat, type Cat } from "../lib/category";
import { useQuery } from "../lib/url";

const KEY = "cat";
const remembered = (): Cat | null => {
  try {
    return parseCat(localStorage.getItem(KEY));
  } catch {
    return null;
  }
};
const remember = (c: Cat | null) => {
  try {
    if (c) localStorage.setItem(KEY, c);
    else localStorage.removeItem(KEY);
  } catch {
    /* private mode */
  }
};

/** The active category (null = All). URL first; a remembered choice is written into the URL on first render. */
export function useCat(): [Cat | null, (c: Cat | null) => void] {
  const q = useQuery();
  const raw = q.get(KEY);
  const cat = parseCat(raw);
  useEffect(() => {
    if (raw !== null) return;
    const r = remembered();
    if (r) q.set({ [KEY]: r });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [raw]);
  const set = (c: Cat | null) => {
    remember(c);
    q.set({ [KEY]: c });
  };
  return [cat, set];
}

/** `path` with the active category carried along. */
export const withCat = (path: string, cat: Cat | null) => (cat ? `${path}${path.includes("?") ? "&" : "?"}cat=${cat}` : path);

/** The category a link should carry: this page's `cat` if any, else the remembered one. */
export const carriedCat = (search: string): Cat | null => parseCat(new URLSearchParams(search).get(KEY)) ?? remembered();

export type Counts = { all: number } & Record<Cat, number>;

/** Rows filtered by the active category plus live counts per chip. */
export function useCatRows<T>(rows: T[], catOf: (r: T) => Category) {
  const [cat, setCat] = useCat();
  const counts = useMemo((): Counts => {
    const n: Record<Cat, number> = { stock: 0, crypto: 0, memecoin: 0 };
    for (const r of rows) {
      const c = parseCat(catOf(r));
      if (c) n[c]++;
    }
    return { all: rows.length, ...n };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows]);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const filtered = useMemo(() => (cat ? rows.filter((r) => inCat(catOf(r), cat)) : rows), [rows, cat]);
  return { cat, setCat, counts, filtered };
}

/** All · Stocks · Crypto · Memecoins, with the live count behind each, as one joined row. */
export function CatFilter({ cat, onChange, counts, label = "Asset category" }: { cat: Cat | null; onChange: (c: Cat | null) => void; counts: Counts; label?: string }) {
  return (
    <span className="seg" role="group" aria-label={label}>
      <button type="button" aria-pressed={cat === null} onClick={() => onChange(null)}>
        All <span className="num">{counts.all}</span>
      </button>
      {CATS.map((c) => (
        <button key={c} type="button" aria-pressed={cat === c} onClick={() => onChange(c)}>
          {CAT_LABEL[c]} <span className="num">{counts[c]}</span>
        </button>
      ))}
    </span>
  );
}

/** One line when a filter leaves a list empty. */
export function CatEmpty({ cat, what = "live", to, cta = "list one →" }: { cat: Cat; what?: string; to?: string; cta?: string }) {
  return (
    <p className="micro cat-empty">
      No {CAT_PLURAL[cat]} {what} ·{" "}
      <Link to={to ?? "/new"} className="runners-cta">
        {cta}
      </Link>
    </p>
  );
}
