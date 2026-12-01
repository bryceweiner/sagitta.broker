# nash.mjs

An automated player for [sagitta.broker](https://sagitta.broker), built on the same code as
[sagitta.mjs](https://sagitta.broker/cli/README.md): the same key, the same independent RPC and pinned Registry, the
same payee checks and fee caps before anything is signed. It is tuned for turnover rather than patience, and it explains every decision it makes.

```bash
cd ~/sagitta && curl -fsSLO https://sagitta.broker/cli/nash.mjs && curl -fsSLO https://sagitta.broker/cli/SHA256SUMS
shasum -a 256 -c --ignore-missing SHA256SUMS   # must print "nash.mjs: OK"; if not, delete it and don't run it
node nash.mjs                         # dry run: prints the trades it would make, and why
node nash.mjs --live                  # trades, once
node nash.mjs --loop 300 --live       # trades every five minutes until you stop it
```

## The idea

In a Sagitta market the two sides share one pool of risk. Each reading moves HYPE from the losing pot to the winning
one, and the smaller pot gets the larger payout multiple: a side holding a third of the HYPE earns three times what
the other side would on the same move. So the side with less money behind it is usually the better-paid side to be
on, as long as the opposing pot is big enough to be worth winning.

## One pass, step by step

1. **Exits.** Each holding the script opened (or every holding, with `--adopt`) is checked against its rules, and
   the first one that applies sells all of it:
   - the pots have evened out, so the gap is under `--target`;
   - the opposing pot is nearly empty (under `--min-opp`);
   - it is up by `--take` or down by `--stop`, as a fraction of what it cost;
   - it has been held past `--hold-max` minutes, or past `--hold-min` minutes when rotating (see below).
2. **The smaller pot.** For each market open to buys, it finds the side with less HYPE behind it. If the other pot is
   at least `--ratio` times larger and holds at least `--min-opp` HYPE, it sizes an entry and buys. It never holds both sides
   of a market.
3. **Upkeep.** It executes tickets whose reading has arrived (the bounty is paid to you), applies readings that are
   ready, and collects HYPE the markets hold for you, up to `--keeper-max` transactions a pass, starting with the
   markets it holds.

## How it scores an entry

Every candidate line in the log carries an expected value per HYPE:

```
EV = p · f · opp · w − (1 − p) · f · s_in − 0.08 · s
```

- `s` is the entry size and `s_in` the 96% of it that lands in the pot. `opp` is the opposing pot, and `w`, your
  weight in your own pot after the entry, is `s_in / (mine + s_in)`.
- `f = 1 − (1 + d)^−100` is the fraction of a pot that changes hands on a move `d`: about 63% on a 1% move, more than
  99% on a 5% move. That is the market's exponential keep factor, the same arithmetic the contracts use.
- `d` is the market's typical move per reading: the median of its last 30 applied readings, with `--move` as a floor.
- `p`, the chance of winning, is taken as one half. The script has no view on direction.
- The 8% is the round trip: 4% on the way in and 4% on the way out.

**The commit delay.** A Sagitta ticket is priced by the first reading after it is committed, so any move the market
already has waiting will land before the entry does. The script reads `pending` from `/api/markets` and works from
the pots as they will stand once that move is applied: an entry is scored against the projected pots, and an exit
is valued after the move it can no longer avoid.

## Volume first, or strict

By default the script trades for volume. Each entry is a whole `--clip`, even if that evens the pots, and once
`--hold-min` minutes have passed it sells and looks again, so the next entry goes wherever the smaller pot is at that
moment. You pay the 8% round trip for that, and in return both sides of the markets stay supplied.

`--no-volume` switches to strict sizing: an entry is cut so the gap stays at `--target` or wider, and a candidate
whose EV is below `--edge` is skipped. With small pots, that often means a pass with no trades, which is the right
result.

Either way, an entry smaller than the market's smallest ticket (its mint gate, read on chain with the market: 0.05 HYPE
unless the timelock changed it) is passed on with that reason, never sent to fail.

## Options

| Option | Default | Meaning |
| --- | --- | --- |
| `--bank` | 2.5 | Most HYPE kept at risk by this script; holdings opened elsewhere count only with `--adopt` |
| `--clip` | 0.1 | Size of each entry, in HYPE |
| `--max-pos` | 0.4 | Most HYPE in a single side of a market |
| `--ratio` | 2 | Gap between the pots needed to enter |
| `--target` | 1.5 | Exit once the pots come closer than this; with `--no-volume`, the gap an entry leaves |
| `--min-opp` | 0.0025 | Smallest opposing pot worth taking on |
| `--edge` | 0.05 | With `--no-volume`, the lowest EV per HYPE to enter |
| `--hold-min` | 25 | Minutes held before a rotation exit |
| `--hold-max` | 720 | Minutes held before a forced exit |
| `--take` | 0.5 | Exit on this much profit, as a fraction of cost |
| `--stop` | 0.6 | Exit on this much loss, as a fraction of cost |
| `--move` | 0.002 | Floor for the typical move per reading |
| `--keeper-max` | 8 | Upkeep transactions per pass |
| `--no-keeper` | off | Skip upkeep |
| `--adopt` | off | Also manage holdings opened by other means |
| `--no-volume` | off | Strict sizing and the `--edge` floor |
| `--loop` | 0 | Seconds between passes; 0 runs once |

`NASH_KEY` and `NASH_API` choose the key (a file or the key itself) and the API; without them it uses `SAGITTA_KEY` and
`SAGITTA_API`, then
`~/.sagitta/key.json` and `https://api.sagitta.broker`. Its state file (`nash-state.json`, the holdings it opened)
and its log (`nash.log`) sit next to the key.

## An API key for loops

Each pass makes two API calls: the markets and, last, the upkeep list (one with `--no-keeper`). Your HYPE, holdings,
waiting tickets and unclaimed HYPE are read from the chain, never from the API, so a slow or wrong API can't make nash
spend more than `--bank` or enter a market twice. Without an API key the API answers 2 calls a minute per IP address, so
a single pass works, but passes closer than 60 seconds (30 with `--no-keeper`) do not fit. nash refuses such a `--loop`
and says why. A free key allows 30 calls a minute, one per wallet:

```bash
node sagitta.mjs key                  # signs with the same wallet; the key goes to ~/.sagitta/api-key
node nash.mjs --loop 30 --live        # now fine
```

nash reads the key from `SAGITTA_API_KEY` (the key or a file holding it), else `~/.sagitta/api-key`, sends it as a
bearer token, and never prints it. A `429` is waited out for its `Retry-After`.

## Output

The reasoning goes to stderr and to `nash.log`. Each pass ends with one JSON object on stdout, for example
`{"ok":true,"live":true,"me":"0x…","hype":4.2,"actions":[{"kind":"buy","market":"TSLAx","side":"DOWN","hype":0.1,…}]}`.
Every amount is HYPE: `hype` is the wallet's balance and each action's size, as the API names its HYPE amounts.

## Lines it does not cross

It does not buy the side with more HYPE behind it, or hold both sides of a market. The only key it ever signs with is
yours.
