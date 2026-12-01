// Sagitta design tokens: copper on deep indigo, dark only.
//
// Plain data with no DOM, Node or Bun APIs (tsconfig.json enforces this), so the web app reads
// them as CSS custom properties (css.ts -> css/tokens.css) and a later Expo app reads this
// object directly. The house devices come from fly-trader (web/src/styles.css): square corners,
// 2px rules shared between panels, hard offset shadows, wide-tracked mono micro-labels.

/** Palette. Every value is a 6-digit hex; translucent variants are in `alpha`. */
export const color = {
  // Grounds, darkest first.
  base: "#0b0a1f",
  surface: "#131233",
  elevated: "#1b1945",
  /** Hover and pressed grounds, one OKLCH step above elevated. */
  overlay: "#232058",

  // Rules: the 2px borders shared between panels.
  rule: "#2d2a63",
  ruleBright: "#4a4396",

  // Accents. The mark's copper gradient runs accentHi -> accent -> accentShade.
  accent: "#f0915a",
  accentHi: "#ffc8a2",
  accentShade: "#c8643a",
  /** Text and icons set on the copper accent (primary buttons). */
  onAccent: "#0b0a1f",
  accent2: "#b7b2ff",

  // Signals. UP and DOWN always travel with a word or ▲/▼, never colour alone.
  up: "#3ddc84",
  down: "#ff5a6a",
  /** Amber-gold, kept well clear of the copper accent. */
  warn: "#ffd166",

  // Text tiers: fly-trader's four (styles.css L24-27) at the same OKLCH lightness and chroma,
  // turned to the base's indigo hue (282.5°).
  textPrimary: "#eef0fe",
  /** Secondary copy and the mono micro-labels: 7.7:1 on base, so labels stay readable. */
  textSecondary: "#9ea0cb",
  /** Decorative only: 2.8:1 on base, below WCAG AA. Never for words a reader needs. */
  textMuted: "#56577b",
  textMono: "#cacdfb",
} as const;

export type ColorToken = keyof typeof color;

/** What each text tier may carry. The tests hold every "text" tier to WCAG AA on base and surface. */
export const textUse = {
  textPrimary: "text",
  textSecondary: "text",
  textMono: "text",
  textMuted: "decorative",
} as const satisfies Partial<Record<ColorToken, "text" | "decorative">>;

/** `rgba()` of a 6-digit hex. */
export function rgba(hex: string, a: number): string {
  const n = Number.parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${a})`;
}

/** Translucent colours, for glows and hard shadows. */
export const alpha = {
  accentGlow: rgba(color.accent, 0.12),
  accentShadow: rgba(color.accent, 0.3),
  accent2Shadow: rgba(color.accent2, 0.3),
} as const;

/** Families. `stack` is the CSS font-family; `native` names the @expo-google-fonts export. */
export const font = {
  /** Roman capitals for headings and the wordmark, at 28px and up; set smaller headings in mono bold. */
  display: {
    family: "Cinzel",
    weight: 700,
    stack: '"Cinzel", "Trajan Pro", "Times New Roman", serif',
    native: "Cinzel_700Bold",
    minPx: 28,
  },
  body: {
    family: "Inter",
    weight: 400,
    stack: '"Inter", system-ui, -apple-system, "Segoe UI", Roboto, sans-serif',
    native: "Inter_400Regular",
  },
  /** Numbers, addresses, micro-labels. Always with tabular figures. */
  mono: {
    family: "IBM Plex Mono",
    weight: 400,
    stack: '"IBM Plex Mono", "SFMono-Regular", Menlo, Consolas, monospace',
    native: "IBMPlexMono_400Regular",
  },
} as const;

/** A size that scales with the viewport between two bounds (px), as fly-trader's clamp()s. */
export interface FluidSize {
  min: number;
  /** The CSS preferred value inside clamp(). Native clients pick a size between min and max. */
  fluid: string;
  max: number;
}

/** Type scale in px, following fly-trader's styles.css L109-147. */
export const size = {
  /** `.hero-title`: clamp(2rem, calc((100vw - 2rem) / 9.5), 5.5rem). */
  hero: { min: 32, fluid: "calc((100vw - 2rem) / 9.5)", max: 88 },
  /** `.section-title`: clamp(1.75rem, 5vw, 3rem). */
  section: { min: 28, fluid: "5vw", max: 48 },
  /** `.page-title`: clamp(1.5rem, 6vw, 2.5rem). */
  page: { min: 24, fluid: "6vw", max: 40 },
  lede: 18,
  body: 16,
  button: 13,
  /** `.micro`: mono, uppercase, tracked 0.18em, in textSecondary. */
  micro: 11,
} as const satisfies Record<string, number | FluidSize>;

/** Letter spacing in em. Native clients multiply by the font size. */
export const tracking = {
  display: 0.02,
  button: 0.1,
  micro: 0.18,
} as const;

/** Line heights, unitless. */
export const leading = {
  display: 0.9,
  title: 1,
  body: 1.6,
} as const;

/** Square corners everywhere. */
export const radius = 0;

/** Width of the shared panel rules, px. */
export const rule = 2;

/** A hard offset shadow: no blur, no spread. */
export interface HardShadow {
  x: number;
  y: number;
  color: string;
}

export const shadow = {
  hard: { x: 6, y: 6, color: alpha.accentShadow },
  hardSm: { x: 3, y: 3, color: alpha.accentShadow },
} as const satisfies Record<string, HardShadow>;

/** Durations in ms, and the one easing curve. */
export const motion = {
  /** Button background and colour transitions. */
  button: 120,
  /** A rotating hero passage sliding in or out. */
  hero: 600,
  /** Time each hero passage stays up (fly-trader site.ts). */
  heroPeriod: 4000,
  /** The live dot's pulse. */
  pulse: 2000,
  /** cubic-bezier control points for hero passages. */
  ease: [0.22, 1, 0.36, 1],
} as const;

/** Min-width breakpoints, px. */
export const breakpoint = {
  xs: 560,
  sm: 640,
  md: 768,
  lg: 900,
  xl: 1100,
} as const;

/** Stacking order. */
export const z = {
  below: -1,
  base: 0,
  raised: 1,
  nav: 50,
  popover: 60,
  modal: 80,
  toast: 90,
  skip: 100,
} as const;

/** Spacing scale, px. */
export const space = {
  1: 4,
  2: 8,
  3: 12,
  4: 16,
  6: 24,
  8: 32,
  12: 48,
  16: 64,
  20: 80,
} as const;

/** Page frame, px. */
export const layout = {
  shell: 1400,
  navHeight: 64,
  gutter: 16,
  gutterWide: 24,
} as const;

export const tokens = {
  color,
  alpha,
  font,
  size,
  tracking,
  leading,
  radius,
  rule,
  shadow,
  motion,
  breakpoint,
  z,
  space,
  layout,
} as const;

export type Tokens = typeof tokens;
