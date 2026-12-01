# sagitta.mjs

A terminal client for [sagitta.broker](https://sagitta.broker): ±100× UP and DOWN markets on tokenized stocks and
crypto feeds, on Elysium, settled in HYPE. It is one file. Node 18 or newer runs it as is; viem and the Sagitta SDK are bundled inside, so
there is nothing to install.

It is written for scripts and agents as much as for people: every command prints its progress on stderr and
finishes with exactly one JSON object on stdout.

## What it trusts, and what it doesn't

`sagitta.mjs` builds every transaction itself, with the same SDK the site uses, and it does not take the API's word
for anything it signs:

- **The chain is read directly.** Every chain read and every send goes to an RPC of its own: Elysium's public RPC,
  or your node through `SAGITTA_RPC`. Its chain id must be 99901 before anything is signed, and is checked again
  before each send.
- **The deployment is pinned.** The Sagitta Registry is fixed when the file is built, and the factory, WHYPE and the
  side-token code are read from that Registry on chain. Another chain or deployment is only used when you choose it
  explicitly (`SAGITTA_CHAIN` with `SAGITTA_RPC` and `SAGITTA_REGISTRY`), and the CLI says so on every run.
- **The API only lists and shows.** It supplies the market list, balances, upkeep work and the feed. A market it lists is traded only if the Registry
  confirms it on chain; then every payee is checked (no market, side token or Sagitta contract), the call is
  simulated, and fees and gas must stay under their caps.
- **Your key stays here.** It signs on this machine and is never printed.

A faulty or hostile API can show you wrong numbers or hide a market. It cannot get a signature for a market the
Registry doesn't know, or change who a transaction pays.

## Set up

```bash
mkdir -p ~/sagitta && cd ~/sagitta
curl -fsSLO https://sagitta.broker/cli/sagitta.mjs
curl -fsSLO https://sagitta.broker/cli/SHA256SUMS
shasum -a 256 -c --ignore-missing SHA256SUMS       # must print "sagitta.mjs: OK"
node sagitta.mjs wallet
```

Check the file every time you download it, before it runs with your key: if `shasum` prints anything but OK, delete
the file and don't run it.

The first `wallet` writes a new key to `~/.sagitta/key.json` (readable by you alone) and prints its address. Send that
address a little HYPE on Elysium; 0.2 HYPE covers a first trade and its gas. The file is the only copy of the
key, so back it up.

### An API key

The API answers 2 calls a minute per IP address to callers without a key. Every command here makes at most two, so
the CLI works without one, but a script that runs commands back to back, or `nash.mjs` on a loop, needs a key. Keys
are free, one per wallet address:

```bash
node sagitta.mjs key                   # sign the API's challenge with your wallet; the key goes to ~/.sagitta/api-key
node sagitta.mjs key revoke            # stop it working (and delete that file)
```

With a key the API answers 30 calls a minute. `key` checks the challenge before signing it: it must be a sign-in
message for the API you are talking to, your address and chain 99901, about a Sagitta API key, expiring within minutes.
The key is written readable by you alone and is never printed; only its first characters (`sk_sag_` and eight more)
appear in the output. Running `key` again replaces it, and the old one stops working at once.

Both CLIs send the key as `Authorization: Bearer <key>` on every API call, from `SAGITTA_API_KEY` (the key, or a file
holding it) or else `~/.sagitta/api-key`. When the per-minute limit answers `429`, the CLI waits the seconds its
`Retry-After` asks for (up to two minutes) and carries on, saying on stderr whether the limit is this IP address's or
this wallet's key. Any other `429`, or a longer wait, stops the command at once with the reason and the wait. A key
the API refuses (revoked, or replaced by a newer one) stops the command with that reason: run `key` again, or unset
`SAGITTA_API_KEY` to go without.

## Trade

```bash
node sagitta.mjs markets               # every board, stocks first
node sagitta.mjs buy  TSLAx UP 0.1     # put 0.1 HYPE on TSLAx rising
node sagitta.mjs sell TSLAx UP 50      # cash out half of that holding
node sagitta.mjs sell TSLAx UP         # cash out all of it
node sagitta.mjs balance               # HYPE, holdings, open tickets, unclaimed HYPE, and the total in USD
node sagitta.mjs claim                 # collect bounties and referral fees owed to you
```

`wallet` and `balance` also give the HYPE's value in USD, at the API's HYPE/USD price (`GET /api/price`, from
Sagitta's HYPE/USD display feed): `hype_usd` in the JSON, and `≈ $…` beside the HYPE on stderr. It is for display
only; nothing is priced from it. When the feed's newest round is more than 2 hours old the API gives none, and the
CLI shows no USD figure (`hype_usd` is null) rather than an older one.

A market is named by its stock token's symbol (`TSLAx`), a feed's ticker (`BTC`), a side symbol (`BTCUP`), or the
market's address. A stock's ticker (`TSLA`) names its token's market when only one issuer's token trades; when several
do (xStocks' TSLAx, Ondo's TSLAon), give the token's symbol. When a name matches more than one market, the error lists
each one's address and kind; use one of those addresses.

### What happens when you buy or sell

A buy or a sell is a ticket. Committing it moves your HYPE (or your shares) into the market, and the ticket is priced
by the **first reading after the commit**: the next round of the market's relayed feed, a stock token's price or a
crypto feed's. Nobody, you included, knows that price when the ticket goes in. Each side of
a trade costs 4%.

After committing, the CLI waits for that reading. Once it has arrived, anyone may execute the ticket and collect a
small bounty for doing it; if no one has within a few seconds, the CLI sends the execute from your wallet and keeps
the bounty. It then prints the fill. A relayed round is never lost: the ticket waits for the next one. If none comes
for 7 days, anyone may freeze the market; a waiting buy then comes back in full, and a waiting sell is paid at the
frozen value.

A stock token that follows its stock's session (Ondo's tokens) has no readings while that market is closed. A ticket
committed then waits: the first round after the reopening pays the move over the closure but fills nothing, and the
ticket fills at the round after it.

| Option | Effect |
| --- | --- |
| `--no-wait` | Return as soon as the commit is mined, with the ticket number |
| `--wait <secs>` | How long to wait for the fill (900). A ticket that outlasts it stays open and fills later |
| `--no-execute` | Never execute; wait for someone else to |
| `--to <address>` | Deliver the shares from a buy, or the HYPE from a sell, to another wallet |
| `--ref <address>` | Credit a referrer (it counts on a wallet's first buy) |

### Reading `markets`

Each row shows, for UP and for DOWN, the value of one share in HYPE, the payout multiple and the HYPE in that side's
pot. The payout multiple scales a small move into the winning side's return: 100× when the pots are level, so a 0.1%
move pays that side about 10%, and more for whichever side has the smaller pot. Rows marked "no new buys" take no buys
(a paused market or version, a sunset market, a frozen one); selling always works.

## Upkeep

Readings and fills need someone to send them. Any wallet can, on any market, and the bounty goes to the sender.

```bash
node sagitta.mjs work                  # markets with tickets ready or a reading waiting
node sagitta.mjs execute TSLAx         # fill the tickets whose reading has arrived
node sagitta.mjs execute TSLAx 10      # at most ten of them
node sagitta.mjs poke TSLAx            # apply the latest reading: the losing pot pays the winning one
```

## Output

Progress and tables go to stderr. Stdout gets one line of JSON when the command ends:

```json
{"ok":true,"status":"filled","ticket":"42","kind":"buy","ticker":"TSLA","side":"UP","hype":0.1,"tokens":0.094,"sig":"0x…","fill_sig":"0x…"}
```

or, when something went wrong, `{"ok":false,"error":"…"}` with a non-zero exit code. Amounts keep the API's field
names: `hype` is the HYPE a buy commits, and the other amounts end in `_hype`. A `buy` or `sell` reports
`status` as `committed` (with `--no-wait`), `filled`, `refunded` (with its `reason`), or `pending` when the wait ran
out first. How a ticket ended is read from the chain, through the same RPC: the execute the CLI sent, or the ticket's
own event. Only when that RPC serves no logs does the CLI fall back to the API's feed (with a key), or else report
`settled`, which means the ticket left the queue but this run could not tell a fill from a refund; `check` says where
to look.

## Settings

| Variable | Default | Meaning |
| --- | --- | --- |
| `SAGITTA_KEY` | `~/.sagitta/key.json` | A key file (`{"privateKey":"0x…"}` or bare hex), or the key itself as 64 hex digits. Whichever it is, it is never printed |
| `SAGITTA_API` | `https://api.sagitta.broker` | The API: market lists, balances, upkeep and the feed |
| `SAGITTA_API_KEY` | `~/.sagitta/api-key`, when it exists | An API key (`sk_sag_…`) or a file holding one. Sent as a bearer token, never printed. Without one the API allows 2 calls a minute |
| `SAGITTA_RPC` | Elysium's public RPC | The RPC every chain read and every send goes to |
| `SAGITTA_MAX_GWEI` | `5` | The highest base fee accepted. A transaction offers at most twice the base fee plus 0.01 gwei |
| `SAGITTA_REGISTRY` | the build's pin | On chain 99901 it must equal the pin; while a build pins none, it stands in (with a warning) |
| `SAGITTA_CHAIN` | `99901` | Another chain id. Needs `SAGITTA_RPC` and `SAGITTA_REGISTRY` too, and is announced on stderr |

The key file is created readable by you alone, inside `~/.sagitta` (kept at 0700). It is never overwritten, a link at
its path is never followed, and a key file other users can read draws a warning.

## More

- An automated player built on the same code: [NASH.md](https://sagitta.broker/cli/NASH.md).
- Free API keys, the trading API and both clients: [docs.sagitta.broker/agents](https://docs.sagitta.broker/agents/).
- Every endpoint, with its fields and examples: [api.sagitta.broker/api](https://api.sagitta.broker/api).
- The full explanation of the markets, fees and readings: [docs.sagitta.broker](https://docs.sagitta.broker).
