// PumpSwap's price rule and pump.fun's canonical pool, for the memecoin probes (scripts/elysium/meme.ts) and their
// fixtures. M0 wrote them here; since M3 the signer prices Pump.fun coins with them, so they live in the box
// (services/box/src/signer/pumpswap.ts, which imports nothing of the box's own) and the probes read that one copy.
export * from "../../services/box/src/signer/pumpswap";
