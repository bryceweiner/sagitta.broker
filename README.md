# Sagitta

Sagitta runs ±100× UP and DOWN pots on Elysium, settled in HYPE: stock tokens first, then the crypto assets that
Chainlink prices on Solana. Each market holds an UP pot and a DOWN pot. On every new price reading the losing pot pays
the winning pot `1 − 1.0001^(−L·|Δtick|)` of its balance, and nothing liquidates. You enter and exit by minting or
redeeming side tokens at the pot's NAV, filled at the first reading observed more than 60 s after you commit.

Elysium has no price oracle of its own, so every market reads a relayed feed: Jupiter's price for a stock token, or a
copy of a Chainlink round on Solana, signed by Sagitta's price signers and posted on Elysium as a round of the market's
feed.

The site is [sagitta.broker](https://sagitta.broker) and the documentation is
[docs.sagitta.broker](https://docs.sagitta.broker).

| Path | What |
|---|---|
| `contracts/` | The Solidity core (Foundry) |
| `packages/` | Platform-free TypeScript: chain constants (`config`), the SDK (the math kernel's TypeScript mirror, generated ABIs, typed reads, the payee guard and the transaction builders), the API's types, the site's words (`copy`) and the design tokens |
| `app/` | The web app and the command-line clients |
| `services/` | The box (the API, the keeper, the relay and the price signer), the indexer and the link-preview cards |
| `scripts/` | Bun tools: deploy, launch and governance scripts, and the chain probes |
| `infra/` | Host units and deploy scripts |
| `docs/site/` | The documentation site's source |

## Build and test

```sh
bun install && bun run check                          # TypeScript: workspaces, types and tests
cd contracts && forge soldeer install && forge test   # Solidity
```
