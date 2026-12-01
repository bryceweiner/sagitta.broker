// Two watches over contracts Sagitta does not control (design §16 C3b; C3a review C2, C3). New code.
//
// pons-hooks, every 10 minutes: each Pons V2 stack's hook must name its own stack's factory (factory()). The listing
// path requires exactly that on the v4 side, so a hook moved elsewhere (setFactory) fails that stack's v4 listings closed
// unless their ETH route is pinned (C3a C3, F2). Both hooks are watched; a change pages once, and its return is told.
//
// quote-squat, hourly: listing on a quote route is permissionless, so the first listing binds the route's pool, even a
// dust pool made for the purpose, until the timelock pins another (C3a C2, owner: permissionless, disclosed). For each
// quote route the markets use (a quote other than ETH and WETH), the bound pool's quote-side depth is compared with every
// other standard-tier Uniswap V3 pool of the same (coin, quote): when one is SQUAT_RATIO times deeper and the route is
// not pinned to it, the box writes the pin as a Safe batch (schedule(Registry.pinQuotePool(coin, quote, pool)) under
// safe.ts's content salt) into its listings directory and alerts with its file and sha256: `infra/box/deploy.sh listings
// pull` copies it to the Mac, and `safe.ts batch` checks it again before the Ledger is asked. Depths are an alert's,
// never a market price: the active liquidity's virtual quote reserve at the live price, at most the pool's quote
// balance (@sagitta/sdk v3QuoteDepth: a balance only lowers it). A route bound to a v4 pool oracle (the coin's Pons pool)
// is not compared. Liquidity added for an hour cannot steer it: the ratio must hold over SQUAT_SAMPLES consecutive hourly
// samples before a batch is written, every written batch is checked again each hour until it runs (once the ratio no
// longer holds: "do not sign" while unsigned; a page to cancel it while it waits on the timelock, again once it is ready,
// since anyone can execute a ready operation), safe.ts batch checks the depths again before the Ledger is asked, and
// the governance alert makes any scheduled pin the box did not prebuild a critical one. One batch per route and deeper
// pool a day.

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PONS, TOKENS, UNISWAP } from "@sagitta/config";
import { registryAbi, short, timelockAbi, v3QuoteDepth } from "@sagitta/sdk";
import { getAddress, type Address } from "viem";
import { pinQuoteOp, safeBatchJson } from "../listings/batch";
import { sha256Hex } from "../listings/chores";
import type { Chore, ChoreContext } from "./loop";
import type { WrittenPin } from "./pins";
import { HOOK_VIEWS, type ProverChain, V3_VIEWS } from "./v4chain";

export { prebuiltPins, type WrittenPin } from "./pins";

const ZERO = "0x0000000000000000000000000000000000000000";
const V3_TIERS = [100, 500, 3_000, 10_000] as const;
const DAY_MS = 86_400_000;
/** Consecutive hourly samples the ratio must hold for before a pin batch is written. */
export const SQUAT_SAMPLES = 3;


/** The Pons hooks' factory() against their stacks', every 10 minutes. */
export function ponsHooksChore(o: { chain: (ctx: ChoreContext) => ProverChain }): Chore {
  return {
    name: "pons-hooks",
    everyMs: 10 * 60_000,
    timeoutMs: 30_000,
    async run(ctx) {
      const chain = o.chain(ctx);
      const seen = ctx.kv.getJson<Record<string, string>>("pons.hooks") ?? {};
      const notes: string[] = [];
      for (const [i, s] of PONS.v2.stacks.entries()) {
        const name = i === 0 ? "A" : "B";
        let now: string;
        try {
          now = (await chain.readContract<Address>(s.hook as Address, HOOK_VIEWS, "factory")).toLowerCase();
        } catch (err) {
          notes.push(`stack ${name}: factory() unreadable`);
          ctx.log.warn("pons-hooks: a hook's factory() could not be read", { hook: s.hook, err: err instanceof Error ? err.message : String(err) });
          continue;
        }
        const want = s.factory.toLowerCase();
        const was = seen[s.hook.toLowerCase()];
        if (now !== want && was !== now) {
          ctx.alerts.error({
            headline: `Pons stack ${name}'s hook now points at another factory`,
            what: `Its hook ${short(s.hook)} names factory ${short(getAddress(now))}, not its stack's ${short(s.factory)} (someone called setFactory on it).`,
            users: "Existing markets are unaffected. New v4 listings of that stack's coins are refused until the hook points back, or their ETH route is pinned.",
            todo: "Pin the coins' ETH routes if listings must continue; otherwise wait for Pons to restore the hook.",
            links: [ctx.alerts.names.explorer.address(s.hook) ? `hook ${ctx.alerts.names.explorer.address(s.hook)}` : null],
          });
        } else if (now === want && was !== undefined && was !== want) {
          ctx.alerts.resolved({ headline: `Pons stack ${name}'s hook points at its own factory again`, users: "New v4 listings of that stack's coins work again." });
        }
        seen[s.hook.toLowerCase()] = now;
        notes.push(`stack ${name}: ${now === want ? "ok" : "MOVED"}`);
      }
      ctx.kv.setJson("pons.hooks", seen);
      return { note: notes.join(", ") };
    },
  };
}

