// Polling and sending. Every poll is clamped to POLL_MIN_MS (4 s) and slows to a quarter while the tab is hidden; there
// are no websockets and no watch* calls. New here: a poll's first load waits for the page's site token (src/session,
// at most 8 s), and when the API answers 429, every poll waits out its Retry-After together and keeps its last value,
// with no error shown (lib/backoff.ts). useSend narrates a write through toasts in @sagitta/copy's words (the port of
// this file's ERRORS, humanError and done copy): live, src/chain/writes.ts builds it with the SDK (a price proof's post
// comes from the API), verifies its payees on chain and simulates it before wagmi sends it; on the mock board it is
// applied to the simulation.
import { useCallback, useEffect, useRef, useState } from "react";
import { useAccount, useConfig } from "wagmi";
import { doneCopy, humanError as copyHumanError, SEND, tooLate } from "@sagitta/copy";
import { errorSelectors } from "@sagitta/sdk";
import { chainReader, SAGITTA } from "./chain/reads";
import { confirm, droppedReferrer, NotBuildable, NotTradable, prepare, sendVerified, simulate } from "./chain/writes";
import { useToasts } from "./components/Toasts";
import { POLL_MIN_MS, POLL_MS } from "./config";
import { live, mock, MOCK_COPY, type Write } from "./data";
import { pollLoop } from "./lib/poll";
import { forgetRef } from "./lib/ref";
import { site } from "./session";
import { PROOF_WINDOW_MIN } from "./lib/v4";

/** 4-byte selector → error name, over every core ABI (the SDK's generated ABIs). */
const SELECTORS = errorSelectors();

/**
 * Polls `load` every `ms` (at least 4 s) while the tab is visible. The first load waits for the page's site token (at
 * most 8 s). Keeps the last good value on errors. While the API has asked for a pause (a 429), it asks nothing and
 * shows no error; it resumes when the pause ends (lib/poll.ts).
 */
export function usePoll<T>(load: () => Promise<T>, deps: unknown[], ms = POLL_MS) {
  const [data, setData] = useState<T | undefined>();
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [tick, setTick] = useState(0);
  const loadRef = useRef(load);
  loadRef.current = load;
  const every = Math.max(POLL_MIN_MS, ms);
  useEffect(() => {
    setLoading(true);
    return pollLoop({
      load: () => loadRef.current(),
      ready: () => site.ready(),
      every: () => (document.hidden ? every * 4 : every),
      onData: (v) => {
        setData(v);
        setError(null);
      },
      onError: (e) => setError(e instanceof Error ? e.message : String(e)),
      onSettled: () => setLoading(false),
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, tick, every]);
  return { data, error, loading, refresh: () => setTick((t) => t + 1) };
}

/** Wallet, RPC, guard and contract errors in plain words: @sagitta/copy's map, keyed by the core ABIs' selectors. */
export function humanError(e: unknown): string {
  if (e instanceof NotTradable || e instanceof NotBuildable) return e.message;
  return copyHumanError(e, { selectors: SELECTORS, errors: { TooLate: tooLate(PROOF_WINDOW_MIN) } });
}

/**
 * Sends each transaction in order (`one` resolves once its transaction is confirmed) and resolves to the last hash. When
 * any of them confirmed, `landed` runs once, whatever happens after: a send whose second transaction fails still moved
 * the chain with its first.
 */
export async function sendInOrder<T>(txs: readonly T[], one: (t: T, i: number) => Promise<string>, landed: () => void): Promise<string | null> {
  let last: string | null = null;
  try {
    for (const [i, t] of txs.entries()) last = await one(t, i);
    return last;
  } finally {
    if (last !== null) landed();
  }
}

/**
 * Build → verify → simulate → wallet sign → send → confirm, narrated through toasts in @sagitta/copy's words. The
 * wallet only ever sees transactions the SDK's payee guard verified (chain/writes.ts). On the mock board the write is
 * applied to the simulation instead. Resolves to the last hash, or null on any failure.
 */
export function useSend() {
  const { address } = useAccount();
  const config = useConfig();
  const toasts = useToasts();
  return useCallback(
    async (label: string, write: Write): Promise<string | null> => {
      if (!address) {
        toasts.push({ s: "err", title: label, body: `${SEND.connect} A burner works too.` });
        return null;
      }
      const id = toasts.push({ s: "pending", title: label, body: SEND.preparing });
      try {
        if (mock) {
          toasts.update(id, { body: MOCK_COPY.sent });
          const r = await mock.submit(write, address);
          toasts.update(id, { s: "ok", body: `${doneCopy(label)} ${r.note}`.trim() });
          return r.hash;
        }
        const reader = chainReader();
        const api = live;
        const txs = await prepare(write, address, SAGITTA, api?.knownViews() ?? [], reader?.client ?? null, api ? { prove: (m, payer, tau) => api.prove(m, payer, tau), seed: (coin) => api.seed(coin) } : {});
        if (write.kind === "commitMint" && write.referrer && droppedReferrer(write, txs)) forgetRef(write.referrer);
        const last = await sendInOrder(
          txs,
          async (t, i) => {
            await simulate(reader!.client, address, t);
            toasts.update(id, { body: `${SEND.wallet}${txs.length > 1 ? ` (${i + 1} of ${txs.length})` : ""}.` });
            const hash = await sendVerified(config, address, t, reader!.client);
            toasts.update(id, { body: SEND.inFlight, tx: hash });
            await confirm(config, hash, t.chainId);
            return hash;
          },
          // the chain moved: the page's next reads (its refresh) go to the chain and the API, not to a read shared before
          // the send. Also when a later transaction of the send fails: the ones before it landed.
          () => {
            reader?.forget();
            live?.forget();
          },
        );
        toasts.update(id, { s: "ok", body: doneCopy(label), ...(last ? { tx: last } : {}) });
        return last;
      } catch (e) {
        toasts.update(id, { s: "err", body: humanError(e) });
        return null;
      }
    },
    [address, config, toasts],
  );
}
