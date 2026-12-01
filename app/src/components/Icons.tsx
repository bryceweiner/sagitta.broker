// Line icons for the side rail: 20px, 1.6 stroke, currentColor, square joins to match the house's radius 0. The footer's
// three social marks (X, Telegram and GitHub) are solid 14px glyphs in currentColor, drawn here rather than loaded from anywhere.
import type { ReactNode } from "react";

const I = ({ children }: { children: ReactNode }) => (
  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="square" strokeLinejoin="miter" aria-hidden>
    {children}
  </svg>
);

/** A solid mark beside a link's text: the text stays the link's name, so the mark is hidden from assistive tech. */
const Mark = ({ children }: { children: ReactNode }) => (
  <svg className="mark" width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden focusable="false">
    {children}
  </svg>
);

export const Icon = {
  markets: () => (
    <I>
      <rect x="3.5" y="3.5" width="7" height="7" />
      <rect x="13.5" y="3.5" width="7" height="7" />
      <rect x="3.5" y="13.5" width="7" height="7" />
      <rect x="13.5" y="13.5" width="7" height="7" />
    </I>
  ),
  trade: () => (
    <I>
      <path d="M3 17l5-5 4 3 8-9" />
      <path d="M15 6h5v5" />
    </I>
  ),
  plus: () => (
    <I>
      <rect x="3.5" y="3.5" width="17" height="17" />
      <path d="M12 8v8M8 12h8" />
    </I>
  ),
  bag: () => (
    <I>
      <path d="M5 8h14l-1 12H6L5 8z" />
      <path d="M9 8V6a3 3 0 0 1 6 0v2" />
    </I>
  ),
  trophy: () => (
    <I>
      <path d="M8 4h8v5a4 4 0 0 1-8 0V4z" />
      <path d="M8 6H5a3 3 0 0 0 3 4M16 6h3a3 3 0 0 1-3 4M12 13v4M8.5 20h7M10 17h4" />
    </I>
  ),
  docs: () => (
    <I>
      <path d="M5 4h10l4 4v12H5z" />
      <path d="M15 4v4h4M8 12h8M8 16h6" />
    </I>
  ),
  /** X's mark: the crossed strokes. */
  x: () => (
    <Mark>
      <path d="M18.9 1.15h3.68l-8.04 9.19L24 22.85h-7.4l-5.8-7.58-6.64 7.58H.47l8.6-9.83L0 1.15h7.6l5.24 6.93 6.06-6.93zm-1.29 19.5h2.04L6.49 3.24H4.3l13.31 17.41z" />
    </Mark>
  ),
  /** Telegram's mark: the paper plane, its fold cut out. */
  telegram: () => (
    <Mark>
      <path d="M22 3.2 1.9 11l6.3 2.3L18.4 6.6 10 14.6v6.2l3.4-3.9 5.1 3.9L22 3.2z" />
    </Mark>
  ),
  /** GitHub's mark: the octocat in its circle. */
  github: () => (
    <Mark>
      <path d="M12 .3a12 12 0 0 0-3.8 23.38c.6.11.82-.26.82-.58v-2.02c-3.34.72-4.04-1.61-4.04-1.61-.55-1.39-1.34-1.76-1.34-1.76-1.09-.74.08-.73.08-.73 1.2.09 1.84 1.24 1.84 1.24 1.07 1.83 2.8 1.3 3.49 1 .11-.78.42-1.31.76-1.61-2.67-.3-5.47-1.33-5.47-5.93 0-1.31.47-2.38 1.24-3.22-.14-.3-.54-1.52.1-3.18 0 0 1-.32 3.3 1.23a11.5 11.5 0 0 1 6 0c2.28-1.55 3.29-1.23 3.29-1.23.64 1.66.24 2.88.12 3.18a4.65 4.65 0 0 1 1.23 3.22c0 4.61-2.8 5.62-5.48 5.92.43.37.81 1.1.81 2.22v3.29c0 .32.22.7.83.58A12 12 0 0 0 12 .3" />
    </Mark>
  ),
};