export interface SquatOptions {
  chain: (ctx: ChoreContext) => ProverChain;
  /** Every market the keeper knows. */
  markets: (ctx: ChoreContext) => readonly Address[];
  registry: Address;
  timelock: Address;
  chainId: number;
  /** The box's state directory: batches go to <dataDir>/listings. */
  dataDir: string;
  ratio: number;
}

/** A route's pools and their quote depths. */
export interface RouteDepths {
  coin: Address;
  quote: Address;
  bound: Address;
  pin: Address;
  /** Each standard-tier V3 pool of the pair, with its quote depth (null: unread). */
  pools: { pool: Address; fee: number; depth: bigint | null }[];
}

/** The deeper pool a route should be pinned to, or null: SQUAT_RATIO times the bound pool's depth, and not its pin. */
export function squatVerdict(r: RouteDepths, ratio: number): { pool: Address; fee: number; depth: bigint; boundDepth: bigint } | null {
  const bound = r.pools.find((p) => p.pool.toLowerCase() === r.bound.toLowerCase());
  if (!bound || bound.depth === null) return null; // bound to a v4 oracle, or unread
  if (r.pin !== ZERO && r.pin.toLowerCase() !== r.bound.toLowerCase()) return null; // pinned elsewhere already
  let best: { pool: Address; fee: number; depth: bigint } | null = null;
  for (const p of r.pools) {
    if (p.pool.toLowerCase() === r.bound.toLowerCase() || p.depth === null) continue;
    if (!best || p.depth > best.depth) best = { pool: p.pool, fee: p.fee, depth: p.depth };
  }
  if (!best || best.depth === 0n) return null;
  if (best.depth < BigInt(Math.ceil(ratio)) * (bound.depth > 0n ? bound.depth : 1n)) return null;
  return { ...best, boundDepth: bound.depth };
}

