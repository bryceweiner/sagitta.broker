// Per-upstream admission control: a token bucket for the request rate, a cap on requests in flight and a separate
// cap on eth_getLogs in flight (OrbitFlare serves one at a time). Waiters are admitted by priority
// (prover > keeper > indexer > api > probe), then in arrival order, with one exception: the indexer may not starve the
// API. After `indexerRun` indexer admissions in a row while an api or probe call waits, the next admission goes to that
// call. An indexer backfill on a slow upstream (testnet's 3 calls a second) otherwise answered every API read busy. A
// waiter that cannot be admitted before its deadline is rejected with BusyError, and the RPC client moves on to the
// next upstream.
//
// The prover's proof path (a price's block pair and eth_getProof) races a deadline of seconds and waits at most 300 ms
// per upstream, so rank alone could not save it: right after a restart the indexer's backfill held both of testnet's
// in-flight places with slow log reads and took every token the moment it came (one every 333 ms), and the proof
// fetches were turned away busy. So each upstream holds a share back for the "prover" priority: every other caller is
// admitted only while one token (where the burst allows two) and one in-flight place (where there are two) stay free.
// The rate is unchanged; what is held back is a floor, which the prover finds at once.
//
// No operation scans or sorts the waiters. Each priority has two FIFOs (log calls and the rest), each waiter has its
// own deadline timer, and api and probe calls may hold only a few places in line (4 × maxInFlight by default). Past
// that a call is busy at once, so a flood of API calls costs a constant amount of work per call and cannot hold back
// a keeper admission.

export const PRIORITIES = ["prover", "keeper", "indexer", "api", "probe"] as const;
export type Priority = (typeof PRIORITIES)[number];

const RANK: Record<Priority, number> = { prover: 0, keeper: 1, indexer: 2, api: 3, probe: 4 };
const PROVER = RANK.prover;
const INDEXER = RANK.indexer;
/** api and probe: the lines the indexer may not starve. */
const LOWER = [RANK.api, RANK.probe] as const;
/** setTimeout's largest delay; a longer wait is a wait without a deadline. */
const MAX_TIMER_MS = 2_147_483_647;

export class BusyError extends Error {
  constructor(
    readonly upstream: string,
    readonly waitedMs: number,
  ) {
    super(`${upstream}: no capacity within ${Math.round(waitedMs)} ms`);
    this.name = "BusyError";
  }
}

export interface LimiterOptions {
  name: string;
  ratePerSec: number;
  burst: number;
  maxInFlight: number;
  /** eth_getLogs calls in flight at once (they also count toward maxInFlight). Default: maxInFlight. */
  maxLogsInFlight?: number;
  /**
   * Waiters allowed per priority; past it a call is rejected with BusyError at once. Default: 4 × maxInFlight for
   * api and probe, no cap for keeper and indexer (the box's own work, which never floods).
   */
  maxQueued?: Partial<Record<Priority, number>>;
  /** Indexer admissions in a row allowed while api or probe calls wait, before one of them goes first. Default 2. */
  indexerRun?: number;
  /**
   * What only the "prover" priority may use: tokens and in-flight places every other caller leaves free. Default one of
   * each, where the burst and maxInFlight leave room for another caller (a burst or maxInFlight of 1 holds nothing).
   */
  reserve?: { tokens?: number; inFlight?: number };
  now?: () => number;
}

export interface AcquireOptions {
  /** The call is an eth_getLogs and takes a log slot too. */
  logs?: boolean;
  /** How long the call may wait for capacity; 0 means only capacity available now. */
  maxWaitMs: number;
  signal?: AbortSignal;
}

export type Release = () => void;

interface Waiter {
  rank: number;
  seq: number;
  logs: boolean;
  start: number;
  resolve: (release: Release) => void;
  reject: (err: unknown) => void;
  timer: ReturnType<typeof setTimeout> | null;
  cleanup: () => void;
}

export interface LimiterStats {
  queued: number;
  inFlight: number;
  logsInFlight: number;
  tokens: number;
  pausedForMs: number;
}

/** A FIFO with O(1) push and shift; removing from the middle (a timeout or an abort) is O(length). */
class Fifo<T> {
  #items: (T | undefined)[] = [];
  #head = 0;

  get size(): number {
    return this.#items.length - this.#head;
  }

  peek(): T | undefined {
    return this.#items[this.#head];
  }

  push(item: T): void {
    this.#items.push(item);
  }

