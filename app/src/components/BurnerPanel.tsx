// Sits in the wallet popover while the burner is connected: fund it, watch it, export it, empty it. The burner is a
// real key on Elysium, so its balance and the sweep are always real.
import { useState } from "react";
import { useAccount, useBalance, useConfig } from "wagmi";
import { getPublicClient } from "@wagmi/core";
import { getAddress, isAddress } from "viem";
import { chainReader, SAGITTA } from "../chain/reads";
import { planSweep, sendSweep, sweepRefusal, type Pricer } from "../chain/writes";
import { CHAIN } from "../config";
import { client, live, mock, MOCK_COPY } from "../data";
import { humanError, usePoll } from "../hooks";
import { amount, short } from "../lib/format";
import { burnerState, exportBurnerSecret } from "../wallet/burner";
import { useToasts } from "./Toasts";

export function BurnerPanel({ onDisconnect }: { onDisconnect: () => void }) {
  const { address } = useAccount();
  const config = useConfig();
  const toasts = useToasts();
  const bal = useBalance({ address, query: { refetchInterval: 15_000, enabled: !!address } });
  const book = usePoll(() => (mock && address ? client.book(address) : Promise.resolve(null)), [address], 15_000);
  const [secret, setSecret] = useState<string | null>(null);
  const [dest, setDest] = useState("");
  const [busy, setBusy] = useState(false);
  const destOk = isAddress(dest.trim());
  // the payee guard's offline answer as you type: a market, a side token, WHYPE or a core contract never pays back
  const refused = destOk ? sweepRefusal(getAddress(dest.trim()), SAGITTA, live?.knownViews() ?? []) : null;
  const wei = bal.data?.value ?? 0n;
  const copy = () => {
    if (!address) return;
    void navigator.clipboard?.writeText(address);
    toasts.push({ s: "ok", title: "Address copied", body: "Fund it with HYPE on Elysium, from a wallet or an exchange." });
  };
  const sweep = async () => {
    if (!address || !destOk || wei === 0n) return;
    setBusy(true);
    const id = toasts.push({ s: "pending", title: "Empty the burner", body: "Pricing the gas…" });
    try {
      const to = getAddress(dest.trim());
      const reader = chainReader();
      // the site's read client (the public endpoints) prices it; before the core is on this chain, wagmi's own public client
      const pricer: Pricer | undefined = reader?.client ?? (getPublicClient(config, { chainId: CHAIN.id }) as Pricer | undefined);
      if (!pricer) throw new Error("No RPC to price the sweep. Try again.");
      const plan = await planSweep(address, to, wei, CHAIN.id, pricer, SAGITTA, live?.knownViews() ?? [], reader?.client ?? null);
      const hash = await sendSweep(config, address, plan);
      toasts.update(id, { s: "ok", body: "Burner emptied. Its HYPE is on the way to you.", tx: hash });
      setDest("");
      void bal.refetch();
    } catch (e) {
      toasts.update(id, { s: "err", body: humanError(e) });
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="menu burner" role="dialog" aria-label="Burner wallet">
      <div className="micro">Burner · {burnerState.persisted ? "kept in this browser" : "storage is off here: closing this tab loses it"}</div>
      <div className="who">
        <button type="button" className="addr num" onClick={copy} title="Copy address">
          {address ? short(address) : "…"} ⧉
        </button>
        <span className="micro num" aria-live="polite">
          {bal.data ? `${amount(wei, 18, 5)} HYPE on chain` : bal.isError ? "balance —" : "balance…"}
        </span>
      </div>
      {mock && book.data && <p className="micro num">{MOCK_COPY.burnerBalance(amount(BigInt(book.data.eth), 18, 4))}</p>}
      <p>Fund it with a few dollars of HYPE on Elysium, then trade. No extension, no sign-up.</p>
      <div className="btn-row">
        <button type="button" className="btn small" onClick={copy}>
          Copy address
        </button>
        <button type="button" className="btn small" onClick={() => setSecret((s) => (s ? null : exportBurnerSecret()))}>
          {secret ? "Hide key" : "Export key"}
        </button>
      </div>
      {secret && (
        <>
          <p className="micro warn-ink">Whoever holds this key controls the burner's funds. Keep it for a wallet app's import screen and nowhere else.</p>
          <code className="secret">{secret}</code>
        </>
      )}
      <div className="field">
        <label className="micro" htmlFor="burner-dest">
          Send the whole balance to
        </label>
        <div className="input" data-invalid={(dest.trim() !== "" && !destOk) || refused !== null}>
          <input id="burner-dest" placeholder="0x… a wallet address" value={dest} onChange={(e) => setDest(e.target.value)} spellCheck={false} autoComplete="off" disabled={busy} />
        </div>
        {refused && <p className="micro warn-ink">That's {refused}: HYPE sent there is lost for good. Send to a wallet.</p>}
        <button type="button" className="btn small" disabled={!destOk || refused !== null || wei === 0n || busy} data-loading={busy} onClick={sweep}>
          {wei === 0n ? "Balance is zero" : `Send ${amount(wei, 18, 5)} HYPE`}
        </button>
      </div>
      <p className="micro">This browser's storage holds the only copy of the key, and clearing site data erases it, so export a copy before you keep real money here.</p>
      <button type="button" className="btn small ghost" onClick={onDisconnect}>
        Disconnect
      </button>
    </div>
  );
}
