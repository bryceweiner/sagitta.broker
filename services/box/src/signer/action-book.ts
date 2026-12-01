// The issuer read's book (signer/actions.ts, docs/elysium-issuer-actions.md): what the signer keeps of the stock issuers'
// own actions, in its sqlite beside the SupplyBook (the mint walk's), kept across restarts. Each issuer authority's walked
// signatures (`issuer_walks`, `issuer_walked`: its stretches, as a mint's are kept); what each fetched transaction did to
// each mint it touched (`issuer_facts`: its MintTo and Burn moves, UpdateMultipliers, the mint's creation, SetAuthority
// changes), for every mint, so a mint whose authority is shared reads what that authority did before the mint was tracked;
// each mint's supply reads (`issuer_reads`, one a walker step and one an ask); and each tracked mint's authorities over
// time (`issuer_mints`). `trim` forgets what no reading can need any more.

import type { Database } from "bun:sqlite";
import type { AuthorityChange, AuthorityRole, MintFacts, SupplyMove, SupplyRead, Walked, Walks, WalkStore } from "./actions";

/** One holder of a role: `address` held it from slot `from` to slot `to`, both inclusive (null: still holds it; null address: none). */
export interface Span {
  readonly address: string | null;
  readonly from: bigint;
  readonly to: bigint | null;
}

/** A slot range (lo, hi] the issuer read cannot vouch for, and why. */
export interface Gap {
  readonly lo: bigint;
  readonly hi: bigint;
  readonly why: string;
}

/**
 * A mint the issuer read tracks: the slot of its first supply read (`since`: no range that begins before it is covered),
 * the newest read whose authorities were compared with the spans (`seen`), each role's holders over time (oldest first;
 * the first held it since before tracking began), the ranges an authority change could not be followed across
 * (`broken`), and why it cannot be covered at all (an extension that could move tokens out of the supply's view), or null.
 */
export interface Tracked {
  readonly since: bigint;
  readonly seen: bigint;
  readonly spans: Readonly<Record<AuthorityRole, readonly Span[]>>;
  readonly broken: readonly Gap[];
  readonly uncoverable: string | null;
}

/** The issuer read's book: authorities' walks (a WalkStore keyed by authority), facts and reads by mint, tracked mints. */
export interface ActionBook extends WalkStore {
  /** Every authority with walks kept. */
  authorities(): string[];
  /** The facts kept for the mint at slots in (after, upTo], in slot order. */
  facts(mint: string, after: bigint, upTo: bigint): MintFacts[];
  putFacts(mint: string, f: MintFacts): void;
  /** The mint's supply reads at slots in [from, upTo], in slot order. */
  reads(mint: string, from: bigint, upTo: bigint): SupplyRead[];
  /** The newest read at or before `slot`, or null. */
  readAtOrBefore(mint: string, slot: bigint): SupplyRead | null;
  putRead(mint: string, r: SupplyRead): void;
  tracked(mint: string): Tracked | null;
  setTracked(mint: string, t: Tracked): void;
  trackedMints(): string[];
  /**
   * Whether an authority's walk fetched this transaction already (its facts are kept for every mint it touched, so
   * another authority whose history lists it never fetches it again: each transaction is fetched once).
   */
  fetched(signature: string): boolean;
  putFetched(signature: string, slot: bigint): void;
  /**
   * Forgets what no reading at or after `cut` can need: each tracked mint's coverage then begins at its newest read at or
   * before `cut` (reads and facts older than that go, and gaps wholly before it), and every fetched mark before `cut`
   * goes; every untracked mint's facts before `untrackedCut` (default `cut`) go, since a mint's coverage begins at its
   * first read. Authorities' walks are left as they are: a mint's coverage is bounded by its `since`.
   */
  trim(cut: bigint, untrackedCut?: bigint): void;
}

const NO_WALKS: Walks = { main: null, top: null, born: null, asked: null, floor: null };
const bySlot = (a: { slot: bigint; signature?: string }, b: { slot: bigint; signature?: string }) =>
  a.slot < b.slot ? -1 : a.slot > b.slot ? 1 : (a.signature ?? "") < (b.signature ?? "") ? -1 : (a.signature ?? "") > (b.signature ?? "") ? 1 : 0;

type PlainWalked = { lo: string; hi: string; resume: string | null };
const plainWalked = (w: Walked | null): PlainWalked | null => (w ? { lo: w.lo.toString(), hi: w.hi.toString(), resume: w.resume } : null);
const walkedOf = (w: PlainWalked | null): Walked | null => (w ? { lo: BigInt(w.lo), hi: BigInt(w.hi), resume: w.resume } : null);
export const walksJson = (w: Walks): string =>
  JSON.stringify({ main: plainWalked(w.main), top: plainWalked(w.top), born: w.born === null ? null : w.born.toString(), asked: w.asked ?? null, floor: w.floor === undefined || w.floor === null ? null : w.floor.toString() });
