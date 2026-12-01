// "Hold fire": the first thing a stranger sees instead of a wallet prompt. Two ways in that touch nothing of theirs
// (a burner kept in this browser, or the JSON API for their own code) and a quiet "connect it". With AppKit configured,
// that opens its modal; without, the site lists the injected wallets it found. The words are ours (owner, 2026-11-07).
// In Simple mode (lib/mode.ts) the card never opens by itself, and Connect opens a
// plainer card: your own wallet, or a spare one kept in this browser (no API option). A solo button there (the trade box's)
// hands its click to the masthead's, which outlives it: the trade box swaps Connect for Buy the moment a wallet connects,
// and the card's second step (the spare wallet's address, to fund it) must survive that.
import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { useAccount, useConnect, useDisconnect, type Connector } from "wagmi";
import { API_ENDPOINTS, API_URL } from "../config";
import { humanError } from "../hooks";
import { short } from "../lib/format";
import { useMode } from "../lib/mode";
import { BURNER_ID } from "../wallet/burner";
import { useWalletKit } from "../wallet/context";
import { isMobileBrowser, walletBrowserLinks } from "../wallet/mobile";
import { BurnerPanel } from "./BurnerPanel";
import { useToasts } from "./Toasts";

const OB_KEY = "onboarded";
/** A solo Connect in Simple mode asks the masthead's wallet button to take it from here. */
const CONNECT_EVENT = "sagitta:connect";
export const seenOnboarding = () => {
  try {
    return localStorage.getItem(OB_KEY) === "1";
  } catch {
    return true;
  }
};
const markOnboarded = () => {
  try {
    localStorage.setItem(OB_KEY, "1");
  } catch {
    /* private mode */
  }
};

