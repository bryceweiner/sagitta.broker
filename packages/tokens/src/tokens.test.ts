import { describe, expect, test } from "bun:test";
import { kebab, toCss } from "./css";
import { color, rgba, textUse, tokens, type ColorToken } from "./tokens";

// --- colour maths -------------------------------------------------------------------------

const channels = (hex: string) => [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16) / 255);
const linear = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);

/** WCAG 2.x relative luminance. */
function luminance(hex: string): number {
  const [r, g, b] = channels(hex).map(linear) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG 2.x contrast ratio, 1 to 21. */
function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

/** OKLab (Björn Ottosson), for perceptual distances and hue angles. */
function oklab(hex: string): [number, number, number] {
  const [r, g, b] = channels(hex).map(linear) as [number, number, number];
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}
const distance = (a: string, b: string) => Math.hypot(...oklab(a).map((v, i) => v - oklab(b)[i]!));
const hue = (hex: string) => {
  const [, a, b] = oklab(hex);
  return ((Math.atan2(b, a) * 180) / Math.PI + 360) % 360;
};
const hueGap = (a: string, b: string) => {
  const d = Math.abs(hue(a) - hue(b)) % 360;
  return Math.min(d, 360 - d);
};

test("the colour maths matches known values", () => {
  expect(contrast("#000000", "#ffffff")).toBeCloseTo(21, 5);
  expect(contrast("#777777", "#ffffff")).toBeCloseTo(4.48, 2);
  expect(distance("#ffffff", "#000000")).toBeCloseTo(1, 3);
});

// --- palette ------------------------------------------------------------------------------

test("every colour is a 6-digit hex", () => {
  for (const [name, value] of Object.entries(color)) expect(value, name).toMatch(/^#[0-9a-f]{6}$/);
});

test("translucent colours are the accent and lavender at fixed alphas", () => {
  expect(rgba("#f0915a", 0.3)).toBe("rgba(240, 145, 90, 0.3)");
  expect(tokens.alpha.accentShadow).toBe(rgba(color.accent, 0.3));
  expect(tokens.shadow.hard).toEqual({ x: 6, y: 6, color: rgba(color.accent, 0.3) });
  expect(tokens.shadow.hardSm).toEqual({ x: 3, y: 3, color: rgba(color.accent, 0.3) });
});

test("grounds and rules step up in lightness", () => {
  const ramp: ColorToken[] = ["base", "surface", "elevated", "overlay", "rule", "ruleBright"];
  const l = ramp.map((k) => luminance(color[k]));
  for (let i = 1; i < l.length; i++) expect(l[i]!, ramp[i]).toBeGreaterThan(l[i - 1]!);
});

describe("text contrast (WCAG 2.x)", () => {
  const grounds: ColorToken[] = ["base", "surface"];
  const readable = Object.entries(textUse).filter(([, use]) => use === "text").map(([k]) => k as ColorToken);

  test("primary, secondary and mono are text tiers", () => {
    expect(readable.sort()).toEqual(["textMono", "textPrimary", "textSecondary"]);
  });

  for (const tier of ["textPrimary", "textSecondary", "textMono"] as const) {
    for (const ground of grounds) {
      test(`${tier} on ${ground} >= 4.5`, () => {
        expect(contrast(color[tier], color[ground])).toBeGreaterThanOrEqual(4.5);
      });
    }
  }

  test("secondary stays readable on elevated and overlay, where micro-labels also sit", () => {
    expect(contrast(color.textSecondary, color.elevated)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(color.textSecondary, color.overlay)).toBeGreaterThanOrEqual(4.5);
  });

  test("muted is decorative only, and its contrast says so", () => {
    expect(textUse.textMuted).toBe("decorative");
    // If muted is ever lifted past AA, promote it to a text tier and update the README.
    expect(contrast(color.textMuted, color.base)).toBeLessThan(4.5);
    // Still visible as a rule or watermark.
    expect(contrast(color.textMuted, color.base)).toBeGreaterThan(2);
  });

  test("ink on the accent (primary buttons) >= 4.5", () => {
    expect(contrast(color.onAccent, color.accent)).toBeGreaterThanOrEqual(4.5);
  });

  test("the signal colours read on base and surface >= 4.5", () => {
    for (const c of ["accent", "accent2", "up", "down", "warn"] as const) {
      for (const ground of grounds) expect(contrast(color[c], color[ground]), `${c} on ${ground}`).toBeGreaterThanOrEqual(4.5);
    }
  });
});

describe("UP and DOWN", () => {
  // OKLab distance of 0.1 is about five just-noticeable differences.
  test("are distinct from the copper accent", () => {
    for (const side of ["up", "down"] as const) {
      expect(distance(color[side], color.accent), side).toBeGreaterThan(0.1);
      expect(hueGap(color[side], color.accent), side).toBeGreaterThan(25);
    }
  });

  test("are distinct from each other and from warn", () => {
    expect(distance(color.up, color.down)).toBeGreaterThan(0.3);
    expect(hueGap(color.up, color.down)).toBeGreaterThan(90);
    for (const side of ["up", "down"] as const) expect(distance(color[side], color.warn), side).toBeGreaterThan(0.1);
  });

  test("warn is distinct from the accent", () => {
    expect(distance(color.warn, color.accent)).toBeGreaterThan(0.1);
    expect(hueGap(color.warn, color.accent)).toBeGreaterThan(25);
  });
});

// --- CSS ----------------------------------------------------------------------------------

describe("css", () => {
  const css = toCss();

  test("kebab-cases token names", () => {
    expect(kebab("textPrimary")).toBe("text-primary");
    expect(kebab("accent2")).toBe("accent-2");
    expect(kebab("accent2Shadow")).toBe("accent-2-shadow");
    expect(kebab("hardSm")).toBe("hard-sm");
  });

  test("declares every colour once, with its value", () => {
    for (const [k, v] of Object.entries(color)) {
      const decl = `--color-${kebab(k)}: ${v};`;
      expect(css.split(decl).length - 1, decl).toBe(1);
    }
  });

  test("carries the house values", () => {
    expect(css).toContain("--radius: 0;");
    expect(css).toContain("--rule: 2px;");
    expect(css).toContain("--shadow-hard: 6px 6px 0 0 rgba(240, 145, 90, 0.3);");
    expect(css).toContain("--shadow-hard-sm: 3px 3px 0 0 rgba(240, 145, 90, 0.3);");
    expect(css).toContain("--size-hero: clamp(2rem, calc((100vw - 2rem) / 9.5), 5.5rem);");
    expect(css).toContain("--size-section: clamp(1.75rem, 5vw, 3rem);");
    expect(css).toContain("--size-page: clamp(1.5rem, 6vw, 2.5rem);");
    expect(css).toContain("--size-micro: 0.6875rem;");
    expect(css).toContain("--motion-button: 120ms;");
    expect(css).toContain("--motion-hero: 600ms;");
    expect(css).toContain("--motion-pulse: 2000ms;");
    expect(css).toContain("--ease-out: cubic-bezier(0.22, 1, 0.36, 1);");
    expect(css).toContain('--font-display: "Cinzel", "Trajan Pro", "Times New Roman", serif;');
    expect(css).toContain("--font-display-weight: 700;");
  });

  test("has no empty or undefined values and no duplicate names", () => {
    const decls = css.split("\n").filter((l) => l.trimStart().startsWith("--"));
    const names = decls.map((l) => l.trim().split(":")[0]);
    expect(new Set(names).size).toBe(names.length);
    for (const d of decls) expect(d, d).toMatch(/^ {2}--[a-z0-9-]+: [^;]*\S;$/);
    expect(css).not.toMatch(/undefined|NaN|\[object/);
  });

  test("css/tokens.css equals a fresh build (run `bun run build` in packages/tokens)", async () => {
    const onDisk = await Bun.file(new URL("../css/tokens.css", import.meta.url)).text();
    expect(onDisk).toBe(css);
  });
});
