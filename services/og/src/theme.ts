// Card geometry and the brand palette. Colours come from @sagitta/tokens; nothing here invents a hex.
import { color, font, rgba, shadow, tracking } from "@sagitta/tokens";

/** Open Graph size: what X, Telegram, Discord and Slack all crop to. */
export const W = 1200;
export const H = 630;

/** The background's 2px rule frame is inset 24 px; content sits 38 px inside it. */
export const PAD = { x: 64, top: 52, bottom: 46 } as const;

/** Left and right columns of the two-column cards. The left 60 % is where docs/brand keeps the sky calm. */
export const COL = { left: 610, gap: 40, right: W - PAD.x * 2 - 610 - 40 } as const;

export const C = {
  ...color,
  /** Panels sit over the star field: the surface, slightly see-through, so the ring shows faintly behind. */
  panel: rgba(color.surface, 0.9),
  panelHi: rgba(color.elevated, 0.92),
} as const;

/** Families as satori knows them: the names the fonts are registered under in fonts.ts. */
export const F = {
  display: font.display.family,
  body: font.body.family,
  mono: font.mono.family,
} as const;

/** The house hard shadow: copper at 30 %, offset, no blur. */
export const HARD_SHADOW = `${shadow.hard.x}px ${shadow.hard.y}px 0 0 ${shadow.hard.color}`;

/** Tracking in em, from the tokens. */
export const TRACK = tracking;
