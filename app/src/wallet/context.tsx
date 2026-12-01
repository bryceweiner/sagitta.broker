import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createContext, useContext, useState, type ReactNode } from "react";
import { WagmiProvider } from "wagmi";
import type { WalletKit } from "./kit";

const Ctx = createContext<WalletKit | null>(null);

/** wagmi + react-query + the kit (AppKit's open(), when there is one). */
export function WalletProviders({ kit, children }: { kit: WalletKit; children: ReactNode }) {
  // wagmi's own queries refetch no faster than the site's polling floor
  const [qc] = useState(() => new QueryClient({ defaultOptions: { queries: { staleTime: 4_000, refetchOnWindowFocus: false, retry: 1 } } }));
  return (
    <WagmiProvider config={kit.config} reconnectOnMount>
      <QueryClientProvider client={qc}>
        <Ctx.Provider value={kit}>{children}</Ctx.Provider>
      </QueryClientProvider>
    </WagmiProvider>
  );
}

export function useWalletKit(): WalletKit {
  const k = useContext(Ctx);
  if (!k) throw new Error("WalletProviders missing");
  return k;
}
