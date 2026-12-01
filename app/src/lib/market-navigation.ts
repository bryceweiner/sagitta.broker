// "Trade" in the nav reopens the last market that loaded. The remembered market belongs to one factory version, so a new
// version never reopens a retired market just because this browser visited it. The versions
// list (VersionNotice) takes over once a second factory version exists.
const LAST_MARKET = "lastMarket:v1";
const CHANGED = "sagitta:market-navigation";

export function lastMarket(): string | null {
  try {
    const v = localStorage.getItem(LAST_MARKET);
    return v && /^0x[0-9a-fA-F]{40}$/.test(v) ? v : null;
  } catch {
    return null;
  }
}

export function rememberMarket(market: string): void {
  try {
    localStorage.setItem(LAST_MARKET, market);
    window.dispatchEvent(new Event(CHANGED));
  } catch {
    /* storage can be unavailable in private browsing */
  }
}

export function subscribeMarket(listener: () => void): () => void {
  const storage = (e: StorageEvent) => {
    if (e.key === LAST_MARKET || e.key === null) listener();
  };
  window.addEventListener(CHANGED, listener);
  window.addEventListener("storage", storage);
  return () => {
    window.removeEventListener(CHANGED, listener);
    window.removeEventListener("storage", storage);
  };
}
