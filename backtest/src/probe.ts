// Liveness probe for the pull endpoints: one cheap call each, timed. Prints names and timings only.
//   bun src/probe.ts [pinax|official|orbitflare ...]

import { scrub } from "./env";
import { endpointByName, Rpc } from "./rpc";

const names = process.argv.slice(2).length ? process.argv.slice(2) : ["pinax", "official", "orbitflare"];
for (const name of names) {
  const t0 = performance.now();
  try {
    const rpc = new Rpc(endpointByName(name));
    const { result } = await rpc.call<string>("eth_blockNumber", [], 20_000);
    console.log(`${name}: block ${Number.parseInt(result, 16)} in ${(performance.now() - t0).toFixed(0)} ms`);
  } catch (err) {
    console.log(`${name}: ${scrub(err)} after ${(performance.now() - t0).toFixed(0)} ms`);
  }
}