export const walksOfJson = (s: string): Walks => {
  const j = JSON.parse(s) as { main: PlainWalked | null; top: PlainWalked | null; born: string | null; asked?: number | null; floor?: string | null };
  return { main: walkedOf(j.main), top: walkedOf(j.top), born: j.born === null ? null : BigInt(j.born), asked: j.asked ?? null, floor: j.floor === undefined || j.floor === null ? null : BigInt(j.floor) };
};

type PlainMove = [SupplyMove["kind"], string, string | null, number | null, string | null, string | null, string, string];
type PlainFacts = { m: PlainMove[]; u: [number, number][]; c: 0 | 1; a: [AuthorityRole, string | null, string | null][] };
export const factsJson = (f: MintFacts): string =>
  JSON.stringify({
    m: f.moves.map((x): PlainMove => [x.kind, x.amount.toString(), x.authority, x.index, x.account, x.owner, x.pre.toString(), x.post.toString()]),
    u: f.multipliers.map((x): [number, number] => [x.multiplier, x.effectiveAt]),
    c: f.creates ? 1 : 0,
    a: f.authorities.map((x): [AuthorityRole, string | null, string | null] => [x.role, x.from, x.to]),
  } satisfies PlainFacts);
export const factsOfJson = (slot: bigint, signature: string, s: string): MintFacts => {
  const j = JSON.parse(s) as PlainFacts;
  return {
    slot,
    signature,
    moves: j.m.map(([kind, amount, authority, index, account, owner, pre, post]) => ({ kind, amount: BigInt(amount), authority, index, account, owner, pre: BigInt(pre), post: BigInt(post) })),
    multipliers: j.u.map(([multiplier, effectiveAt]) => ({ multiplier, effectiveAt })),
    creates: j.c === 1,
    authorities: j.a.map(([role, from, to]): AuthorityChange => ({ role, from, to })),
  };
};

type PlainSpan = [string | null, string, string | null];
type PlainTracked = { since: string; seen: string; spans: Record<AuthorityRole, PlainSpan[]>; broken: [string, string, string][]; uncoverable: string | null };
export const trackedJson = (t: Tracked): string => {
  const spans = (list: readonly Span[]) => list.map((s): PlainSpan => [s.address, s.from.toString(), s.to === null ? null : s.to.toString()]);
  return JSON.stringify({
    since: t.since.toString(),
    seen: t.seen.toString(),
    spans: { mint: spans(t.spans.mint), delegate: spans(t.spans.delegate), scaled: spans(t.spans.scaled) },
    broken: t.broken.map((g): [string, string, string] => [g.lo.toString(), g.hi.toString(), g.why]),
    uncoverable: t.uncoverable,
  } satisfies PlainTracked);
};
export const trackedOfJson = (s: string): Tracked => {
  const j = JSON.parse(s) as PlainTracked;
  const spans = (list: PlainSpan[]) => list.map(([address, from, to]): Span => ({ address, from: BigInt(from), to: to === null ? null : BigInt(to) }));
  return {
    since: BigInt(j.since),
    seen: BigInt(j.seen),
    spans: { mint: spans(j.spans.mint), delegate: spans(j.spans.delegate), scaled: spans(j.spans.scaled) },
    broken: j.broken.map(([lo, hi, why]) => ({ lo: BigInt(lo), hi: BigInt(hi), why })),
    uncoverable: j.uncoverable,
  };
};

/** Each tracked mint's coverage moved up to its newest read at or before `cut`: the mints whose coverage moved, and to where. */
function trimmed(t: Tracked, newest: SupplyRead | null, cut: bigint): Tracked | null {
  if (t.since >= cut || newest === null || newest.slot <= t.since) return null;
  return { ...t, since: newest.slot, broken: t.broken.filter((g) => g.hi > newest.slot) };
}

