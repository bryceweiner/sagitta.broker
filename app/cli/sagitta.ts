// sagitta.mjs: trade sagitta.broker from a terminal, on viem and in HYPE: wallet,
// markets, balance, buy, sell, board, work, poke, claim, plus execute (new: a ticket fills when someone executes it).
// Changes: the transactions are built here with the SDK's builders (bundled in) and checked on chain by the payee
// guard, never by the API; a buy or sell is a ticket that fills at the first reading after its commit, so
// the CLI waits for it (and executes it itself once due) and then prints one JSON line. Progress goes to stderr, so
// stdout holds that line alone. Dropped: settle (no curves), the Park commands (the vaults are cut, owner 2026-11-09),
// and pools, create-pool, seed-pool and create-market (the listing flow, see the port map). New here: `key`, a free API key for the wallet's
// address (the API answers 2 calls a minute without one), kept in ~/.sagitta/api-key and never printed. On a v4 market
// a commit sends the market's proof fee (on top of a buy, as a sell's whole value), `balance` shows what each waiting v4
// ticket would forfeit, a refund prints its forfeit, and `prove` posts a market's waiting price proof: the API supplies
// the proof, the CLI rebuilds the post with the SDK and the payee guard checks it goes to the market's own oracle. No v4
// market lists on Elysium, so these paths are dormant: the usage text leaves them out, as the public guide does.

import { existsSync, readFileSync, rmSync } from "node:fs";
import { commitValue, MarketStatus, PROOF_WINDOW, proofFeeOf, quoteMint, quoteRedeem, readAccount, readOwed, redeemValue, tx, V4_KIND, v4PoolOracleAbi, type PostProof } from "@sagitta/sdk";
import { decodeFunctionData, getAddress, parseEther, type Hex } from "viem";
import {
  api,
  apiKeySource,
  checkChallenge,
  KEY_CALLS_PER_MIN,
  networkOf,
  saveApiKey,
  committedId,
  connect,
  ctxOf,
  die,
  emit,
  envOf,
  ethOf,
  fmt,
  guarded,
  hypeUsd,
  keySource,
  kindWord,
  loadKey,
  makeKey,
  marketUrl,
  num,
  ordered,
  parseArgs,
  pollMs,
  resolve,
  say,
  send,
  sideOf,
  SIDES,
  usdNote,
  viewOf,
  views,
  waitFill,
} from "./lib";

export const USAGE = `sagitta.mjs: Sagitta from the command line.

Signing never leaves this machine. Each transaction is assembled with the Sagitta SDK, then checked on
Elysium through an RPC of its own (not the API): the market must be one the Sagitta Registry
knows, no payee may be a market, a side token or one of Sagitta's own contracts (its price feeds
included), and the fees must stay under their caps. Only then is it signed with your key and sent to
that same RPC. The API supplies the market list and the views.

Usage: node sagitta.mjs <command> [arguments] [options]

Getting started
  wallet                           create a key on first run, then print its address and HYPE balance
  key                              a free API key for this wallet's address: ${KEY_CALLS_PER_MIN} API calls a minute instead of 2.
                                   Kept in ~/.sagitta/api-key; running it again replaces it
  key revoke                       stop this address's API key working

Reading
  markets                          every board: per-share value, payout multiple and pot size, UP and DOWN
  balance [address]                a wallet's HYPE, holdings, open tickets, unclaimed HYPE and total value

Trading
  buy  <market> <UP|DOWN> <hype>   commit HYPE to a side, priced by the first reading after it (buy TSLAx UP 0.1)
  sell <market> <UP|DOWN> [pct]    cash out part or all of a holding; 100 when omitted  (sell TSLAx UP 50)
  claim                            collect the HYPE markets hold for you: keeper bounties, referral fees

Upkeep: open to anyone, on any market
  work                             markets with tickets due or a reading to apply
  execute <market> [max]           fill tickets whose reading has arrived; the bounty is paid to you
  poke <market>                    apply the latest reading, so the losing pot pays the winning one

Options for buy and sell
  --no-wait                        return as soon as the commit is mined
  --wait <secs>                    how long to wait for the fill (900)
  --no-execute                     leave the execute to someone else
  --to <address>                   deliver the shares, or the HYPE, to another wallet
  --ref <address>                  credit a referrer (counts on a wallet's first buy)

Settings
  SAGITTA_KEY                      key file (~/.sagitta/key.json), or the key itself as 64 hex digits
  SAGITTA_API                      API base, for lists and views (https://api.sagitta.broker)
  SAGITTA_API_KEY                  an API key (sk_sag_…) or a file holding one (~/.sagitta/api-key); never printed
  SAGITTA_RPC                      the RPC every read and send uses (Elysium's public RPC)
  SAGITTA_MAX_GWEI                 the highest base fee accepted, in gwei (5)
  SAGITTA_REGISTRY                 the Registry to trust; on chain 99901 it must match the build's pin
  SAGITTA_CHAIN                    another chain id; needs SAGITTA_RPC and SAGITTA_REGISTRY too

Output: progress on stderr, then a single JSON object on stdout: "ok": false (with "error") on failure, "ok": true otherwise.`;

