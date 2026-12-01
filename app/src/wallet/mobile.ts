// Phone browsers can't see wallet apps: nothing injects a provider the way a desktop extension does. With AppKit the
// WalletConnect QR and deep links cover it; without a project ID, the fix is to hand this page to a wallet's in-app
// browser, which does inject. The current URL (with any ?ref= on it) rides along.
export const isMobileBrowser = () => typeof navigator !== "undefined" && /android|iphone|ipad|ipod/i.test(navigator.userAgent);

export function walletBrowserLinks(): { name: string; href: string }[] {
  const here = window.location.href;
  const bare = here.replace(/^https?:\/\//, "");
  return [
    { name: "MetaMask", href: `https://metamask.app.link/dapp/${bare}` },
    { name: "Coinbase Wallet", href: `https://go.cb-w.com/dapp?cb_url=${encodeURIComponent(here)}` },
    // Trust's documented open_url link; coin_id is the SLIP-44 coin type, 60 for Ethereum
    { name: "Trust", href: `https://link.trustwallet.com/open_url?coin_id=60&url=${encodeURIComponent(here)}` },
  ];
}
