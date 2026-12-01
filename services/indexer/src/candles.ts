// The chart builds bars from a step-function price: each bar opens at the rate in effect when it starts (the
// previous close), and quiet periods carry the last rate forward, "so the chart is the step line the rate actually
// is". Pool prices after each swap are the same kind of series, so the candles here keep that rule. The port splits
// `bars()` in two: `applyTrade` folds swaps into stored candles as they are indexed, and `fillCandles` carries the
// close through buckets without trades when they are read. Added for Sagitta: ETH and coin volume, buy and sell counts,
// and the 24 h summary. Dropped: the TradingView datafeed shim (the web app owns charts) and its fetch cache.

/** 1m, 5m and 1h, in seconds. */
export const RESOLUTIONS = [60, 300, 3_600] as const;
export type Resolution = (typeof RESOLUTIONS)[number];

export type TradePoint = {
  /** Unix seconds. */
  readonly ts: number;
  /** Total order within a pool: blockNumber · 1e6 + logIndex. */
  readonly ord: number;
  /** ETH per whole coin after the swap. */
  readonly price: number;
  /** |WETH| moved (wei) and |coin| moved (raw). */
  readonly ethWei: bigint;
  readonly coinRaw: bigint;
  readonly side: "buy" | "sell";
};

export type Candle = {
  /** Bucket start, unix seconds. */
  readonly bucket: number;
  readonly open: number;
  readonly high: number;
  readonly low: number;
  readonly close: number;
  /** The ord of the trade that set `close` (0 for a carried candle). */
  readonly closeOrd: number;
  readonly volumeEth: bigint;
  readonly volumeCoin: bigint;
  readonly buys: number;
  readonly sells: number;
};

export const ord = (blockNumber: number, logIndex: number): number => blockNumber * 1_000_000 + logIndex;

export const bucketOf = (ts: number, res: number): number => Math.floor(ts / res) * res;

/**
 * Fold one trade into its bucket. A bucket's first trade opens it at `prevClose` (the price in effect when the bucket
 * started), or at its own price when there is no earlier trade. Trades must arrive in `ord` order per pool, which the
 * indexer guarantees (one cursor per pool); `close` also refuses to move backwards if they don't.
 */
export function applyTrade(c: Candle | undefined, t: TradePoint, res: number, prevClose: number | undefined): Candle {
  const bucket = bucketOf(t.ts, res);
  if (!c) {
    const open = prevClose ?? t.price;
    return {
      bucket,
      open,
      high: Math.max(open, t.price),
      low: Math.min(open, t.price),
      close: t.price,
      closeOrd: t.ord,
      volumeEth: t.ethWei,
      volumeCoin: t.coinRaw,
      buys: t.side === "buy" ? 1 : 0,
      sells: t.side === "sell" ? 1 : 0,
    };
  }
  if (c.bucket !== bucket) throw new RangeError(`trade at ${t.ts} is not in bucket ${c.bucket}`);
  const later = t.ord > c.closeOrd;
  return {
    bucket,
    open: c.open,
    high: Math.max(c.high, t.price),
    low: Math.min(c.low, t.price),
    close: later ? t.price : c.close,
    closeOrd: later ? t.ord : c.closeOrd,
    volumeEth: c.volumeEth + t.ethWei,
    volumeCoin: c.volumeCoin + t.coinRaw,
    buys: c.buys + (t.side === "buy" ? 1 : 0),
    sells: c.sells + (t.side === "sell" ? 1 : 0),
  };
}

/** Fold a run of trades (ordered) into candles at `res`. */
export function candlesOf(trades: readonly TradePoint[], res: number, prevClose?: number): Candle[] {
  const out: Candle[] = [];
  let last = prevClose;
  for (const t of trades) {
    const cur = out[out.length - 1];
    const same = cur && cur.bucket === bucketOf(t.ts, res);
    const next = applyTrade(same ? cur : undefined, t, res, same ? undefined : last);
    if (same) out[out.length - 1] = next;
    else out.push(next);
    last = next.close;
  }
  return out;
}

export const MAX_BUCKETS = 10_000;

/**
 * Candles for [from, to) at `res` with quiet buckets filled: each carries the last close as a flat, zero-volume candle
 * (bars()'s loop). `stored` must be sorted by bucket. Bars start at `from` (aligned down) or at the first trade,
 * whichever is later, unless `prevClose` gives the price in effect before `from`.
 */
export function fillCandles(stored: readonly Candle[], res: number, from: number, to: number, prevClose?: number): Candle[] {
  const first = stored[0];
  if (prevClose === undefined && !first) return [];
  let start = bucketOf(from, res);
  if (prevClose === undefined && first && first.bucket > start) start = first.bucket;
  if ((to - start) / res > MAX_BUCKETS) throw new RangeError(`more than ${MAX_BUCKETS} buckets: narrow the range or use a coarser resolution`);
  const out: Candle[] = [];
  let i = 0;
  while (i < stored.length && stored[i]!.bucket < start) prevClose = stored[i++]!.close;
  let last = prevClose;
  for (let t = start; t < to; t += res) {
    const c = stored[i];
    if (c && c.bucket === t) {
      out.push(c);
      last = c.close;
      i++;
    } else if (last !== undefined) {
      out.push({ bucket: t, open: last, high: last, low: last, close: last, closeOrd: 0, volumeEth: 0n, volumeCoin: 0n, buys: 0, sells: 0 });
    }
  }
  return out;
}

export type Summary24h = {
  readonly volumeEth: bigint;
  readonly volumeCoin: bigint;
  readonly buys: number;
  readonly sells: number;
  /** The price in effect 24 h ago (or the first price in the window when the pool is younger), and now. */
  readonly open: number | null;
  readonly close: number | null;
  readonly high: number | null;
  readonly low: number | null;
  /** close / open − 1. */
  readonly change: number | null;
};

/**
 * The trailing 24 h from 1m candles: buckets that start at or after now − 24 h (to the minute). `prevClose` is the
 * close of the last candle before the window, the price in effect when it opened.
 */
export function summarize24h(candles1m: readonly Candle[], now: number, prevClose?: number): Summary24h {
  const since = bucketOf(now - 86_400, 60);
  let volumeEth = 0n;
  let volumeCoin = 0n;
  let buys = 0;
  let sells = 0;
  let high: number | null = prevClose ?? null;
  let low: number | null = prevClose ?? null;
  let open: number | null = prevClose ?? null;
  let close: number | null = prevClose ?? null;
  for (const c of candles1m) {
    if (c.bucket < since || c.bucket > now) continue;
    volumeEth += c.volumeEth;
    volumeCoin += c.volumeCoin;
    buys += c.buys;
    sells += c.sells;
    if (open === null) open = c.open;
    high = high === null ? c.high : Math.max(high, c.high);
    low = low === null ? c.low : Math.min(low, c.low);
    close = c.close;
  }
  return { volumeEth, volumeCoin, buys, sells, open, close, high, low, change: open && close !== null ? close / open - 1 : null };
}
