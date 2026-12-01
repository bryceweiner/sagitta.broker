// Merkle-Patricia proof verification for eth_getProof output: moved to packages/sdk/src/trie.ts (proof.ts checks every
// proof with it before a post); re-exported here for the recorder and the tests.
export { verifyAccountProof, verifyProof, verifyStorageProof, type Account } from "@sagitta/sdk";
