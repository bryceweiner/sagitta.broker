// Block header RLP for V4StateRoots' root proofs: moved to packages/sdk/src/header.ts (the box's prover and the app's
// self-proving share it); re-exported here for the scripts and their tests.
export { decodeHeader, encodeHeader, EXTENSION_FIELDS, HEADER_INDEX, headerItems, LONDON_FIELDS, quantityToRlpBytes, type RpcBlock } from "@sagitta/sdk";
