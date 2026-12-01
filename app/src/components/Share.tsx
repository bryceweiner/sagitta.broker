// One-tap share for any card: an X intent with the referral baked into the URL, plus the full sheet behind "flex".
import { useState, type MouseEvent } from "react";
import { useAccount } from "wagmi";
import { API_URL } from "../config";
import type { MarketView } from "../data/types";
import { lev } from "../lib/format";
import { shareUrl, tweetUrl } from "../lib/ref";
import { ShareSheet, type ShareTarget } from "./ShareSheet";
import { tickerOf } from "../lib/stocks";

const stop = (e: MouseEvent) => e.stopPropagation();
/** X caches cards by URL; a 5-minute bucket makes a re-share pick up the current numbers. */
export const bust = () => `t=${Math.floor(Date.now() / 300_000)}`;

/** The connected wallet, for the referral param. */
export function useRefWallet(): string | null {
  return useAccount().address ?? null;
}

/** Opens X with `text` and a ref-tagged link to `path`. Lives on a card without stealing its click. */
export function Tweet({ text, path, className = "chip tweet", label = "𝕏" }: { text: string; path: string; className?: string; label?: string }) {
  const wallet = useRefWallet();
  return (
    <a
      className={className}
      href={tweetUrl(text, shareUrl(path, wallet))}
      target="_blank"
      rel="noreferrer noopener"
      onClick={stop}
      onKeyDown={(e) => e.stopPropagation()}
      title="Post it, with your referral link built in."
      aria-label="Share on X"
    >
      {label}
    </a>
  );
}

export function Flex({ target, className = "chip flex-chip", label = "flex" }: { target: ShareTarget; className?: string; label?: string }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        className={className}
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          setOpen(true);
        }}
        onKeyDown={(e) => e.stopPropagation()}
        title="Share it, with your referral link built in."
        aria-haspopup="dialog"
      >
        {label}
      </button>
      {open && <ShareSheet target={target} onClose={() => setOpen(false)} />}
    </>
  );
}

/** The pair every card gets: post + flex (image card, copy link, native share). */
export function CardShare({ text, path, target, className = "card-share" }: { text: string; path: string; target?: ShareTarget; className?: string }) {
  return (
    <span className={className} onClick={stop}>
      <Tweet text={text} path={path} />
      {target && <Flex target={target} label="flex" />}
    </span>
  );
}

/** A market card: the ±100× pitch for one market, with its OG card as the image. */
export function marketShare(v: MarketView, wallet: string | null): ShareTarget {
  return {
    title: `${tickerOf(v)} · UP ${lev(v.side[0].leverage)} · DOWN ${lev(v.side[1].leverage)}`,
    text: `${tickerOf(v)}: UP ${lev(v.side[0].leverage)}, DOWN ${lev(v.side[1].leverage)}. Only one of them gets paid.`,
    url: shareUrl(`/m/${v.key}`, wallet),
    image: `${API_URL}/api/og?m=${v.key}&${bust()}`,
    filename: `${v.ticker}-sagitta.png`,
  };
}

/** The site itself: the referral link proper. */
export function siteShare(wallet: string | null): ShareTarget {
  return {
    title: "Sagitta: call the move",
    text: "±100× on tokenized stocks and crypto. Settled in HYPE, nothing liquidates, and every reading pays whoever called it. Take aim.",
    url: shareUrl("/", wallet),
    image: `${API_URL}/api/og?${bust()}`,
    filename: "sagitta.png",
  };
}
