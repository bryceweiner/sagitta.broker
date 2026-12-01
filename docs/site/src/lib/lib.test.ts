import { describe, expect, test } from "bun:test";
import { buildMode, PRODUCTION_DIR, STAGING_DIR } from "./build-mode";
import { securityTxt } from "./security-txt";
import { SECURITY_EMAIL, SECURITY_TXT_DAYS, SITE_URL } from "./site";

describe("build mode", () => {
  test("only --mode staging selects the staging build", () => {
    expect(buildMode("staging")).toBe("staging");
    for (const mode of [undefined, "", "production", "development", "Staging", "staging "]) {
      expect(buildMode(mode), String(mode)).toBe("production");
    }
  });

  test("the staging build writes somewhere Cloudflare Pages never publishes", () => {
    expect(PRODUCTION_DIR).toBe("dist");
    expect(STAGING_DIR).not.toBe(PRODUCTION_DIR);
  });
});

describe("security.txt", () => {
  const now = new Date("2026-11-04T12:34:56.789Z");
  const text = securityTxt(now);
  const fields = Object.fromEntries(
    text
      .trim()
      .split("\n")
      .map((line) => [line.slice(0, line.indexOf(":")), line.slice(line.indexOf(":") + 2)]),
  );

  test("has the RFC 9116 fields, LF line endings and a final newline", () => {
    expect(Object.keys(fields)).toEqual(["Contact", "Expires", "Preferred-Languages", "Canonical", "Policy"]);
    expect(text.endsWith("\n")).toBe(true);
    expect(text).not.toContain("\r");
  });

  test("points at security@ and the docs site", () => {
    expect(fields.Contact).toBe(`mailto:${SECURITY_EMAIL}`);
    expect(fields.Canonical).toBe(`${SITE_URL}/.well-known/security.txt`);
    expect(fields.Policy).toBe(`${SITE_URL}/security/`);
  });

  test("expires SECURITY_TXT_DAYS after the build, in whole UTC seconds, under a year out", () => {
    expect(fields.Expires).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    const expires = new Date(fields.Expires!);
    expect(expires.getTime()).toBe(Date.parse("2026-11-04T12:34:56Z") + SECURITY_TXT_DAYS * 86_400_000);
    expect(SECURITY_TXT_DAYS).toBeLessThan(365);
  });

  test("refuses lifetimes RFC 9116 does not allow", () => {
    expect(() => securityTxt(now, 0)).toThrow(RangeError);
    expect(() => securityTxt(now, 400)).toThrow(RangeError);
  });
});
