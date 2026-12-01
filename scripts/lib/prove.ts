// The proof a V4PoolOracle reading needs: moved to packages/sdk/src/proof.ts, so the box's prover, the API's POST prove
// and the app's self-proving share it with scripts/sagitta-switch-on.ts (the $SAGITTA listing's seed) and the
// rehearsal's prover (scripts/rehearse-v4.ts). Re-exported here; lib/fork-proof.ts keeps the anvil-only adapter.
export {
  fetchProof,
  getRpcBlock as block,
  latestPair,
  nodeHeaders,
  pairForSecond,
  proveSlot0,
  rootProofOf as rootProof,
  type HeaderAdapter,
  type ProofRpc,
  type V4Proof,
} from "@sagitta/sdk";
