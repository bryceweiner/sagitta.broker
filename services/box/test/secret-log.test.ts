import { describe, expect, test } from "bun:test";
import { createLogger } from "../src/log";
import { errorMessage, publicError, redact, scrub, Secret } from "../src/secret";
import { captureLog } from "./fakes";

describe("Secret", () => {
  test("prints as [redacted] everywhere and reveals only on request", () => {
    const s = new Secret("very-secret-value-1");
    expect(String(s)).toBe("[redacted]");
    expect(`${s}`).toBe("[redacted]");
    expect(JSON.stringify({ s })).toBe('{"s":"[redacted]"}');
    expect(Bun.inspect({ s })).not.toContain("very-secret-value-1");
    expect(s.reveal()).toBe("very-secret-value-1");
  });

  test("scrub removes registered values (and their URL-encoded form) and every URL", () => {
    new Secret("tok:en/with+chars");
    expect(scrub("a tok:en/with+chars b")).toBe("a [redacted] b");
    expect(scrub(`a ${encodeURIComponent("tok:en/with+chars")} b`)).toBe("a [redacted] b");
    expect(scrub("see https://api.telegram.org/bot123/sendMessage now")).toBe("see [url] now");
  });

  test("redact removes registered values but keeps links; a keyed URL goes as a whole", () => {
    const key = new Secret("redact-test-key-0123456789");
    const keyed = new Secret(`https://rpc.example/?api_key=${key.reveal()}`);
    expect(redact(`PONS UP +12% https://sagitta.broker/m/pons ${key.reveal()}`)).toBe("PONS UP +12% https://sagitta.broker/m/pons [redacted]");
    expect(redact(`via ${keyed.reveal()} now`)).toBe("via [redacted] now");
    expect(scrub("PONS UP +12% https://sagitta.broker/m/pons")).toBe("PONS UP +12% [url]");
  });

  test("errorMessage never shows the URL a fetch error carries", async () => {
    let caught: unknown;
    try {
      await fetch("http://127.0.0.1:1/botSECRET-in-path/sendMessage", { signal: AbortSignal.timeout(1_000) });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeDefined();
    const msg = errorMessage(caught);
    expect(msg).not.toContain("SECRET-in-path");
    expect(msg).not.toContain("127.0.0.1:1");
  });
});

describe("logger", () => {
  test("scrubs secrets and URLs from messages and fields", () => {
    const cap = captureLog();
    const log = createLogger({ sink: cap.sink, journald: false });
    const s = new Secret("log-secret-abcdef");
    log.info(`calling https://host.example/?api_key=${s.reveal()}`, { key: s.reveal(), n: 1 });
    expect(cap.lines).toHaveLength(1);
    expect(cap.lines[0]).not.toContain("log-secret-abcdef");
    expect(cap.lines[0]).not.toContain("host.example");
    expect(cap.lines[0]).toContain("n=1");
  });

  test("journald lines carry a syslog priority and no timestamp; levels filter", () => {
    const cap = captureLog();
    const log = createLogger({ sink: cap.sink, journald: true, level: "info" }).child("keeper");
    log.debug("hidden");
    log.warn("careful", { chore: "chain-head" });
    expect(cap.lines).toEqual(["<4>warn keeper: careful chore=chain-head"]);
  });
});

describe("publicError: what an API response may say about a failure", () => {
  test("a viem error keeps its short message and details, never its call data or the request URL", () => {
    const err = Object.assign(
      new Error(
        "An unknown RPC error occurred.\n\nRaw Call Arguments:\n  to: 0xcA11bde05977b3631167028862bE2a173976CA11\n  data: 0x82ad56cb" +
          "0".repeat(400) +
          "\n\nURL: https://rpc.example/?api_key=abc123\nDetails: eth_call: every upstream failed\nVersion: viem@2.57.7",
      ),
      { shortMessage: "An unknown RPC error occurred.", details: "eth_call: every upstream failed (testnet busy)" },
    );
    const out = publicError(err);
    expect(out).toBe("An unknown RPC error occurred: eth_call: every upstream failed (testnet busy)");
    expect(out).not.toContain("0x82ad56cb");
    expect(out).not.toContain("api_key");
  });

  test("a plain error gives its first line, scrubbed of URLs and secrets, with long hex cut and at most 200 characters", () => {
    new Secret("p-err-secret-9");
    const out = publicError(new Error(`failed at https://u.example/?k=1 with p-err-secret-9 0x${"ab".repeat(80)}\nsecond line`));
    expect(out).toBe("failed at [url] with [redacted] 0x…");
    expect(publicError(new Error("x".repeat(500))).length).toBe(200);
    expect(publicError("")).toBe("upstream error");
  });
});