/** An ActionBook in memory (tests, and a reader given none). */
export function memoryActionBook(): ActionBook {
  const walks = new Map<string, Walks>();
  const walked = new Map<string, Map<bigint, Set<string>>>();
  const facts = new Map<string, Map<string, MintFacts>>();
  const reads = new Map<string, Map<bigint, SupplyRead>>();
  const tracked = new Map<string, Tracked>();
  const fetched = new Map<string, bigint>();
  const readsOf = (mint: string) => [...(reads.get(mint)?.values() ?? [])].sort(bySlot);
  const self: ActionBook = {
    fetched: (signature) => fetched.has(signature),
    putFetched: (signature, slot) => void fetched.set(signature, slot),
    walks: (key) => walks.get(key) ?? NO_WALKS,
    setWalks: (key, w) => void walks.set(key, w),
    walked: (key, slot) => new Set(walked.get(key)?.get(slot) ?? []),
    putWalked: (key, slot, signature) => {
      const m = walked.get(key) ?? new Map<bigint, Set<string>>();
      m.set(slot, (m.get(slot) ?? new Set()).add(signature));
      walked.set(key, m);
    },
    pruneWalked: (key, keep) => {
      const m = walked.get(key);
      if (m) for (const slot of [...m.keys()]) if (!keep.includes(slot)) m.delete(slot);
    },
    authorities: () => [...walks.keys()],
    facts: (mint, after, upTo) => [...(facts.get(mint)?.values() ?? [])].filter((f) => f.slot > after && f.slot <= upTo).sort(bySlot),
    putFacts: (mint, f) => {
      const m = facts.get(mint) ?? new Map<string, MintFacts>();
      if (!m.has(f.signature)) m.set(f.signature, f);
      facts.set(mint, m);
    },
    reads: (mint, from, upTo) => readsOf(mint).filter((r) => r.slot >= from && r.slot <= upTo),
    readAtOrBefore: (mint, slot) => readsOf(mint).filter((r) => r.slot <= slot).at(-1) ?? null,
    putRead: (mint, r) => {
      const m = reads.get(mint) ?? new Map<bigint, SupplyRead>();
      m.set(r.slot, r);
      reads.set(mint, m);
    },
    tracked: (mint) => tracked.get(mint) ?? null,
    setTracked: (mint, t) => void tracked.set(mint, t),
    trackedMints: () => [...tracked.keys()],
    trim: (cut, untrackedCut = cut) => {
      for (const [mint, t] of tracked) {
        const next = trimmed(t, self.readAtOrBefore(mint, cut), cut);
        if (!next) continue;
        tracked.set(mint, next);
        for (const slot of [...(reads.get(mint)?.keys() ?? [])]) if (slot < next.since) reads.get(mint)!.delete(slot);
        for (const [sig, f] of [...(facts.get(mint) ?? [])]) if (f.slot <= next.since) facts.get(mint)!.delete(sig);
      }
      for (const [mint, m] of facts) if (!tracked.has(mint)) for (const [sig, f] of [...m]) if (f.slot < untrackedCut) m.delete(sig);
      for (const [sig, slot] of [...fetched]) if (slot < cut) fetched.delete(sig);
    },
  };
  return self;
}

