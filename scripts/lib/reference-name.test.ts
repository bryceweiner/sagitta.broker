// No tracked file carries the banned name, a binary file included (read by its raw bytes), and no file the public tree
// ships carries the provenance phrase (owner, 2026-11-17); the check itself tells the name from a leverage figure.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { exportIgnored, exportRules } from "./export-ignore";
import { referenceMentions } from "./reference-name";

const ROOT = join(import.meta.dir, "../..");
const NAME = ["10", "0x"].join("");
const PHRASE = ["reference", "app"].join(" ");

/**
 * The banned mentions in one tracked file's bytes: a text file in full (with `shipped`, the phrase and the citations
 * too); a binary one (a NUL byte: a PDF's links, say) by its raw bytes, one character a byte, for the name alone.
 */
function fileMentions(buf: Buffer, shipped: boolean): string[] {
  if (!buf.includes(0)) return referenceMentions(buf.toString("utf8"), { shipped });
  return referenceMentions(buf.toString("latin1")).map((m) => `binary, at ${m.slice(0, m.indexOf(" "))}`);
}

describe("banned mentions", () => {
  test("the check finds the name and passes the leverage figure", () => {
    for (const t of [`as on ${NAME}.broker`, `${NAME}-broker @abc1234`, `${NAME}'s fold`, `(${NAME})`, `${NAME.toUpperCase()} kept 20`, `${["x", "100"].join("")}.mjs`]) expect(referenceMentions(t), t).toHaveLength(1);
    for (const t of [`at ${NAME} and 9.5% at 10x`, `±${NAME}`, `PONS ${NAME} UP`, `"${NAME}": {`, `zeroFlow${NAME}`, "±100×", "0x100", "sqrtP bp x100"]) expect(referenceMentions(t), t).toEqual([]);
  });

  test("the provenance phrase counts only in a shipped file", () => {
    const t = `// as the ${PHRASE} does; the ${PHRASE.toUpperCase().replace(" ", "-")}'s fold`;
    expect(referenceMentions(t)).toEqual([]);
    expect(referenceMentions(t, { shipped: true })).toHaveLength(2);
    expect(referenceMentions("a referenced app, the reference text, the app's reference", { shipped: true })).toEqual([]);
  });

  test("a citation of the old codebase's files counts in a shipped file; Sagitta's own file names never do", () => {
    // "§" keeps these lines from citing anything themselves; it is taken out before each check
    const cites = ["/// @dev Port of proc§essor.rs `burn_meme` (L981-1047)", "// orac§le.rs L270-284: the resume write", "// proc§essor.rs `rebalance` L258-280", "// Ported from upst§ream.ts", "// a port of `app/src/wallet/burn§er.ts`", "//! ports progr§ams/hooked/src/cpi.rs", "(see TWAP-§2OBS.md)"];
    for (const t of cites.map((c) => c.replaceAll("§", ""))) expect(referenceMentions(t, { shipped: true }), t).toHaveLength(1);
    for (const t of ["// a port of advance.rs over source.rs", "// port of app/edge/cards.ts", "// port of sagitta contracts/src/core/Market.sol @b438f50", "import { burner } from \"./burner\"; // oracle.ts reads venue.rs", "raydium-clmm `states/oracle.rs`", "// the port of RH's payee guard"])
      expect(referenceMentions(t, { shipped: true }), t).toEqual([]);
    expect(referenceMentions(cites[1]!.replaceAll("§", ""))).toEqual([]);
  });

  test("no tracked file carries the name, and no shipped file the phrase or a citation", () => {
    const ls = Bun.spawnSync(["git", "ls-files", "-z"], { cwd: ROOT });
    expect(ls.success).toBe(true);
    const files = ls.stdout.toString().split("\0").filter(Boolean);
    expect(files.length).toBeGreaterThan(1000);
    const rules = exportRules(readFileSync(join(ROOT, ".gitattributes"), "utf8"));
    const hits: string[] = [];
    for (const f of files) {
      const shipped = !exportIgnored(rules, f);
      // a path with the name is a mention too
      if (referenceMentions(f, { shipped }).length) hits.push(`${f} (its path)`);
      let buf: Buffer;
      try {
        buf = readFileSync(join(ROOT, f));
      } catch {
        continue; // deleted in the working tree
      }
      for (const m of fileMentions(buf, shipped)) hits.push(`${f}:${m}`);
    }
    expect(hits).toEqual([]);
  });

  test("a binary file is read by its raw bytes, for the name alone", () => {
    const pdf = (text: string) => Buffer.concat([Buffer.from("%PDF-1.7\n"), Buffer.from([0, 0xe2, 0xe3]), Buffer.from(text), Buffer.from([0])]);
    // line 2, after the three raw bytes and "/A <</S /URI /URI (https://"
    expect(fileMentions(pdf(`/A <</S /URI /URI (https://${NAME}.broker/)>>`), false)).toEqual(["binary, at 2:31"]);
    expect(fileMentions(pdf(`/URI (https://github.com/someone/${NAME}-broker)`), true)).toHaveLength(1);
    // the phrase and the citations are a shipped text's, never a binary's; the leverage figure passes as anywhere
    expect(fileMentions(pdf(`the ${PHRASE}; ±${NAME}`), true)).toEqual([]);
  });
});