/** The thin-pool watch: hourly, every quote route against its deeper same-quote pools; prebuilds the pin batch. */
export function quoteSquatChore(o: SquatOptions): Chore {
  return {
    name: "quote-squat",
    everyMs: 60 * 60_000,
    timeoutMs: 120_000,
    async run(ctx) {
      const chain = o.chain(ctx);
      const all = o.markets(ctx);
      if (all.length === 0) return { note: "no markets" };
      const cfg = await chain.configs(all);
      const weth = TOKENS.weth.toLowerCase();
      const routes = new Map<string, { coin: Address; quote: Address }>();
      for (const c of cfg.values()) {
        if (c.kind === 1 || c.quote === ZERO || c.quote.toLowerCase() === weth) continue;
        routes.set(`${c.coin}:${c.quote}`, { coin: c.coin, quote: c.quote });
      }
      if (routes.size === 0) return { note: "no quote routes" };
      const written = ctx.kv.getJson<Record<string, WrittenPin>>("squat.pins") ?? {};
      const streak = ctx.kv.getJson<Record<string, number>>("squat.streak") ?? {};
      const seen = new Set<string>();
      const notes: string[] = [];
      for (const { coin, quote } of routes.values()) {
        const read = <T>(a: Address, abi: readonly unknown[], fn: string, args: readonly unknown[] = []) => chain.readContract<T>(a, abi, fn, args);
        const [bound, pin] = await Promise.all([read<Address>(o.registry, registryAbi, "coinPoolFor", [coin, quote]), read<Address>(o.registry, registryAbi, "pinnedPoolFor", [coin, quote])]);
        const pools: RouteDepths["pools"] = [];
        for (const fee of V3_TIERS) {
          const pool = (await read<Address>(UNISWAP.v3.factory as Address, V3_VIEWS, "getPool", [coin, quote, fee])).toLowerCase() as Address;
          if (pool === ZERO) continue;
          let depth: bigint | null = null;
          try {
            const [slot0, liquidity, token0, balance] = await Promise.all([
              read<readonly [bigint]>(pool, V3_VIEWS, "slot0"),
              read<bigint>(pool, V3_VIEWS, "liquidity"),
              read<Address>(pool, V3_VIEWS, "token0"),
              read<bigint>(quote, V3_VIEWS, "balanceOf", [pool]).catch(() => null),
            ]);
            depth = v3QuoteDepth({ sqrtPriceX96: slot0[0], liquidity, quoteIsToken0: token0.toLowerCase() === quote.toLowerCase(), balance });
          } catch {
            depth = null;
          }
          pools.push({ pool, fee, depth });
        }
        const r: RouteDepths = { coin, quote, bound: bound.toLowerCase() as Address, pin: pin.toLowerCase() as Address, pools };
        const v = squatVerdict(r, o.ratio);
        // a batch written for this route that no longer stands: withdrawn. Its operation's state decides the advice: not
        // signed, it expires unsigned; signed (on the timelock), anyone can execute it once ready, so it must be
        // cancelled, and a withdrawn one still scheduled is checked every run and paged again once it is ready; done,
        // the route is pinned and there is nothing to withdraw
        for (const [k, w] of Object.entries(written)) {
          if (!k.startsWith(`${coin}:${quote}:`)) continue;
          const stands = v && `${coin}:${quote}:${v.pool}` === k;
          if (w.voided && !w.cancel) continue;
          if (!w.voided && stands) continue;
          const id = w.id ?? (w.file === "(scheduled)" ? w.sha : null);
          // OpenZeppelin's OperationState: 0 unset, 1 waiting, 2 ready, 3 done
          const state = id ? Number(await read<number>(o.timelock, timelockAbi, "getOperationState", [id])) : 0;
          w.voided = true;
          if (state === 3 || state === 0) {
            if (state === 0 && !w.cancel) {
              ctx.alerts.warn({
                headline: `do NOT sign the pin batch ${w.file}`,
                what: `The route ${short(coin)}/${short(quote)} no longer has a pool ${o.ratio}× deeper than the one it is bound to: the liquidity may have been temporary.`,
                users: "Nothing changes for users while the batch stays unsigned.",
                todo: `Do not sign it (sha256 ${w.sha}); it expires unsigned.`,
              });
            }
            delete w.cancel;
            continue;
          }
          const phase = state === 2 ? "ready" : "waiting";
          if (w.cancel === phase) continue;
          w.cancel = phase;
          const readyAt = Number(await read<bigint>(o.timelock, timelockAbi, "getTimestamp", [id]));
          ctx.alerts.error({
            headline: `cancel the scheduled pin of ${short(coin)}/${short(quote)} now`,
            what: `The pin to ${k.split(":")[2]} is on the timelock (operation ${id}), but the route no longer has a pool ${o.ratio}× deeper than the one it is bound to: the liquidity may have been temporary. ${state === 2 ? "It is ready now: anyone can execute it at any moment." : `It becomes ready at ${new Date(readyAt * 1000).toISOString()}, and then anyone can execute it.`}`,
            users: "If it runs, the route's markets on the bound pool stop minting and become retirable (holders keep their exits).",
            todo: `Cancel it with one Ledger signature: cd contracts && bun ../scripts/staging/safe.ts cancel --chain ${o.chainId} --id ${id}`,
            links: [`operation ${id}`],
          });
        }
        if (!v) continue;
        const key = `${coin}:${quote}:${v.pool}`;
        seen.add(key);
        streak[key] = (streak[key] ?? 0) + 1;
        if (streak[key]! < SQUAT_SAMPLES) {
          notes.push(`${coin}/${quote}: thin for ${streak[key]} of ${SQUAT_SAMPLES} samples`);
          continue;
        }
        if (written[key] && !written[key]!.voided && ctx.now() - written[key]!.at < DAY_MS) {
          notes.push(`${coin}/${quote}: pin batch written already`);
          continue;
        }
        // the salt: the first bump whose operation the timelock has not done (safe.ts accepts exactly that one)
        let op = pinQuoteOp(o.registry, coin, quote, v.pool, `pinQuotePool ${coin}/${quote} to ${v.pool}`);
        let state = Number(await read<number>(o.timelock, timelockAbi, "getOperationState", [op.id]));
        for (let bump = 1; state === 3 && bump <= 16; bump++) {
          op = pinQuoteOp(o.registry, coin, quote, v.pool, op.label, bump);
          state = Number(await read<number>(o.timelock, timelockAbi, "getOperationState", [op.id]));
        }
        const ratioText = v.boundDepth > 0n ? `${(Number((v.depth * 100n) / v.boundDepth) / 100).toLocaleString("en-US")}×` : "infinitely";
        if (state === 1 || state === 2) {
          ctx.alerts.warn({
            headline: `a quote route is bound to a thin pool; its fix is already scheduled`,
            what: `The route ${short(coin)}/${short(quote)} is bound to ${short(r.bound)}, ${ratioText} thinner than ${short(v.pool)}. The pin to the deeper pool is already on the timelock.`,
            users: "Its markets on the thin pool keep running until the pin runs.",
            todo: "No action needed: the timelock runs the pin when it is ready.",
            links: [`operation ${op.id}`],
          });
          written[key] = { at: ctx.now(), file: "(scheduled)", sha: op.id, id: op.id };
          continue;
        }
        const delay = BigInt(await read<bigint>(o.timelock, timelockAbi, "getMinDelay"));
        const stamp = new Date(ctx.now()).toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
        const base = `${stamp}-pin-${coin.slice(2, 10)}-${quote.slice(2, 10)}.safe.json`;
        const json = safeBatchJson([op], {
          chainId: o.chainId,
          timelock: o.timelock,
          delay,
          createdAt: ctx.now(),
          name: `Pin the ${coin}/${quote} route`,
          description: `Schedules Registry.pinQuotePool(${coin}, ${quote}, ${v.pool}) with the ${delay} s delay: the route is bound to ${r.bound}, ${ratioText} thinner on the quote side. Sign only with scripts/staging/safe.ts batch, within 7 days.`,
        });
        const dir = join(o.dataDir, "listings");
        mkdirSync(dir, { recursive: true });
        const file = join(dir, base);
        writeFileSync(file, json, { mode: 0o640 });
        const sha = sha256Hex(json);
        written[key] = { at: ctx.now(), file: base, sha, id: op.id };
        ctx.alerts.warn({
          headline: "a quote route is bound to a thin pool: a pin batch is ready to sign",
          what: `The route ${short(coin)}/${short(quote)} is bound to ${short(r.bound)} (quote depth ${v.boundDepth}), ${ratioText} thinner than the ${v.fee / 10_000}% pool ${short(v.pool)} (${v.depth}).`,
          users: "Its markets on the thin pool stay open until the timelock pins the deeper one; a thin pool's price is easier to push.",
          todo: `The pin batch is ready: ${base} (sha256 ${sha}). On the Mac: infra/box/deploy.sh listings pull ${base} ${sha}, then cd contracts && bun ../scripts/staging/safe.ts batch --chain ${o.chainId} --file ../${base} (it checks the pool and the route again before the Ledger is asked).`,
        });
        notes.push(`${coin}/${quote}: pin batch ${base}`);
      }
      for (const k of Object.keys(streak)) if (!seen.has(k)) delete streak[k];
      ctx.kv.setJson("squat.pins", written);
      ctx.kv.setJson("squat.streak", streak);
      return { note: `${routes.size} quote route(s)${notes.length ? `; ${notes.join("; ")}` : ", none thin"}` };
    },
  };
}
