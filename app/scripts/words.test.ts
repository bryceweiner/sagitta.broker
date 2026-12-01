// No other line's word in anything the app ships (docs/decisions.md, "Guard words"): every string its shipped sources
// put in the bundle (the pages, the data layer, the Pages Function, the CLIs), its public files, and its mock board,
// held to @sagitta/copy's list for text that names markets (SOL / USD is a market here; an amount in SOL never passes).
// The built bundle, which also carries the wallet stack's own words, is held to the other lines' markers by
// check-build.ts (otherLineProblems), which every build runs, the preview build included.
import { describe, expect, test } from "bun:test";
import { MARKET_TEXT_WORDS, otherWords } from "@sagitta/copy";
import { MockClient } from "../src/data/mock";
import { jsStrings, shippedFiles, sourceStrings } from "./words";

const ROOT = `${import.meta.dir}/../..`;

/**
 * Strings that match the list without saying anything in another line's words, each for its reason. Exact strings
 * only: a sentence never passes this way.
 */
const NOT_WORDS: Readonly<Record<string, string>> = {
  weth: "the Registry's and the factory's weth() view: a contract function's name (it returns WHYPE on Elysium)",
};

/** Each hit in `strings` (from `file`), as "file: word in …". */
function problems(file: string, strings: readonly string[]): string[] {
  const out: string[] = [];
  for (const s of strings) {
    if (NOT_WORDS[s] !== undefined) continue;
    for (const w of otherWords(s, MARKET_TEXT_WORDS)) out.push(`${file}: "${w}" in ${JSON.stringify(s.slice(0, 160))}`);
  }
  return out;
}

async function scan(dirs: readonly string[], filter: (f: string) => boolean = () => true): Promise<{ files: number; hits: string[] }> {
  let files = 0;
  const hits: string[] = [];
  for (const dir of dirs) {
    for (const f of (await shippedFiles(ROOT, dir)).filter(filter)) {
      files++;
      hits.push(...problems(f, sourceStrings(await Bun.file(`${ROOT}/${f}`).text(), f.endsWith(".tsx") ? "tsx" : "ts")));
    }
  }
  return { files, hits };
}

describe("the strings a source ships", () => {
  test("string literals, template text and JSX text, never code, comments or regex literals", () => {
    expect(jsStrings(`const a = "one", b = 'two'; // "comment"\n/* 'block' */ f(\`three \${x ? "four" : \`five \${y}\`} six\`);`)).toEqual(["one", "two", "three ", "four", "five ", "", " six"]);
    // a division is not a regex; a regex is skipped whole, quotes and slashes in it too
    expect(jsStrings(`const r = a / b / c; const re = /"x"|\\/y/g.test(s) ? "seven" : "eight";`)).toEqual(["seven", "eight"]);
    expect(jsStrings(`return /[/"]/.test(z), "nine";`)).toEqual(["nine"]);
    // JSX text becomes a string child once transpiled, as the build ships it; attributes and expressions too
    const tsx = sourceStrings(`export const C = ({ n }: { n: number }) => <p title="ten">eleven {n > 1 ? "twelve" : "thirteen"} fourteen</p>;`, "tsx");
    for (const s of ["ten", "eleven ", "twelve", "thirteen", " fourteen"]) expect(tsx).toContain(s);
    // types go with the transpiler
    expect(sourceStrings(`type T = "fifteen"; export const x: T = "sixteen" as T;`, "ts")).toEqual(["sixteen"]);
  });

  test("a stray is caught wherever it ships: a string, a template, JSX text; a market named SOL / USD is not one", () => {
    const strays = sourceStrings(`export const A = () => <p>{\`paid \${n} ETH\`} on a Robinhood Token</p>; const r = "pots of 5 SOL";`, "tsx");
    expect(problems("x.tsx", strays)).toHaveLength(3);
    // a memecoin's origin, its launchpad and its quote are this line's words
    expect(problems("w.tsx", sourceStrings(`export const B = () => <p>A Pons coin on Robinhood Chain, priced in ETH: PIP / SOL</p>;`, "tsx"))).toEqual([]);
    expect(problems("y.ts", sourceStrings(`const pins = ["BTC / USD", "SOL / USD"]; const q = "0.5 SOL";`, "ts"))).toEqual([`y.ts: "5 SOL" in "0.5 SOL"`]);
    expect(problems("z.ts", sourceStrings(`const f = "weth";`, "ts"))).toEqual([]);
  });
});

describe("the app ships no other line's word", () => {
  test("the pages, the data layer and every component (the mock board apart, below)", async () => {
    const { files, hits } = await scan(["app/src"], (f) => !f.startsWith("app/src/data/mock/"));
    expect(files).toBeGreaterThan(80);
    expect(hits).toEqual([]);
  });

  test("the Pages Function and the CLIs (sagitta.mjs, nash.mjs)", async () => {
    const { files, hits } = await scan(["app/edge", "app/cli"], (f) => !f.endsWith("/build.ts"));
    expect(files).toBeGreaterThan(5);
    expect(hits).toEqual([]);
  });

  test("the public files: the shell, the CLIs' guides, the redirects", async () => {
    const files = ["app/index.html", "app/public/_redirects", "app/public/_routes.json", "app/public/cli/README.md", "app/public/cli/NASH.md"];
    const hits: string[] = [];
    for (const f of files) {
      const text = await Bun.file(`${ROOT}/${f}`).text();
      for (const w of otherWords(text, MARKET_TEXT_WORDS)) hits.push(`${f}: "${w}"`);
    }
    expect(hits).toEqual([]);
  });

  test("the mock board: its sources and the board it draws (every market's ticker, symbol, name, pair and issuer)", async () => {
    const { files, hits } = await scan(["app/src/data/mock"]);
    expect(files).toBeGreaterThan(3);
    expect(hits).toEqual([]);
    const board = await new MockClient().markets();
    expect(board.markets.length).toBeGreaterThan(5);
    const shown = board.markets.flatMap((v) => [v.ticker, v.symbol, v.name, v.side[0].symbol, v.side[0].name, v.side[1].symbol, v.side[1].name, v.oracle.kind === "feed" ? v.oracle.pair : "", v.oracle.kind === "stock" ? v.oracle.issuer : ""]);
    expect(problems("the mock board", shown)).toEqual([]);
  });

  test("the exceptions are exact technical strings, each with its reason", () => {
    for (const [s, why] of Object.entries(NOT_WORDS)) {
      expect(/\s/.test(s), s).toBe(false);
      expect(why.length).toBeGreaterThan(20);
    }
  });
});