/** The ActionBook in sqlite: the signer's (signer.sqlite), kept across restarts. */
export function sqliteActionBook(db: Database): ActionBook {
  db.exec(`CREATE TABLE IF NOT EXISTS issuer_walks (address TEXT PRIMARY KEY, walks TEXT NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS issuer_walked (address TEXT NOT NULL, slot INTEGER NOT NULL, signature TEXT NOT NULL, PRIMARY KEY (address, slot, signature)) STRICT;
    CREATE TABLE IF NOT EXISTS issuer_facts (mint TEXT NOT NULL, signature TEXT NOT NULL, slot INTEGER NOT NULL, facts TEXT NOT NULL, PRIMARY KEY (mint, signature)) STRICT;
    CREATE INDEX IF NOT EXISTS issuer_facts_slot ON issuer_facts (mint, slot);
    CREATE TABLE IF NOT EXISTS issuer_reads (mint TEXT NOT NULL, slot INTEGER NOT NULL, supply TEXT NOT NULL, PRIMARY KEY (mint, slot)) STRICT;
    CREATE TABLE IF NOT EXISTS issuer_mints (mint TEXT PRIMARY KEY, tracked TEXT NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS issuer_fetched (signature TEXT PRIMARY KEY, slot INTEGER NOT NULL) STRICT;
    CREATE INDEX IF NOT EXISTS issuer_fetched_slot ON issuer_fetched (slot);`);
  const getFetched = db.query<{ n: number }, [string]>("SELECT 1 AS n FROM issuer_fetched WHERE signature = ?");
  const putFetched = db.query("INSERT OR IGNORE INTO issuer_fetched (signature, slot) VALUES (?, ?)");
  const getWalks = db.query<{ walks: string }, [string]>("SELECT walks FROM issuer_walks WHERE address = ?");
  const setWalks = db.query("INSERT INTO issuer_walks (address, walks) VALUES (?, ?) ON CONFLICT (address) DO UPDATE SET walks = excluded.walks");
  const allWalks = db.query<{ address: string }, []>("SELECT address FROM issuer_walks ORDER BY address");
  const getWalked = db.query<{ signature: string }, [string, number]>("SELECT signature FROM issuer_walked WHERE address = ? AND slot = ?");
  const putWalked = db.query("INSERT OR IGNORE INTO issuer_walked (address, slot, signature) VALUES (?, ?, ?)");
  const getFacts = db.query<{ signature: string; slot: number; facts: string }, [string, number, number]>("SELECT signature, slot, facts FROM issuer_facts WHERE mint = ? AND slot > ? AND slot <= ? ORDER BY slot, signature");
  const putFacts = db.query("INSERT OR IGNORE INTO issuer_facts (mint, signature, slot, facts) VALUES (?, ?, ?, ?)");
  const getReads = db.query<{ slot: number; supply: string }, [string, number, number]>("SELECT slot, supply FROM issuer_reads WHERE mint = ? AND slot >= ? AND slot <= ? ORDER BY slot");
  const readBefore = db.query<{ slot: number; supply: string }, [string, number]>("SELECT slot, supply FROM issuer_reads WHERE mint = ? AND slot <= ? ORDER BY slot DESC LIMIT 1");
  const putRead = db.query("INSERT INTO issuer_reads (mint, slot, supply) VALUES (?, ?, ?) ON CONFLICT (mint, slot) DO UPDATE SET supply = excluded.supply");
  const getTracked = db.query<{ tracked: string }, [string]>("SELECT tracked FROM issuer_mints WHERE mint = ?");
  const setTracked = db.query("INSERT INTO issuer_mints (mint, tracked) VALUES (?, ?) ON CONFLICT (mint) DO UPDATE SET tracked = excluded.tracked");
  const allTracked = db.query<{ mint: string }, []>("SELECT mint FROM issuer_mints ORDER BY mint");
  const self: ActionBook = {
    fetched: (signature) => getFetched.get(signature) !== null,
    putFetched: (signature, slot) => void putFetched.run(signature, Number(slot)),
    walks: (key) => {
      const r = getWalks.get(key);
      return r ? walksOfJson(r.walks) : NO_WALKS;
    },
    setWalks: (key, w) => void setWalks.run(key, walksJson(w)),
    walked: (key, slot) => new Set(getWalked.all(key, Number(slot)).map((r) => r.signature)),
    putWalked: (key, slot, signature) => void putWalked.run(key, Number(slot), signature),
    pruneWalked: (key, keep) => {
      const slots = keep.map(Number);
      db.query(`DELETE FROM issuer_walked WHERE address = ?${slots.length ? ` AND slot NOT IN (${slots.map(() => "?").join(", ")})` : ""}`).run(key, ...slots);
    },
    authorities: () => allWalks.all().map((r) => r.address),
    facts: (mint, after, upTo) => getFacts.all(mint, Number(after), Number(upTo)).map((r) => factsOfJson(BigInt(r.slot), r.signature, r.facts)),
    putFacts: (mint, f) => void putFacts.run(mint, f.signature, Number(f.slot), factsJson(f)),
    reads: (mint, from, upTo) => getReads.all(mint, Number(from), Number(upTo)).map((r) => ({ slot: BigInt(r.slot), supply: BigInt(r.supply) })),
    readAtOrBefore: (mint, slot) => {
      const r = readBefore.get(mint, Number(slot));
      return r ? { slot: BigInt(r.slot), supply: BigInt(r.supply) } : null;
    },
    putRead: (mint, r) => void putRead.run(mint, Number(r.slot), r.supply.toString()),
    tracked: (mint) => {
      const r = getTracked.get(mint);
      return r ? trackedOfJson(r.tracked) : null;
    },
    setTracked: (mint, t) => void setTracked.run(mint, trackedJson(t)),
    trackedMints: () => allTracked.all().map((r) => r.mint),
    trim: (cut, untrackedCut = cut) => {
      db.transaction(() => {
        const mints = allTracked.all().map((r) => r.mint);
        for (const mint of mints) {
          const next = trimmed(self.tracked(mint)!, self.readAtOrBefore(mint, cut), cut);
          if (!next) continue;
          self.setTracked(mint, next);
          db.query("DELETE FROM issuer_reads WHERE mint = ? AND slot < ?").run(mint, Number(next.since));
          db.query("DELETE FROM issuer_facts WHERE mint = ? AND slot <= ?").run(mint, Number(next.since));
        }
        db.query(`DELETE FROM issuer_facts WHERE slot < ?${mints.length ? ` AND mint NOT IN (${mints.map(() => "?").join(", ")})` : ""}`).run(Number(untrackedCut), ...mints);
        db.query("DELETE FROM issuer_fetched WHERE slot < ?").run(Number(cut));
      })();
    },
  };
  return self;
}