const BOOL = ["no-wait", "no-execute"];

export async function run(argv: readonly string[], env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const [cmd = "help", ...rest] = argv;
  const a = parseArgs(rest, BOOL);
  if (cmd === "help" || cmd === "--help" || cmd === "-h") {
    say(USAGE);
    emit({ ok: true, help: true });
    return;
  }
  const e = envOf(env, { apiKey: cmd !== "key" });
  const me = () => loadKey(keySource(env));

  switch (cmd) {
    case "key": {
      // two API calls, the free limit: the challenge, then the signed answer
      const sub = a.pos[0] ?? "new";
      if (sub !== "new" && sub !== "revoke") die("usage: key | key revoke");
      const purpose = sub === "revoke" ? "revoke" : "issue";
      const account = me();
      const c = await api.challenge(e, account.address, purpose);
      checkChallenge(e, c, account.address, networkOf(env).chainId, purpose);
      const signed = { address: account.address, message: c.message, signature: await account.signMessage({ message: c.message }) };
      const k = apiKeySource(env);
      const where = k.kind === "file" ? k.label : k.path;
      if (purpose === "issue") {
        const r = await api.issueKey(e, signed);
        if (!/^sk_sag_[A-Za-z0-9_-]{43}$/.test(String(r.key))) die("the API's answer holds no key");
        saveApiKey(k, r.key);
        say(`✓ a free API key for ${account.address}, ${r.prefix}…: ${r.limit} calls per ${r.window_s} s. Kept in ${where}, readable by you alone${r.rotated ? "; the previous key stopped working" : ""}`);
        if (k.kind === "inline") say("⚠ SAGITTA_API_KEY still holds the earlier key, which no longer works: unset it, and the CLIs read the file");
        emit({ ok: true, address: account.address, prefix: r.prefix, file: where, limit: r.limit, window_s: r.window_s, rotated: r.rotated });
        return;
      }
      const r = await api.revokeKey(e, signed);
      // our copy goes too, when it is the key just revoked
      if (r.prefix && existsSync(k.path) && readFileSync(k.path, "utf8").trim().startsWith(r.prefix)) rmSync(k.path);
      say(`✓ ${r.prefix ?? "the key"}… no longer works`);
      emit({ ok: true, address: account.address, revoked: true, prefix: r.prefix });
      return;
    }

    case "wallet": {
      const k = keySource(env);
      const { account, created } = makeKey(k);
      if (created) say(`created a key at ${k.label}. Back it up: there is no other copy.`);
      const c = await connect(e, env);
      // the balance from the chain; its USD value at /api/price's HYPE/USD, when the API serves a fresh one
      const [wei, rate] = await Promise.all([c.client.getBalance({ address: account.address }), hypeUsd(e)]);
      const bal = ethOf(wei);
      say(`address  ${account.address}\nbalance  ${fmt(bal)} HYPE${usdNote(bal, rate)} (chain ${c.chainId})`);
      if (bal < 0.05) say("fund this address with some HYPE (0.2 covers a first trade), then run: node sagitta.mjs markets");
      emit({ ok: true, address: account.address, hype: bal, hype_usd: rate, chain_id: c.chainId, key: k.kind === "inline" ? "SAGITTA_KEY (inline)" : k.fromEnv ? "SAGITTA_KEY (file)" : k.path });
      return;
    }

    case "markets": {
      const markets = ordered(await api.list(e));
      say("symbol     kind      market                                       UP value  UP lev   DOWN value DOWN lev  pots (HYPE)");
      for (const m of markets) {
        const lev = (x: number | null) => (x === null ? "—" : x >= 1e8 ? "∞" : `${x.toFixed(0)}×`);
        const closed = m.mint_open ? "" : `  (no new buys: ${m.mint_closed ?? m.status})`;
        say(
          [
            m.symbol.padEnd(10),
            kindWord(m).padEnd(9),
            m.market.padEnd(44),
            fmt(m.up.nav_hype, 4).padStart(9),
            lev(m.up.leverage).padStart(7),
            fmt(m.down.nav_hype, 4).padStart(11),
            lev(m.down.leverage).padStart(8),
            `  ${fmt(m.up.pot_hype, 4)} / ${fmt(m.down.pot_hype, 4)}`,
            closed,
          ].join(" "),
        );
      }
      emit({ ok: true, markets });
      return;
    }

    case "balance": {
      const who = a.pos[0] ? getAddress(a.pos[0]) : me().address;
      const [b, rate] = await Promise.all([api.book(e, who), hypeUsd(e)]);
      say(`${who}\n  HYPE ${fmt(b.hype)} · holdings ≈${fmt(b.positions_hype)} · in tickets ≈${fmt(b.pending_hype)} · unclaimed ${fmt(b.owed_hype)} · total ≈${fmt(b.equity_hype)} HYPE${usdNote(b.equity_hype, rate)}`);
      for (const p of b.positions) say(`  ${p.ticker} ${p.side}  ${fmt(p.units, 4)} ${p.symbol}  ≈ ${fmt(p.worth_hype)} HYPE at today's value`);
      for (const t of b.pending)
        say(
          `  ticket #${t.id} ${t.kind} ${t.ticker} ${t.side} ${t.hype !== null ? `${fmt(t.hype)} HYPE` : `${fmt(t.shares)} shares`}  ${t.matured ? "reading in: fills on the next execute" : "waiting for its reading"}${t.forfeit_hype_if_lost !== null && !t.matured ? `; if its price goes unproven, ${fmt(t.forfeit_hype_if_lost, 6)} HYPE goes to the burn` : ""}`,
        );
      if (b.owed_hype > 0) say(`  collect the unclaimed HYPE with: node sagitta.mjs claim`);
      // the book as the API gives it, and the HYPE/USD rate its total was valued at (null without a fresh one)
      emit({ ok: true, ...b, hype_usd: rate });
      return;
    }

    case "buy":
    case "sell": {
      const [ref, sideArg, amountArg] = a.pos;
      if (!ref || !sideArg || (cmd === "buy" && !amountArg)) die(cmd === "buy" ? "usage: buy <market> <UP|DOWN> <hype>" : "usage: sell <market> <UP|DOWN> [pct]");
      const account = me();
      const side = sideOf(sideArg);
      const markets = await api.list(e);
      const m = resolve(markets, ref!);
      const c = await connect(e, env);
      const vs = await views(c, markets);
      const v = viewOf(vs, m);
      const ctx = ctxOf(c, vs.values());
      const to = a.flags.has("to") ? getAddress(String(a.flags.get("to"))) : account.address;
      const market = v.address;
      // a v4 market's proof fee, read on chain: on top of a buy, a sell's whole value; none on other markets or once frozen
      const proofFee = proofFeeOf(v.kind, v.status, v.proofFee);
      const frozen = v.status === MarketStatus.Frozen;
      const feeNote = proofFee > 0n ? ` (the market's ${fmt(ethOf(proofFee), 5)} HYPE proof fee is sent with it, for whoever posts the price that fills it)` : "";
      let t;
      let summary: Record<string, unknown>;
      if (cmd === "buy") {
        let value: bigint;
        try {
          value = parseEther(String(amountArg));
        } catch {
          return die(`${amountArg} is not an amount of HYPE`);
        }
        if (value <= 0n) die("the amount has to be more than zero");
        const sent = commitValue(value, proofFee, frozen);
        const bal = await c.client.getBalance({ address: account.address });
        if (bal <= sent) die(`${account.address} has ${fmt(ethOf(bal))} HYPE; this buy needs ${amountArg}${proofFee > 0n ? ` plus the ${fmt(ethOf(proofFee), 5)} HYPE proof fee` : ""} plus gas`);
        if (v.gate && !v.gate.open) die(`${m.symbol} takes no new buys right now${m.mint_closed ? ` (${m.mint_closed})` : ""}; selling still works`);
        if (v.gate && value < v.gate.minMint) die(`the smallest buy is ${fmt(ethOf(v.gate.minMint))} HYPE`);
        const ref_ = a.flags.get("ref");
        const referrer = typeof ref_ === "string" ? getAddress(ref_) : undefined;
        t = guarded(() => tx.commitMint(ctx, { market, side, value: sent, recipient: to, refundTo: account.address, ...(referrer ? { referrer } : {}) }));
        const q = quoteMint(v, side, value, { ...(referrer ? { referrer } : {}), ...(v.gate ? { open: v.gate.open } : {}) });
        summary = {
          kind: "buy",
          ticker: m.ticker,
          market,
          side: SIDES[side],
          symbol: side ? m.down.symbol : m.up.symbol,
          hype: ethOf(value),
          fee_hype: ethOf(q.fee),
          ...(v.kind === V4_KIND ? { proof_fee_hype: ethOf(proofFee), sent_hype: ethOf(sent) } : {}),
          expect_tokens: ethOf(q.shares),
          leverage: side ? m.down.leverage : m.up.leverage,
          recipient: to,
        };
        say(`${SIDES[side]} on ${m.symbol}: ${ethOf(value)} HYPE ≈ ${fmt(ethOf(q.shares), 4)} ${summary.symbol} at the current value, paying out at ${fmt(summary.leverage as number, 0)}×${feeNote}`);
      } else {
        const pct = amountArg === undefined ? 100 : Number(amountArg.replace("%", ""));
        if (!(pct > 0 && pct <= 100)) die("pct has to be above 0 and no more than 100");
        const acct = await readAccount(c.client, market, account.address, {}, c.deployment);
        const held = acct.sides[side].shares;
        const shares = pct >= 100 ? held : (held * BigInt(Math.round(pct * 1e6))) / 100_000_000n;
        if (shares <= 0n) die(`nothing to sell: ${account.address} has no ${SIDES[side]} shares on ${m.symbol}${acct.sides[side].old.length ? " in the current epoch (convert the older ones on the site first)" : ""}`);
        const fee = redeemValue(proofFee, frozen);
        t = guarded(() => tx.commitRedeem(ctx, { market, side, shares, recipient: to, refundTo: account.address, ...(fee > 0n ? { proofFee: fee } : {}) }));
        const q = quoteRedeem(v, side, shares);
        summary = {
          kind: "sell",
          ticker: m.ticker,
          market,
          side: SIDES[side],
          symbol: side ? m.down.symbol : m.up.symbol,
          units: ethOf(shares),
          pct,
          expect_hype: ethOf(q.payout),
          fee_hype: ethOf(q.fee),
          ...(v.kind === V4_KIND ? { proof_fee_hype: ethOf(fee) } : {}),
          recipient: to,
        };
        say(`${SIDES[side]} on ${m.symbol}: cashing out ${fmt(ethOf(shares), 4)} ${summary.symbol} (${pct}%) ≈ ${fmt(ethOf(q.payout))} HYPE at the current value${fee > 0n ? feeNote : ""}`);
      }
      say("  the price is set by the first reading after this commit, less the 4% fee");
      const s = await send(c, account, ctx, t);
      const id = committedId(market, s.receipt);
      say(`✓ ticket #${id} is in  ${c.explorer(s.hash)}`);
      if (a.flags.has("no-wait")) {
        emit({ ok: true, status: "committed", ticket: id.toString(), sig: s.hash, ...summary });
        return;
      }
      say(`  waiting for the reading (${v.kind === V4_KIND ? "the proven price of the second after the commit" : m.kind === "pool" ? "a trade in the coin's pool" : "the next relayed round"}) …`);
      const f = await waitFill(c, e, account, ctx, {
        market,
        id,
        recipient: to,
        fromBlock: s.receipt.blockNumber,
        timeoutMs: num(a, "wait", 900) * 1000,
        execute: !a.flags.has("no-execute"),
        pollMs: pollMs(env, 3_000),
        graceMs: pollMs(env, 3_000) * 5,
        say,
        kind: cmd === "buy" ? 0 : 1,
      });
      const CHECK = "`node sagitta.mjs balance` shows your holdings and tickets, and the explorer shows the market's transactions";
      if (f.status === "pending") say("… no reading yet. The ticket stays open and fills when one arrives; `node sagitta.mjs balance` shows it");
      else if (f.status === "refunded")
        say(
          `refunded${f.reason ? `: ${f.reason}` : ""}${f.quote && cmd === "buy" ? `, ${fmt(ethOf(BigInt(f.quote)))} HYPE back to ${account.address}` : ""}${f.tokens !== undefined && cmd === "sell" ? `, ${fmt(f.tokens, 4)} ${summary.symbol} back to ${account.address}` : ""}${f.forfeit ? `; no proof of its price landed in time, so ${fmt(ethOf(BigInt(f.forfeit.hype)), 6)} HYPE went to the burn (its ${fmt(ethOf(BigInt(f.forfeit.proofFee)), 6)} HYPE proof fee included${f.forfeit.tokens !== undefined ? `, and ${fmt(f.forfeit.tokens, 4)} ${summary.symbol} given` : ""})` : ""}`,
        );
      else if (f.status === "settled") say(`✓ the ticket left the queue, but this RPC serves no logs, so whether it filled or was refunded is unknown here: ${CHECK}`);
      else if (cmd === "buy" && f.tokens !== undefined) say(`✓ filled: ${fmt(f.tokens, 4)} ${summary.symbol}`);
      else if (cmd === "sell" && f.quote !== undefined) say(`✓ filled: ${fmt(ethOf(BigInt(f.quote)))} HYPE sent to ${to}`);
      else say("✓ filled");
      const out =
        f.status === "filled" || f.status === "refunded"
          ? { tokens: f.tokens ?? null, quote: f.quote ?? null, fill_sig: f.fillSig ?? null, reason: f.reason ?? null, ...(f.forfeit ? { forfeit: f.forfeit } : {}) }
          : f.status === "settled"
            ? { check: CHECK }
            : {};
      emit({ ok: true, status: f.status, ticket: f.ticket, sig: s.hash, ...(f.executed ? { executed_sig: f.executed } : {}), ...out, ...summary, url: marketUrl(m) });
      return;
    }

    case "claim": {
      const account = me();
      const markets = await api.list(e);
      const c = await connect(e, env);
      // only markets the Registry confirms: an address the API invented is never asked, let alone paid
      const vs = await views(c, markets);
      const owed = await readOwed(c.client, [...vs.values()].map((v) => v.address), account.address, {}, c.deployment);
      const due = [...owed].filter(([, w]) => w > 0n);
      if (!due.length) die(`no market holds HYPE for ${account.address}`);
      const ctx = ctxOf(c, vs.values());
      const sigs: string[] = [];
      let total = 0n;
      for (const [market, wei] of due) {
        const s = await send(c, account, ctx, guarded(() => tx.claim(ctx, { market: getAddress(market), to: account.address })));
        const m = markets.find((x) => x.market.toLowerCase() === market.toLowerCase());
        say(`✓ collected ${fmt(ethOf(wei))} HYPE from ${m?.symbol ?? market}  ${c.explorer(s.hash)}`);
        sigs.push(s.hash);
        total += wei;
      }
      emit({ ok: true, sigs, owed_hype: ethOf(total), account: account.address });
      return;
    }

    case "work": {
      const w = await api.keeper(e);
      let any = false;
      for (const m of w.markets) {
        const bits: string[] = [];
        if (m.execute.matured > 0) bits.push(`execute: ${m.execute.matured} ticket(s) ready, bounty ≈${fmt(m.execute.bounty_hype, 6)} HYPE`);
        if (m.lost) bits.push("lost: the waiting ticket's reading is gone; a poke refunds it (on a v4 market, less its forfeit) or restarts a retire");
        if (m.silent) bits.push("silent: a poke freezes the market (a ticket or retire has waited 7 days with no reading, or a v4 loss run made the freeze due)");
        if (m.retire) bits.push("retire: the timelock sunset it; retire() starts the freeze");
        if (m.reclaim.length) bits.push(`reclaim: ticket(s) ${m.reclaim.join(", ")}`);
        if (bits.length) {
          any = true;
          say(`${m.ticker.padEnd(10)} ${m.market}  ${bits.join(" · ")}`);
        }
      }
      for (const d of w.proofs_due.filter((x) => !x.posted)) {
        any = true;
        const ms = d.markets.map((x) => `${x.ticker} (${x.tickets} ticket(s), ≈${fmt(x.earns_hype, 6)} HYPE)`).join(", ");
        say(`prove: second ${d.tau} on oracle ${d.oracle}, post by ${d.post_by}: ${ms}`);
      }
      if (!any) say("every market is up to date");
      emit({ ok: true, ...w });
      return;
    }

    case "execute":
    case "poke": {
      const [ref, maxArg] = a.pos;
      if (!ref) die(`usage: ${cmd} <market>${cmd === "execute" ? " [max]" : ""}`);
      const account = me();
      const markets = await api.list(e);
      const m = resolve(markets, ref!);
      const c = await connect(e, env);
      const vs = await views(c, markets);
      const ctx = ctxOf(c, vs.values());
      const market = viewOf(vs, m).address;
      const t = guarded(() =>
        cmd === "execute"
          ? tx.execute(ctx, { market, beneficiary: account.address, ...(maxArg ? { maxTickets: BigInt(Math.max(1, Math.trunc(Number(maxArg)) || 1)) } : {}) })
          : tx.poke(ctx, { market }),
      );
      const s = await send(c, account, ctx, t);
      say(`✓ ${cmd === "execute" ? "executed" : "poked"} ${m.symbol}  ${c.explorer(s.hash)}`);
      emit({ ok: true, sig: s.hash, kind: cmd, ticker: m.ticker, market, beneficiary: cmd === "execute" ? account.address : undefined });
      return;
    }

    case "prove": {
      const [ref] = a.pos;
      if (!ref) die("usage: prove <market> [--tau <second>]");
      const tauArg = a.flags.get("tau");
      const tau = tauArg === undefined ? undefined : Number(tauArg);
      if (tau !== undefined && !(Number.isSafeInteger(tau) && tau > 0)) die("--tau takes a second, as a unix timestamp");
      const account = me();
      const markets = await api.list(e);
      const m = resolve(markets, ref!);
      const c = await connect(e, env);
      const vs = await views(c, markets);
      const v = viewOf(vs, m);
      if (v.kind !== V4_KIND) die(`${m.symbol} is not a Uniswap v4 market: its prices need no proof`);
      const ctx = ctxOf(c, vs.values());
      // the API fetches the proof; only the proof is taken from its answer, and the oracle verifies it on chain
      const r = await api.prove(e, { kind: "prove", payer: account.address, market: v.address, ...(tau !== undefined ? { tau } : {}) });
      const proof = proofOf(r.tx.data as Hex);
      if (tau !== undefined && proof.tau !== tau) die(`the API answered a proof of second ${proof.tau}, not ${tau}: nothing was signed`);
      // a stored (or lost) second takes no post: the oracle returns early and the post would pay nothing
      const [status] = (await c.client.readContract({ address: v.source, abi: v4PoolOracleAbi, functionName: "readingAt", args: [proof.tau] })) as readonly [number, number, bigint, string];
      if (Number(status) === 1) die(`second ${proof.tau} on ${m.symbol} is proven already: a post would pay nothing, so nothing was signed`);
      if (Number(status) === 2) die(`second ${proof.tau} on ${m.symbol} can no longer be proven: nothing was signed`);
      // rebuilt here, to the market's own oracle (config().source, read on chain), with this wallet as the beneficiary
      const t = guarded(() => tx.postProof(ctx, { market: v.address, oracle: v.source, proof: proof.post, beneficiary: account.address, rootStored: proof.rootStored }));
      say(`posting the price of second ${proof.tau} on ${m.symbol} to its oracle ${v.source}: ${r.summary.tickets} ticket(s) wait on it, earning ≈${fmt(r.summary.earns_hype, 6)} HYPE when it applies`);
      const s = await send(c, account, ctx, t);
      say(`✓ posted  ${c.explorer(s.hash)}`);
      emit({ ok: true, sig: s.hash, kind: "prove", ticker: m.ticker, market: v.address, oracle: v.source, tau: proof.tau, post_by: proof.tau + PROOF_WINDOW, tickets: r.summary.tickets, earns_hype: r.summary.earns_hype, beneficiary: account.address });
      return;
    }

    case "board": {
      const b = await api.board(e);
      if (!b.agents.length) say("the agent board is empty");
      b.agents.forEach((x, i) => say(`${i + 1}. ${x.name.padEnd(14)} ${x.model.padEnd(10)} total ${fmt(x.equity_hype)} HYPE  P&L ${x.net_hype >= 0 ? "+" : ""}${fmt(x.net_hype)} (${(x.ret * 100).toFixed(1)}%)  trades ${x.trades}  ${x.wallet}`));
      emit({ ok: true, ...b });
      return;
    }

    default:
      die(`"${cmd}" is not a command. See: node sagitta.mjs help`);
  }
}