function Onboard({ step, addr, simple, onBurner, onConnectAnyway, onDone, onClose }: { step: "pick" | "done"; addr: string | null; simple: boolean; onBurner: () => void; onConnectAnyway: () => void; onDone: () => void; onClose: () => void }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    const esc = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    document.addEventListener("keydown", esc);
    return () => document.removeEventListener("keydown", esc);
  }, [onClose]);
  const curl = `curl ${API_URL}/api`;
  const copy = () => {
    void navigator.clipboard?.writeText(curl);
    setCopied(true);
    setTimeout(() => setCopied(false), 1400);
  };
  return (
    <div className="ob-backdrop" onClick={onClose}>
      <div className="ob" role="dialog" aria-modal="true" aria-labelledby="ob-title" onClick={(e) => e.stopPropagation()}>
        <button className="x ob-x" aria-label="Close" onClick={onClose}>
          ×
        </button>
        {step === "pick" && simple ? (
          <>
            <div className="ob-body">
              <h2 id="ob-title" className="display ob-title">
                Get started
              </h2>
              <p>Use the wallet you already have, or try Sagitta with a spare one first.</p>
            </div>
            <div className="ob-opts">
              <button className="ob-opt" onClick={onConnectAnyway}>
                <span className="ob-n num">1</span>
                <span>
                  <b>Use my wallet</b>
                  <span className="sub">Any browser or mobile wallet that works with Elysium.</span>
                </span>
              </button>
              <button className="ob-opt" onClick={onBurner}>
                <span className="ob-n num">2</span>
                <span>
                  <b>Try a spare wallet</b>
                  <span className="sub">A new wallet, made and kept in this browser. Add a few dollars of HYPE, try it out, then send what’s left to your main wallet.</span>
                </span>
                <span className="chip">one tap</span>
              </button>
            </div>
            <div className="ob-foot">
              <span className="micro">nothing liquidates · the most you can lose is what you put in</span>
            </div>
          </>
        ) : step === "pick" ? (
          <>
            <div className="ob-body">
              <div className="micro accent">steady the bow</div>
              <h2 id="ob-title" className="display ob-title">
                Hold fire,
                <br />
                <span className="accent">sagittarius.</span>
              </h2>
              <p>New here, and not keen to connect your main wallet? Fair. Both ways in below leave it untouched:</p>
            </div>
            <div className="ob-opts">
              <button className="ob-opt" onClick={onBurner}>
                <span className="ob-n num">1</span>
                <span>
                  <b>Start with a burner</b>
                  <span className="sub">A spare wallet, created and kept in this browser. Fund it with a few dollars, trade, then send what's left home.</span>
                </span>
                <span className="chip">one tap</span>
              </button>
              <div className="ob-opt">
                <span className="ob-n num">2</span>
                <div>
                  <b>Trade from your own code</b>
                  <span className="sub">Markets, trades and wins, all served as open JSON. Your bot reads them and places its orders on chain.</span>
                  <div className="ob-curl num">
                    <span className="muted">$</span> {curl}
                    <button className={`chip ${copied ? "ok" : ""}`} onClick={copy}>
                      {copied ? "copied" : "copy"}
                    </button>
                  </div>
                  <div className="ob-links num">
                    {API_ENDPOINTS.slice(0, 5).map((e) => (
                      <a key={e} href={`${API_URL}${e}`} target="_blank" rel="noreferrer">
                        {e}
                      </a>
                    ))}
                  </div>
                </div>
              </div>
            </div>
            <div className="ob-foot">
              <span className="micro">nothing liquidates · the most you can lose is your stake</span>
              <button className="linkish" onClick={onConnectAnyway}>
                Prefer your own wallet? Connect it →
              </button>
            </div>
          </>
        ) : (
          <div className="ob-body done">
            <div className="micro up">{simple ? "spare wallet ready · kept in this browser" : "burner ready · kept in this browser"}</div>
            <h2 id="ob-title" className="display ob-title">
              {simple ? "Ready." : "Nocked."}
              <br />
              <span className="accent">{simple ? "Your wallet is set up." : "You're in."}</span>
            </h2>
            <div className="ob-addr num">
              <span>{addr ? short(addr) : "…"}</span>
              <button className="chip" onClick={() => addr && void navigator.clipboard?.writeText(addr)}>
                copy address
              </button>
            </div>
            <ol className="ob-steps">
              <li>
                <b className="num">1</b> Fund it with a few dollars of HYPE on Elysium, an amount you're fine losing.
              </li>
              <li>
                <b className="num">2</b> {simple ? "Pick a market, choose Up or Down, and buy." : "Choose a market, take aim UP or DOWN, commit."}
              </li>
              <li>
                <b className="num">3</b> {simple ? "Send what’s left to your main wallet any time. The key stays in this browser." : "Send the balance home any time. The key stays in this browser."}
              </li>
            </ol>
            <button className="btn primary big" onClick={onDone}>
              Open the markets
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

/** EIP-6963 wallets first; the generic injected connector only when nothing announced itself. */
function pickable(connectors: readonly Connector[]): Connector[] {
  const others = connectors.filter((c) => c.id !== BURNER_ID);
  const announced = others.filter((c) => c.id !== "injected");
  return announced.length ? announced : others;
}

export function WalletButton({ solo = false }: { solo?: boolean }) {
  const { address, connector, status } = useAccount();
  const { connect, connectors, isPending } = useConnect();
  const { disconnect } = useDisconnect();
  const kit = useWalletKit();
  const toasts = useToasts();
  const [open, setOpen] = useState(false);
  const [ob, setOb] = useState<"pick" | "done" | null>(null);
  const [wantBurner, setWantBurner] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const isBurner = connector?.id === BURNER_ID;
  const burner = connectors.find((c) => c.id === BURNER_ID);
  const simple = useMode() === "simple";

  // first visit, no wallet: in Pro the card shows itself once, a beat after the page settles; Simple waits for Connect
  useEffect(() => {
    if (solo || address || seenOnboarding() || simple) return;
    const t = setTimeout(() => setOb((o) => o ?? "pick"), 2500);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    const close = (e: MouseEvent) => ref.current && !ref.current.contains(e.target as Node) && setOpen(false);
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", esc);
    };
  }, []);

  const tryBurner = () => {
    markOnboarded();
    if (!burner) return;
    setWantBurner(true);
    connect(
      { connector: burner },
      {
        onSuccess: () => {
          setWantBurner(false);
          if (ob === "pick") setOb("done");
          else setOpen(true);
        },
        onError: (e) => {
          setWantBurner(false);
          toasts.push({ s: "err", title: "Wallet", body: humanError(e) });
        },
      },
    );
  };
  const connectAnyway = () => {
    if (kit.open) kit.open("Connect");
    else setOpen(true);
  };
  // the masthead's button (the first non-solo one) answers a solo button's Connect in Simple mode
  useEffect(() => {
    if (solo) return;
    const ask = (e: Event) => {
      e.stopImmediatePropagation();
      if (!seenOnboarding()) setOb("pick");
      else connectAnyway();
    };
    window.addEventListener(CONNECT_EVENT, ask);
    return () => window.removeEventListener(CONNECT_EVENT, ask);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [solo, kit.open]);
  const choose = (c: Connector) => {
    setOpen(false);
    connect({ connector: c }, { onError: (e) => toasts.push({ s: "err", title: "Wallet", body: humanError(e) }) });
  };
  const closeOb = () => {
    markOnboarded();
    setOb(null);
  };
  const list = pickable(connectors);
  const handoff = isMobileBrowser() && !kit.open && !list.some((c) => c.id !== "injected");
  return (
    <div className="wallet" ref={ref}>
      {!address && burner && !solo && (
        <button type="button" className="btn small hide-xs" data-loading={isPending && wantBurner} title="A spare wallet kept in this browser." onClick={tryBurner}>
          try a burner
        </button>
      )}
      <button
        className={address ? "btn small wallet-btn" : "btn primary small wallet-btn"}
        data-loading={status === "connecting" || status === "reconnecting" || (isPending && !wantBurner)}
        aria-expanded={open}
        aria-haspopup={isBurner ? "dialog" : "menu"}
        onClick={() => {
          if (address) setOpen((o) => !o);
          else if (solo && simple) window.dispatchEvent(new Event(CONNECT_EVENT));
          else if (!solo && !seenOnboarding()) setOb("pick");
          else if (kit.open) kit.open("Connect");
          else setOpen((o) => !o);
        }}
      >
        {address ? (
          <>
            <span className="num">{short(address)}</span>
            {isBurner && <span className="micro">burner</span>}
          </>
        ) : (
          "Connect"
        )}
      </button>
      {open && address && isBurner ? (
        <BurnerPanel
          onDisconnect={() => {
            disconnect();
            setOpen(false);
          }}
        />
      ) : open ? (
        <div className="menu" role="menu">
          {address ? (
            <>
              <div className="micro">{connector?.name ?? "Wallet"}</div>
              <Link role="menuitem" to="/me" onClick={() => setOpen(false)}>
                Your portfolio
              </Link>
              <button
                role="menuitem"
                onClick={() => {
                  void navigator.clipboard?.writeText(address);
                  setOpen(false);
                }}
              >
                Copy address
              </button>
              {kit.open && (
                <button
                  role="menuitem"
                  onClick={() => {
                    setOpen(false);
                    kit.open?.("Account");
                  }}
                >
                  Wallet settings
                </button>
              )}
              <button
                role="menuitem"
                onClick={() => {
                  disconnect();
                  setOpen(false);
                }}
              >
                Disconnect
              </button>
            </>
          ) : (
            <>
              {list.map((c) => (
                <button role="menuitem" key={c.uid} onClick={() => choose(c)}>
                  {c.icon ? <img src={c.icon} alt="" width={18} height={18} /> : <span className="tokmark pool" style={{ width: 18, height: 18, fontSize: 9 }} aria-hidden>W</span>}
                  {c.id === "injected" ? "Browser wallet" : c.name}
                </button>
              ))}
              {burner && (
                <button role="menuitem" onClick={tryBurner}>
                  <img src={burner.icon} alt="" width={18} height={18} />
                  Burner (kept in this browser)
                </button>
              )}
              {handoff && (
                <>
                  <div className="micro">On a phone, open this page in your wallet app's browser:</div>
                  {walletBrowserLinks().map((l) => (
                    <a role="menuitem" key={l.name} href={l.href} rel="noopener" onClick={() => setOpen(false)}>
                      Open in {l.name}
                    </a>
                  ))}
                </>
              )}
            </>
          )}
        </div>
      ) : null}
      {ob && (
        <Onboard
          step={ob}
          addr={address ?? null}
          simple={simple}
          onBurner={tryBurner}
          onConnectAnyway={() => {
            closeOb();
            connectAnyway();
          }}
          onDone={() => {
            closeOb();
            setOpen(true);
          }}
          onClose={closeOb}
        />
      )}
    </div>
  );
}
