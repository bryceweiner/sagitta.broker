// The entry cli/build.ts bundles into public/cli/sagitta.mjs.
import { main } from "../lib";
import { run } from "../sagitta";

await main(() => run(process.argv.slice(2)));
