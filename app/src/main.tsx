// Fonts from @fontsource: Space Grotesk for words and headings and Space Mono for numbers (theme.css, direction C), and
// Cinzel with IBM Plex Mono for the wordmark only. Then the tokens from @sagitta/tokens, the house style, Simple mode
// and the theme on top, then the wallet stack, then the app. Vercel analytics is dropped (Cloudflare Pages, P2.7).
// First of all, z.config({ jitless: true }) (jitless.ts): set before any schema is built, so Zod never probes eval.
import "./jitless";
import "@fontsource/space-grotesk/400.css";
import "@fontsource/space-grotesk/500.css";
import "@fontsource/space-grotesk/600.css";
import "@fontsource/space-grotesk/700.css";
import "@fontsource/space-mono/400.css";
import "@fontsource/space-mono/700.css";
import "@fontsource/cinzel/700.css";
import "@fontsource/ibm-plex-mono/600.css";
import "@sagitta/tokens/tokens.css";
import "./styles.css";
import "./simple.css";
import "./theme.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import App from "./App";
import { ToastProvider } from "./components/Toasts";
import { PriceProvider } from "./hooks/price";
import { WalletProviders } from "./wallet/context";
import { createWalletKit } from "./wallet/kit";
import { MOCK } from "./data";
import { site } from "./session";
import { getMode } from "./lib/mode";

// mark <html> with the view (Simple or Pro) before the first paint, so the shell never flashes the other one
getMode();

// the site token first (Turnstile, then /api/session): the first polls wait for it, briefly. The mock board reads no API.
if (!MOCK) site.start();

const root = createRoot(document.getElementById("root")!);
void createWalletKit().then((kit) =>
  root.render(
    <StrictMode>
      <BrowserRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
        <WalletProviders kit={kit}>
          <ToastProvider>
            <PriceProvider>
              <App />
            </PriceProvider>
          </ToastProvider>
        </WalletProviders>
      </BrowserRouter>
    </StrictMode>,
  ),
);
