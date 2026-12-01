// Two shapes share one stack: transaction narration (pending → ok/err, pip + title + body) and hype (`big`: a display
// headline such as "3.2× on TSLAx" over a mono subline, which the live tape throws at you when someone commits or wins).
import { createContext, useCallback, useContext, useMemo, useRef, useState, type ReactNode } from "react";
import { explorerTx } from "../config";

export type Toast = {
  id: number;
  s: "pending" | "ok" | "err";
  title: string;
  body?: string;
  /** A real transaction hash: links to the explorer. Mock writes carry none. */
  tx?: string;
  big?: string;
  tone?: "up" | "down" | "signal";
  ttl?: number;
};
type Api = {
  push: (t: Omit<Toast, "id">) => number;
  update: (id: number, t: Partial<Omit<Toast, "id">>) => void;
  dismiss: (id: number) => void;
};
const Ctx = createContext<Api | null>(null);

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<Toast[]>([]);
  const next = useRef(1);
  const dismiss = useCallback((id: number) => setItems((xs) => xs.filter((x) => x.id !== id)), []);
  const push = useCallback(
    (t: Omit<Toast, "id">) => {
      const id = next.current++;
      setItems((xs) => [...xs.slice(-3), { ...t, id }]);
      if (t.s === "ok") setTimeout(() => dismiss(id), t.ttl ?? (t.big ? 4200 : 7000));
      return id;
    },
    [dismiss],
  );
  const update = useCallback(
    (id: number, t: Partial<Omit<Toast, "id">>) => {
      setItems((xs) => xs.map((x) => (x.id === id ? { ...x, ...t } : x)));
      if (t.s === "ok" || t.s === "err") setTimeout(() => dismiss(id), t.ttl ?? (t.s === "ok" ? 8000 : 12000));
    },
    [dismiss],
  );
  const api = useMemo(() => ({ push, update, dismiss }), [push, update, dismiss]);
  return (
    <Ctx.Provider value={api}>
      {children}
      <div className="toasts" role="status" aria-live="polite">
        {items.map((t) => (
          <div className={`toast ${t.big ? "hype" : ""} ${t.tone ?? ""}`} data-s={t.s} key={t.id}>
            {!t.big && <span className="pip" aria-hidden />}
            <div className="toast-body">
              {t.big && <div className="big num">{t.big}</div>}
              <b>{t.title}</b>
              {t.body && <span className="muted">{t.body}</span>}
              {t.tx && (
                <a className="addr" href={explorerTx(t.tx)} target="_blank" rel="noreferrer">
                  tx ↗
                </a>
              )}
            </div>
            <button className="x" aria-label="Dismiss" onClick={() => dismiss(t.id)}>
              ×
            </button>
          </div>
        ))}
      </div>
    </Ctx.Provider>
  );
}

export function useToasts() {
  const c = useContext(Ctx);
  if (!c) throw new Error("ToastProvider missing");
  return c;
}
