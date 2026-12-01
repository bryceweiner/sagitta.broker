import { describe, expect, test } from "bun:test";
import { HttpError } from "../src/api/http";
import { sharedProof } from "../src/sagitta/prove";

const oracle = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as `0x${string}`;
type Proof = Awaited<ReturnType<typeof sharedProof>>;

/** A fetch that waits until released (or aborted), and records its signal. */
function gated() {
  let release!: () => void;
  const signals: AbortSignal[] = [];
  const fetch = (signal: AbortSignal) => {
    signals.push(signal);
    return new Promise<Proof>((resolve, reject) => {
      release = () => resolve({ tau: 1 } as unknown as Proof);
      signal.addEventListener("abort", () => reject(new Error("stopped")));
    });
  };
  return { fetch, signals, release: () => release() };
}

const status = async (p: Promise<unknown>) => {
  try {
    await p;
    return 200;
  } catch (err) {
    return err instanceof HttpError ? err.status : 500;
  }
};

describe("proof fetch slots", () => {
  test("one fetch at a time per caller; a request for a proof already being fetched shares it", async () => {
    const g = gated();
    const first = sharedProof(oracle(1), 100, g.fetch, { who: "203.0.113.1" });
    // the same caller asking for another second waits its turn
    expect(await status(sharedProof(oracle(1), 101, g.fetch, { who: "203.0.113.1" }))).toBe(429);
    // anyone may share the running one
    const shared = sharedProof(oracle(1), 100, g.fetch, { who: "203.0.113.1" });
    g.release();
    expect(await status(first)).toBe(200);
    expect(await status(shared)).toBe(200);
    expect(g.signals).toHaveLength(1);
  });

  test("a fetch nobody waits on any more is stopped, and its slot comes free", async () => {
    const g = gated();
    const a = new AbortController();
    const b = new AbortController();
    const p1 = sharedProof(oracle(2), 200, g.fetch, { who: "198.51.100.1", signal: a.signal });
    const p2 = sharedProof(oracle(2), 200, g.fetch, { who: "198.51.100.2", signal: b.signal });
    a.abort();
    expect(await status(p1)).toBe(400);
    expect(g.signals[0]!.aborted).toBe(false); // another request still waits
    b.abort();
    expect(await status(p2)).toBe(400);
    expect(g.signals[0]!.aborted).toBe(true);
    await Bun.sleep(1);
    // the caller's slot is free again
    const h = gated();
    const p3 = sharedProof(oracle(2), 201, h.fetch, { who: "198.51.100.1" });
    h.release();
    expect(await status(p3)).toBe(200);
  });
});
