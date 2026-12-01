// ?ref=<address> → the referrer a commitMint carries. Sticky per browser. On chain the referrer is bound once per
// recipient (the first one sticks, and it never equals the recipient), and it earns 10% of that wallet's mint fees.
// A referrer the SDK's payee guard refuses (the zero address, a core contract, WETH, a market or a
// side token) is never stored, and one already stored is skipped and forgotten, so a shared link can't block mints.
import { payeeGuard, type PayeeGuard } from "@sagitta/sdk";
import { getAddress, isAddress } from "viem";
import { SAGITTA } from "../chain/reads";
import { SITE_URL } from "../config";
import type { Address } from "../data/types";

const KEY = "ref";

let base: PayeeGuard | null | undefined;
/** The offline guard over the deployment (core contracts, WETH, Multicall3); null before the core is on this chain. */
const defaultGuard = (): PayeeGuard | null => (base === undefined ? (base = SAGITTA ? payeeGuard(SAGITTA) : null) : base);

/** Why `a` can never be a referrer, or null when it can. `guard` defaults to the deployment's offline payee guard. */
export function refusedRef(a: Address, guard: PayeeGuard | null = defaultGuard()): string | null {
  if (/^0x0{40}$/i.test(a)) return "the zero address";
  return guard?.why(a) ?? null;
}

/** Stores the ?ref= of `search` unless a referrer is already stored: the first one a browser sees sticks. */
export function captureRef(search: string, guard: PayeeGuard | null = defaultGuard()) {
  const ref = new URLSearchParams(search).get(KEY);
  if (!ref || !isAddress(ref) || refusedRef(getAddress(ref), guard) !== null) return;
  // a stored referrer stays; one the payee guard now refuses is forgotten, so a later link can take its place
  const held = storedRef();
  if (held && refusedRef(held, guard) === null) return;
  try {
    localStorage.setItem(KEY, getAddress(ref));
  } catch {
    /* private mode */
  }
}

export function storedRef(): Address | null {
  try {
    const v = localStorage.getItem(KEY);
    return v && isAddress(v) ? getAddress(v) : null;
  } catch {
    return null;
  }
}

/** Forgets the stored referrer when it is `ref` (one the payee guard refused on chain, so every mint would drop it). */
export function forgetRef(ref: string) {
  try {
    if (localStorage.getItem(KEY)?.toLowerCase() === ref.toLowerCase()) localStorage.removeItem(KEY);
  } catch {
    /* private mode */
  }
}

/** The referrer a mint from `self` would carry: the stored one, never `self`, and never one the payee guard refuses. */
export function referrerFor(self: string | null | undefined, guard: PayeeGuard | null = defaultGuard()): Address | null {
  const r = storedRef();
  if (!r || (self && r.toLowerCase() === self.toLowerCase())) return null;
  if (refusedRef(r, guard) !== null) {
    forgetRef(r);
    return null;
  }
  return r;
}

export function shareUrl(path: string, wallet: string | null | undefined) {
  const u = new URL(path, SITE_URL);
  if (wallet) u.searchParams.set(KEY, wallet);
  else u.searchParams.delete(KEY);
  // X caches a link's card forever; a 5-minute bucket makes each new share a fresh URL for it
  u.searchParams.set("s", String(Math.floor(Date.now() / 300_000)));
  return u.toString();
}

export function tweetUrl(text: string, url: string) {
  return `https://x.com/intent/post?text=${encodeURIComponent(text)}&url=${encodeURIComponent(url)}`;
}
