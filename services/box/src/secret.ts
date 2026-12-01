// Secrets: values that must never reach a log line, an error message, a JSON body or an alert.
//
// A Secret prints as "[redacted]" through String(), JSON.stringify() and Bun.inspect()/console.log(). Its value
// is also registered for redaction:
// - redact() removes every registered value from free text. Public feed posts pass through it, so their links stay.
// - scrub() also replaces every URL with "[url]". Every log line and every ops alert passes through it, so a secret
//   inside some library's error message (fetch errors carry the full URL, Telegram's includes the bot token), or a
//   keyed URL nobody registered, is still removed.
// - API keys (sk_sag_…) are removed by their shape instead, so the registry does not grow with every key issued or
//   presented: both keep only the first 8 characters after the prefix, the part ops may search for.

const REDACTED = "[redacted]";
const INSPECT = Symbol.for("nodejs.util.inspect.custom");

/** Values shorter than this are not scrubbed from free text: too many false matches, and too weak to be secrets. */
const MIN_SCRUB_LENGTH = 6;
/** Registered values, longest first, so a keyed URL goes as a whole before the key inside it. */
let registry: string[] = [];

function register(value: string) {
  if (value.length < MIN_SCRUB_LENGTH) return;
  const encoded = encodeURIComponent(value);
  const fresh = [value, encoded].filter((v, i, all) => all.indexOf(v) === i && !registry.includes(v));
  if (fresh.length > 0) registry = [...registry, ...fresh].sort((a, b) => b.length - a.length);
}

export class Secret {
  readonly #value: string;

  /** register: false for a value whose shape the scrub already knows (an API key). */
  constructor(value: string, o: { register?: boolean } = {}) {
    this.#value = value;
    if (o.register ?? true) register(value);
  }

  /** The raw value. Call this only at the point of use (a request header, a URL handed to fetch). */
  reveal(): string {
    return this.#value;
  }

  toString(): string {
    return REDACTED;
  }

  toJSON(): string {
    return REDACTED;
  }

  [INSPECT](): string {
    return `Secret(${REDACTED})`;
  }
}

const URL_PATTERN = /\b(?:https?|wss?):\/\/[^\s"'<>`]+/gi;

/**
 * An API key in free text: sk_sag_, the 8 characters that may be shown, and the rest (any 12 or more), which may not.
 * Whatever comes before it: a word boundary would miss `x_sk_sag_…`, and a lookbehind for a letter or digit would miss
 * `Bearer%20sk_sag_…` (the 0 of %20). Redacting a lookalike costs nothing.
 */
const API_KEY_TEXT = /sk_sag_([A-Za-z0-9_-]{8})[A-Za-z0-9_-]{12,}/g;

/** Removes every registered secret value and every API key from free text, and nothing else: links stay (public feed posts). */
export function redact(text: string): string {
  let out = text;
  for (const value of registry) if (out.includes(value)) out = out.split(value).join(REDACTED);
  return out.includes("sk_sag_") ? out.replace(API_KEY_TEXT, `sk_sag_$1${REDACTED}`) : out;
}

/**
 * redact(), and also every URL (which may carry a key nobody registered): for logs and ops alerts. `keep` spares the URLs
 * it matches whole (the ops alerts' explorer links: a fixed host and a tx, block or address path, nothing else).
 */
export function scrub(text: string, o: { keep?: RegExp } = {}): string {
  const keep = o.keep;
  return redact(text).replace(URL_PATTERN, (url) => (keep?.test(url) ? url : "[url]"));
}

/**
 * A printable, scrubbed description of a thrown value. Never prints the error object itself: Bun's fetch errors
 * carry the request URL in `path`, and other fields may hold request bodies.
 */
export function errorMessage(err: unknown): string {
  if (err instanceof Error) {
    const code = (err as { code?: unknown }).code;
    const suffix = typeof code === "string" && /^[A-Z0-9_]{2,40}$/.test(code) && !err.message.includes(code) ? ` (${code})` : "";
    return scrub(`${err.name}: ${err.message}${suffix}`).slice(0, 500);
  }
  return scrub(String(err)).slice(0, 500);
}

/**
 * A short reason fit for an API response body: viem's shortMessage with its details, else the first line of the
 * message. Never the call data, the request URL or a registered secret, and at most 200 characters.
 */
export function publicError(err: unknown): string {
  let text: string;
  if (err instanceof Error) {
    const { shortMessage, details } = err as { shortMessage?: unknown; details?: unknown };
    const head = typeof shortMessage === "string" && shortMessage ? shortMessage : err.message;
    const tail = typeof details === "string" && details ? details.split("\n")[0]!.trim() : "";
    text = tail && !head.includes(tail) ? `${head.split("\n")[0]!.trim().replace(/\.$/, "")}: ${tail}` : head.split("\n")[0]!.trim();
  } else text = String(err).split("\n")[0]!.trim();
  const out = scrub(text).replace(/0x[0-9a-f]{65,}/gi, "0x…").slice(0, 200).trim();
  return out || "upstream error";
}
