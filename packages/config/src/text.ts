// Text from sources nobody vouches for, made safe for a terminal or an alert. Platform-free and pure.

/**
 * An untrusted text for a terminal or an alert: every character outside printable ASCII (newlines, escapes, bidi
 * controls, anything else) becomes "?", and it is cut to `max` characters.
 */
export function printable(v: unknown, max = 120): string {
  const s = String(v ?? "").replace(/[^\x20-\x7e]/g, "?");
  return s.length > max ? `${s.slice(0, max)}...` : s;
}
