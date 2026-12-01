// Cloudflare Turnstile in the page (owner, 2026-11-07): its script, the one third-party script the site loads, and one
// invisible widget, run on demand. Each run gives one token, which works once: the session (./site.ts) asks for a new
// run whenever it needs a site token. Browser only; nothing here runs at import.

import { TURNSTILE_LOAD_URL, TURNSTILE_ONLOAD } from "../config";

/** The parts of Turnstile's explicit-rendering API used here. */
interface TurnstileApi {
  render(el: HTMLElement, options: Record<string, unknown>): string | undefined;
  execute(widget: string): void;
  reset(widget: string): void;
}

/** The global the script's onload parameter names. */
const ONLOAD = TURNSTILE_ONLOAD;
/** How long the script may take to load, and a run to finish. */
const LOAD_MS = 10_000;
const RUN_MS = 15_000;

type Win = Window & { turnstile?: TurnstileApi; [ONLOAD]?: () => void };

let loading: Promise<TurnstileApi> | null = null;
let widget: string | null = null;
let container: HTMLElement | null = null;
let pending: { resolve: (token: string) => void; reject: (err: Error) => void } | null = null;

/** Loads Turnstile's script once. A failure (blocked, offline, too slow) forgets the attempt, so a later one tries again. */
function load(): Promise<TurnstileApi> {
  const w = window as Win;
  if (w.turnstile) return Promise.resolve(w.turnstile);
  loading ??= new Promise<TurnstileApi>((resolve, reject) => {
    const script = document.createElement("script");
    const fail = (why: string) => {
      clearTimeout(timer);
      script.remove();
      loading = null;
      reject(new Error(why));
    };
    const timer = setTimeout(() => fail("Turnstile's script did not load in time"), LOAD_MS);
    w[ONLOAD] = () => {
      clearTimeout(timer);
      if (w.turnstile) resolve(w.turnstile);
      else fail("Turnstile's script loaded without its API");
    };
    // the URL index.html preloads, so the script is usually in hand by now
    script.src = TURNSTILE_LOAD_URL;
    script.async = true;
    script.onerror = () => fail("Turnstile's script was blocked or could not load");
    document.head.appendChild(script);
  });
  return loading;
}

/** Starts loading the script now, for a run later (the session's next token); a failure is left for that run. */
export function warmTurnstile(): void {
  void load().catch(() => {});
}

const settle = (outcome: { token: string } | { error: Error }) => {
  const p = pending;
  pending = null;
  if (!p) return;
  if ("token" in outcome) p.resolve(outcome.token);
  else p.reject(outcome.error);
};

/** One run of the invisible widget: a fresh Turnstile token, or a rejection when Turnstile cannot run here. */
export async function turnstileToken(siteKey: string): Promise<string> {
  const api = await load();
  settle({ error: new Error("superseded by a newer run") });
  return new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => settle({ error: new Error("Turnstile did not answer in time") }), RUN_MS);
    pending = {
      resolve: (t) => {
        clearTimeout(timer);
        resolve(t);
      },
      reject: (e) => {
        clearTimeout(timer);
        reject(e);
      },
    };
    try {
      if (widget === null) {
        if (!container) {
          container = document.createElement("div");
          container.id = "sagitta-turnstile";
          document.body.appendChild(container);
        }
        widget =
          api.render(container, {
            sitekey: siteKey,
            // run only when asked, and never on its own: the session decides when it needs a token
            execution: "execute",
            appearance: "interaction-only",
            retry: "never",
            "refresh-expired": "manual",
            callback: (token: string) => settle({ token }),
            "error-callback": (code: string) => {
              settle({ error: new Error(`Turnstile failed (${code})`) });
              return true;
            },
            "timeout-callback": () => settle({ error: new Error("Turnstile timed out") }),
          }) ?? null;
        if (widget === null) throw new Error("Turnstile could not render its widget");
      } else api.reset(widget);
      api.execute(widget);
    } catch (err) {
      settle({ error: err instanceof Error ? err : new Error(String(err)) });
    }
  });
}