  shift(): T | undefined {
    if (this.#head >= this.#items.length) return undefined;
    const item = this.#items[this.#head];
    this.#items[this.#head++] = undefined;
    if (this.#head === this.#items.length) {
      this.#items = [];
      this.#head = 0;
    } else if (this.#head >= 1024 && this.#head * 2 >= this.#items.length) {
      this.#items = this.#items.slice(this.#head);
      this.#head = 0;
    }
    return item;
  }

  remove(item: T): boolean {
    const i = this.#items.indexOf(item, this.#head);
    if (i < 0) return false;
    if (i === this.#head) this.shift();
    else this.#items.splice(i, 1);
    return true;
  }
}

/** One priority's waiters: other calls and log calls, each in arrival order, and how many places it may hold. */
interface Line {
  plain: Fifo<Waiter>;
  logs: Fifo<Waiter>;
  waiting: number;
  cap: number;
}

export class Limiter {
  readonly name: string;
  readonly #perMs: number;
  readonly #burst: number;
  readonly #maxInFlight: number;
  readonly #maxLogs: number;
  readonly #now: () => number;
  #tokens: number;
  #refilledAt: number;
  #inFlight = 0;
  #logsInFlight = 0;
  #pausedUntil = 0;
  #seq = 0;
  /** By rank: prover, keeper, indexer, api, probe. */
  readonly #lines: Line[];
  /** Tokens and in-flight places held back for the prover priority. */
  readonly #reserveTokens: number;
  readonly #reserveInFlight: number;
  #queued = 0;
  readonly #indexerRun: number;
  /** Indexer admissions in a row while an api or probe call waited. */
  #indexerStreak = 0;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #timerAt = Number.POSITIVE_INFINITY;

  constructor(o: LimiterOptions) {
    if (!(o.ratePerSec > 0) || !(o.burst >= 1) || !(o.maxInFlight >= 1)) throw new Error(`${o.name}: invalid limiter options`);
    this.name = o.name;
    this.#perMs = o.ratePerSec / 1000;
    this.#burst = o.burst;
    this.#maxInFlight = o.maxInFlight;
    this.#maxLogs = Math.max(1, o.maxLogsInFlight ?? o.maxInFlight);
    const line = 4 * o.maxInFlight;
    const caps: Record<Priority, number> = { prover: Number.POSITIVE_INFINITY, keeper: Number.POSITIVE_INFINITY, indexer: Number.POSITIVE_INFINITY, api: line, probe: line, ...o.maxQueued };
    this.#lines = PRIORITIES.map((p) => ({ plain: new Fifo<Waiter>(), logs: new Fifo<Waiter>(), waiting: 0, cap: Math.max(0, caps[p]) }));
    this.#indexerRun = Math.max(1, Math.floor(o.indexerRun ?? 2));
    // a floor others leave, never so deep that nobody else could be admitted at all
    this.#reserveTokens = Math.max(0, Math.min(Math.floor(o.reserve?.tokens ?? 1), Math.floor(o.burst) - 1));
    this.#reserveInFlight = Math.max(0, Math.min(Math.floor(o.reserve?.inFlight ?? 1), o.maxInFlight - 1));
    this.#now = o.now ?? Date.now;
    this.#tokens = o.burst;
    this.#refilledAt = this.#now();
  }

  /** Waits for capacity. The returned function must be called once the request has finished. */
  acquire(priority: Priority, o: AcquireOptions): Promise<Release> {
    if (o.signal?.aborted) return Promise.reject(o.signal.reason);
    const rank = RANK[priority];
    const logs = o.logs ?? false;
    const now = this.#now();
    if (!this.#waitingAtOrAbove(rank) && this.#admissible(logs, now, rank)) return Promise.resolve(this.#take(logs));
    // no time to wait, or this priority's places in line are taken: busy now, without queueing
    const line = this.#lines[rank]!;
    if (!(o.maxWaitMs > 0) || line.waiting >= line.cap) return Promise.reject(new BusyError(this.name, 0));
    return new Promise<Release>((resolve, reject) => {
      const w: Waiter = { rank, seq: ++this.#seq, logs, start: now, resolve, reject, timer: null, cleanup: () => {} };
      if (o.maxWaitMs <= MAX_TIMER_MS) {
        w.timer = setTimeout(() => {
          w.timer = null;
          if (this.#leave(w)) reject(new BusyError(this.name, this.#now() - w.start));
        }, Math.ceil(o.maxWaitMs));
      }
      const signal = o.signal;
      if (signal) {
        const onAbort = () => {
          if (this.#leave(w)) reject(signal.reason);
        };
        signal.addEventListener("abort", onAbort, { once: true });
        w.cleanup = () => signal.removeEventListener("abort", onAbort);
      }
      (logs ? line.logs : line.plain).push(w);
      line.waiting++;
      this.#queued++;
      this.#pump();
    });
  }

  /** Capacity right now without queueing (and never ahead of an equal or higher priority waiter), else null. */
  tryAcquire(priority: Priority, logs = false): Release | null {
    if (this.#waitingAtOrAbove(RANK[priority]) || !this.#admissible(logs, this.#now(), RANK[priority])) return null;
    return this.#take(logs);
  }

  /** Admit nothing before `untilMs` (an upstream answered 429). */
  pause(untilMs: number): void {
    if (untilMs <= this.#pausedUntil) return;
    this.#pausedUntil = untilMs;
    this.#pump();
  }

  stats(): LimiterStats {
    const now = this.#now();
    this.#refill(now);
    return {
      queued: this.#queued,
      inFlight: this.#inFlight,
      logsInFlight: this.#logsInFlight,
      tokens: Math.floor(this.#tokens * 100) / 100,
      pausedForMs: Math.max(0, this.#pausedUntil - now),
    };
  }

  #waitingAtOrAbove(rank: number): boolean {
    for (let r = 0; r <= rank; r++) if (this.#lines[r]!.waiting > 0) return true;
    return false;
  }

  #refill(now: number) {
    if (now > this.#refilledAt) {
      this.#tokens = Math.min(this.#burst, this.#tokens + (now - this.#refilledAt) * this.#perMs);
      this.#refilledAt = now;
    }
  }

  #admissible(logs: boolean, now: number, rank: number): boolean {
    this.#refill(now);
    return now >= this.#pausedUntil && this.#fits(rank) && (!logs || this.#logsInFlight < this.#maxLogs);
  }

  /** Whether a call of this rank fits the tokens and in-flight places it may use (all of them for the prover). */
  #fits(rank: number): boolean {
    const held = rank === PROVER ? 0 : 1;
    return this.#tokens >= 1 + held * this.#reserveTokens && this.#inFlight < this.#maxInFlight - held * this.#reserveInFlight;
  }

  #take(logs: boolean): Release {
    this.#tokens -= 1;
    this.#inFlight++;
    if (logs) this.#logsInFlight++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#inFlight--;
      if (logs) this.#logsInFlight--;
      this.#pump();
    };
  }

  /** Takes a timed-out or aborted waiter out of line. False when it was already admitted or rejected. */
  #leave(w: Waiter): boolean {
    if (!this.#fifo(w).remove(w)) return false;
    this.#settle(w);
    this.#pump();
    return true;
  }

  #fifo(w: Waiter): Fifo<Waiter> {
    const line = this.#lines[w.rank]!;
    return w.logs ? line.logs : line.plain;
  }

  #settle(w: Waiter) {
    this.#lines[w.rank]!.waiting--;
    this.#queued--;
    if (w.timer) clearTimeout(w.timer);
    w.timer = null;
    w.cleanup();
  }

  /**
   * The next waiter to admit: the highest priority, then the earliest arrival; a log call only while a log slot is
   * free. The keeper always goes first; the indexer goes before api and probe except every `indexerRun + 1`-th turn
   * while they wait.
   */
  #next(): Waiter | undefined {
    const logsFree = this.#logsInFlight < this.#maxLogs;
    const head = (line: Line): Waiter | undefined => {
      const a = line.plain.peek();
      const b = logsFree ? line.logs.peek() : undefined;
      return a && b ? (a.seq < b.seq ? a : b) : (a ?? b);
    };
    for (let r = 0; r < INDEXER; r++) {
      const w = head(this.#lines[r]!);
      if (w) return w;
    }
    const indexer = head(this.#lines[INDEXER]!);
    const lower = head(this.#lines[LOWER[0]]!) ?? head(this.#lines[LOWER[1]]!);
    if (indexer && lower && this.#indexerStreak >= this.#indexerRun) return lower;
    return indexer ?? lower;
  }

  #pump() {
    const now = this.#now();
    while (this.#queued > 0) {
      this.#refill(now);
      if (now < this.#pausedUntil || this.#tokens < 1 || this.#inFlight >= this.#maxInFlight) break;
      const w = this.#next();
      if (!w) break; // only log calls wait, and the log slots are full: a log call's release pumps again
      // the head of the line is not the prover and only the prover's share is left: wait (a token's timer or a release)
      if (!this.#fits(w.rank)) break;
      const lowerWaiting = this.#lines[LOWER[0]]!.waiting + this.#lines[LOWER[1]]!.waiting > (w.rank > INDEXER ? 1 : 0);
      if (w.rank === INDEXER) this.#indexerStreak = lowerWaiting ? this.#indexerStreak + 1 : 0;
      else if (w.rank > INDEXER) this.#indexerStreak = 0;
      this.#fifo(w).shift();
      this.#settle(w);
      w.resolve(this.#take(w.logs));
    }
    this.#schedule(now);
  }

  /** A timer for the next token or the end of a pause, while someone waits. Deadlines have their own timers. */
  #schedule(now: number) {
    let at = Number.POSITIVE_INFINITY;
    if (this.#queued > 0) {
      // the tokens the head of the line needs: one, or one above the prover's share
      const w = this.#next();
      const need = w && w.rank !== PROVER ? 1 + this.#reserveTokens : 1;
      if (now < this.#pausedUntil) at = this.#pausedUntil;
      else if (w && this.#tokens < need) at = now + (need - this.#tokens) / this.#perMs;
    }
    if (at === Number.POSITIVE_INFINITY) {
      // nobody waits, or only requests in flight hold the line (their release pumps)
      if (this.#timer && this.#queued === 0) {
        clearTimeout(this.#timer);
        this.#timer = null;
        this.#timerAt = Number.POSITIVE_INFINITY;
      }
      return;
    }
    if (this.#timer && this.#timerAt <= at) return;
    if (this.#timer) clearTimeout(this.#timer);
    this.#timerAt = at;
    this.#timer = setTimeout(
      () => {
        this.#timer = null;
        this.#timerAt = Number.POSITIVE_INFINITY;
        this.#pump();
      },
      Math.max(1, Math.ceil(at - now)),
    );
  }
}