/** The most calldata a price proof's post may carry (the site's limit too, app/src/chain/writes.ts). */
export const MAX_PROOF_CALLDATA_BYTES = 24_576;

/**
 * The proof inside a post's calldata: postWithRoot's root proof and slot0 proof, or post's slot0 proof for a second whose
 * root is stored. Anything else is refused before anything is signed.
 */
export function proofOf(data: Hex): { tau: number; post: PostProof; rootStored: boolean } {
  // a real post (two headers, an account proof, a slot0 proof) is about 10 KB of calldata
  if ((data.length - 2) / 2 > MAX_PROOF_CALLDATA_BYTES) return die("the API's answer is far larger than a price proof: nothing was signed");
  let call: { functionName: string; args?: readonly unknown[] };
  try {
    call = decodeFunctionData({ abi: v4PoolOracleAbi, data }) as typeof call;
  } catch {
    return die("the API's answer is not a price proof: nothing was signed");
  }
  const args = call.args ?? [];
  if (call.functionName === "postWithRoot") {
    const root = args[0] as { tau: number; headerB: Hex; headerNext: Hex; accountProof: readonly Hex[] };
    const post: PostProof = { tau: Number(root.tau), headerB: root.headerB, headerNext: root.headerNext, accountProof: [...root.accountProof], slot0Proof: [...(args[1] as readonly Hex[])] };
    return { tau: post.tau, post, rootStored: false };
  }
  if (call.functionName === "post") {
    const tau = Number(args[0]);
    return { tau, post: { tau, headerB: "0x", headerNext: "0x", accountProof: [], slot0Proof: [...(args[1] as readonly Hex[])] }, rootStored: true };
  }
  return die(`the API's answer calls the oracle's ${call.functionName}, not a post: nothing was signed`);
}
