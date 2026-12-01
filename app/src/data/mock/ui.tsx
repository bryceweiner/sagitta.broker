// The mock board's own UI: its banner and the lines that only make sense on it. Only `--mode mock` bundles this file
// (through ./index.ts); every other build gets ../mock-off.ts's empty stand-ins, so none of these words ships.
import { useSyncExternalStore } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import type { MockClient } from "./index";

const none = () => () => {};

export type MockCopy = {
  readonly sent: string;
  readonly burnerBalance: (amount: string) => string;
  readonly touchAssumes: string;
  readonly noCards: string;
};

/** Words the shared components print only on the mock board. */
export const MOCK_COPY: MockCopy = {
  /** useSend's toast while a write is applied to the simulation. */
  sent: "Mock board: nothing leaves this browser.",
  /** The burner panel's line under its real on-chain balance. */
  burnerBalance: (amount: string) => `mock board balance · ${amount} HYPE`,
  /** The touch chore: the simulation pretends the visitor holds an in-range dust position. */
  touchAssumes: "; this board assumes you hold such a position",
  /** The share sheet: the mock board renders no cards. */
  noCards: "Cards render at /api/og once the API is live. The link works now.",
};

/** The slim strip that says the board is simulated, offers to reset the visitor's moves and links the weekend preview. */
export function MockNotice({ m }: { m: MockClient }) {
  const nav = useNavigate();
  const dropped = useSyncExternalStore(m.subscribe ?? none, () => m.dropped, () => m.dropped);
  const weekend = nextSaturdayNoonEt();
  const here = useLocation().pathname;
  return (
    <aside className="notice" role="note">
      <span className="chip warn">mock data</span>
      <span>
        {m.shifted ? "Clock moved with ?mockAt. " : ""}A simulated board: every price, pot and trader is invented, and nothing you do leaves this browser.
        {dropped > 0 && ` The board re-seeds every hour: ${dropped} of your earlier moves no longer fit it and were dropped.`}
      </span>
      <span className="notice-acts">
        {m.shifted ? (
          <a className="linkish" href={here}>
            back to now
          </a>
        ) : (
          <a className="linkish" href={`${here}?mockAt=${weekend}`}>
            preview a weekend
          </a>
        )}
        <button
          type="button"
          className="linkish"
          onClick={() => {
            m.reset();
            nav(0);
          }}
        >
          reset my moves
        </button>
      </span>
    </aside>
  );
}

/** The coming Saturday, noon in New York (17:00 UTC in winter), as an ISO string. */
function nextSaturdayNoonEt(): string {
  const d = new Date();
  const add = (6 - d.getUTCDay() + 7) % 7 || 7;
  const sat = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + add, 17, 0, 0));
  return sat.toISOString().slice(0, 19) + "Z";
}
