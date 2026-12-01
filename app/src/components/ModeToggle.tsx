// The Simple / Pro switch in the masthead. Two buttons, one pressed; the choice is kept in this browser (lib/mode.ts).
import { MODE_LABEL, MODES, setMode, useMode } from "../lib/mode";

const HINT = {
  simple: "The essentials: prices, Up or Down, and cash out",
  pro: "Every number: pots, readings, positions, tickets and upkeep",
} as const;

export function ModeToggle({ className = "" }: { className?: string }) {
  const mode = useMode();
  return (
    <div className={`mode-toggle ${className}`} role="group" aria-label="How much to show">
      {MODES.map((m) => (
        <button key={m} type="button" aria-pressed={mode === m} title={HINT[m]} onClick={() => setMode(m)}>
          {MODE_LABEL[m]}
        </button>
      ))}
    </div>
  );
}
