// Test preload: AbortSignal.timeout as the runtime makes it, except that the TimeoutError it aborts with carries the
// stack of the code that asked for the timeout. A runtime timeout's error has an empty stack, so an unhandled one
// ("Unhandled error between tests") otherwise names no source. Semantics are unchanged: the signal aborts after `ms`
// with a DOMException named TimeoutError, and its timer never keeps the process alive.
const made = (AbortSignal as unknown as { timeout(ms: number): AbortSignal }).timeout.bind(AbortSignal);
void made;
(AbortSignal as unknown as { timeout(ms: number): AbortSignal }).timeout = (ms: number): AbortSignal => {
  const origin = new Error("AbortSignal.timeout made here").stack ?? "";
  const ctl = new AbortController();
  const timer = setTimeout(() => {
    const err = new DOMException("The operation timed out.", "TimeoutError");
    Object.defineProperty(err, "stack", { value: `TimeoutError: The operation timed out (after ${ms} ms)\n${origin.split("\n").slice(1).join("\n")}` });
    ctl.abort(err);
  }, ms);
  (timer as unknown as { unref?: () => void }).unref?.();
  return ctl.signal;
};
