// /.well-known/security.txt (RFC 9116), generated at build time. Expires must stay in the future, so the
// site is rebuilt on a schedule well inside SECURITY_TXT_DAYS (see README.md).
import { SECURITY_EMAIL, SECURITY_TXT_DAYS, SITE_URL } from "./site";

const DAY_MS = 86_400_000;

/** The file's text for a build at `now`. Fields follow RFC 9116 section 2.5; lines end with LF. */
export function securityTxt(now: Date, days: number = SECURITY_TXT_DAYS): string {
  if (!Number.isInteger(days) || days < 1 || days > 365) throw new RangeError(`security.txt lifetime must be 1-365 days, got ${days}`);
  // Whole seconds, in UTC: RFC 9116 takes an RFC 3339 date-time.
  const expires = new Date(Math.floor((now.getTime() + days * DAY_MS) / 1000) * 1000);
  return [
    `Contact: mailto:${SECURITY_EMAIL}`,
    `Expires: ${expires.toISOString().replace(".000Z", "Z")}`,
    `Preferred-Languages: en`,
    `Canonical: ${SITE_URL}/.well-known/security.txt`,
    `Policy: ${SITE_URL}/security/`,
    "",
  ].join("\n");
}
