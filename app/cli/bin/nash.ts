// The entry cli/build.ts bundles into public/cli/nash.mjs.
import { main } from "../lib";
import { run } from "../nash";

await main(() => run(process.argv.slice(2)));
