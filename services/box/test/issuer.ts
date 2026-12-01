// A stand-in for the issuer reader (signer/actions.ts) the signer's and the watchdog's tests share: one mint's state as
// it reads now, its supply changes by slot (the finalized history the split rule reads), a finalized slot, block times
// and skipped slots. Each test moves it between reads, as the chain would move.
import { byUpdateOrder, IssuerNotFinal, IssuerNotRead, NoBlock, SlotNotConfirmed, type IssuerReader, type IssuerState, type MultiplierUpdate, type ScaledUi, type SupplyChange } from "../src/signer/actions";

/** Backpack's freeze authority and permanent delegate (config's STOCK_ISSUERS.backpack). */
export const BACKPACK = "2cVYpagTt7ZGc3mmTXBa7fAznUtx5DUu6aCq8uVDaf4a";
/** A tick in wad: `ticks` whole 1.0001-ticks. */
export const ticks = (n: number): bigint => BigInt(Math.round(n)) * 10n ** 18n;

export interface FakeIssuer extends IssuerReader {
  /** The mint as it reads now. */
  now: IssuerState;
  /** The raw supply before every change. */
  base: bigint;
  /** Supply changes (any order). */
  changes: SupplyChange[];
  /** UpdateMultiplier transactions (any order). */
  multipliers: MultiplierUpdate[];
  /** The slot the finalized history answers at. */
  finalized: bigint;
  /**
   * The finalized history answers at `finalized` even when asked for a later slot (an upstream that does not honour
   * `minContextSlot`); by default a later `upTo` throws IssuerNotFinal, as the real reader does.
   */
  lagging: boolean;
  /** Slots with no block. */
  skipped: Set<bigint>;
  /** Slots the node asked has not confirmed yet: their block times throw SlotNotConfirmed. */
  unconfirmed: Set<bigint>;
  /** A read that fails (every method), or null. */
  failing: Error | null;
  /** Each call, as `method:slot` or `method:mint`. */
  readonly calls: string[];
  /** What the signer asked the walker to keep (`want`: the mint and its floor) and to leave (`unwant`), in order. */
  readonly wants: (readonly [string, bigint | null])[];
  readonly unwants: string[];
  want(mint: string, floor: bigint | null): Promise<void>;
  unwant(mint: string): Promise<void>;
}

/** A slot's block time: 400 ms a slot from a fixed origin. */
export const timeOf = (slot: bigint) => 1_786_000_000 + Math.floor(Number(slot) * 0.4);

/**
 * A change by the issuer (`issuer` = `net`) or by a holder (`issuer` 0), with no holder's balance scaled: issuance (a
 * mint into a new account) or a burn.
 */
export const change = (slot: bigint, net: bigint, by: "issuer" | "holder" = "issuer"): SupplyChange => ({ slot, signature: `sig${slot}${by}`, net, issuer: by === "issuer" ? net : 0n });

/**
 * The issuer's change to named holders' balances in one transaction (MintTo, or the permanent delegate's Burn): each
 * `[holder, before, after]`, its owner the holder's name (or `owner` for every one).
 */
export const adjust = (slot: bigint, holders: readonly (readonly [string, bigint, bigint])[], o: { owner?: string; tag?: string } = {}): SupplyChange => {
  const net = holders.reduce((s, [, pre, post]) => s + post - pre, 0n);
  return { slot, signature: `sig${slot}${o.tag ?? "adjust"}`, net, issuer: net, accounts: holders.map(([h, pre, post]) => ({ account: `acct-${h}`, owner: o.owner ?? `owner-${h}`, pre, post })) };
};

/** A balance adjustment by n:m of `holders` equal holders whose balances add up to `supply`, in one transaction (Backpack's split). */
export const split = (slot: bigint, supply: bigint, n: number, m: number, holders = 4): SupplyChange => {
  const each = supply / BigInt(holders);
  return adjust(
    slot,
    Array.from({ length: holders }, (_, i) => [`h${i}`, each, (each * BigInt(n)) / BigInt(m)] as const),
    { tag: `split${n}:${m}` },
  );
};

/**
 * An UpdateMultiplier at `slot` setting `multiplier`, effective at `effectiveAt` (default: at once, its own block time);
 * `index` places it among its transaction's updates (one transaction per slot here).
 */
export const update = (slot: bigint, multiplier: number, effectiveAt: number = timeOf(slot), index = 0): MultiplierUpdate => ({ slot, signature: `upd${slot}`, index, multiplier, effectiveAt });

export function fakeIssuer(o: { scaled?: ScaledUi | null; backpack?: boolean; mintAuthority?: string | null; base?: bigint; changes?: SupplyChange[]; multipliers?: MultiplierUpdate[]; finalized?: bigint } = {}): FakeIssuer {
  const self: FakeIssuer = {
    now: {
      supply: o.base ?? 1_000_000n,
      scaled: o.scaled ?? null,
      mintAuthority: o.mintAuthority ?? null,
      freezeAuthority: o.backpack ? BACKPACK : null,
      permanentDelegate: o.backpack ? BACKPACK : null,
    },
    base: o.base ?? 1_000_000n,
    changes: o.changes ?? [],
    multipliers: o.multipliers ?? [],
    finalized: o.finalized ?? 1_000_000n,
    lagging: false,
    skipped: new Set(),
    unconfirmed: new Set(),
    failing: null,
    calls: [],
    wants: [],
    unwants: [],
    async want(mint, floor) {
      self.wants.push([mint, floor]);
    },
    async unwant(mint) {
      self.unwants.push(mint);
    },
    async state(mint) {
      self.calls.push(`state:${mint}`);
      if (self.failing) throw self.failing;
      return self.now;
    },
    async blockTime(slot, bo = {}) {
      self.calls.push(`blockTime:${slot}${bo.exact ? ":exact" : ""}`);
      if (self.failing) throw self.failing;
      if (self.unconfirmed.has(slot)) throw new SlotNotConfirmed(slot, "fake");
      if (self.skipped.has(slot)) {
        if (bo.exact) throw new NoBlock(slot);
        let at = slot;
        while (self.skipped.has(at)) at++;
        return timeOf(at);
      }
      return timeOf(slot);
    },
    async ledger(mint, since, lo = {}) {
      self.calls.push(`ledger:${mint}:${since}`);
      if (self.failing) throw self.failing;
      if (lo.upTo !== undefined && lo.upTo > self.finalized && !self.lagging) throw new IssuerNotFinal(`slot ${lo.upTo} is past the finalized history (${self.finalized})`, self.finalized);
      if (since > self.finalized) throw new IssuerNotRead(`slot ${since} is past the finalized history`);
      const upTo = self.changes.filter((c) => c.slot <= self.finalized);
      const supply = upTo.reduce((s, c) => s + c.net, self.base);
      const multipliers = self.multipliers.filter((u) => u.slot > since && u.slot <= self.finalized).sort(byUpdateOrder);
      return { slot: self.finalized, supply, since, changes: upTo.filter((c) => c.slot > since).sort((a, b) => (a.slot < b.slot ? -1 : 1)), multipliers };
    },
  };
  return self;
}
