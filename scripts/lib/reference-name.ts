// A name that appears in no file of this repository, and a provenance phrase and citations of the old codebase's files
// that appear in no file it publishes (owner, 2026-11-17). The repository test (reference-name.test.ts) uses this
// check, and so does the scan of the public snapshot: the name anywhere, the rest in every file the public tree ships. A citation is a port note ("port of", "ported from") naming one of those files, one of its Rust files
// with a line number, or its program's path; Sagitta's own files, such as oracle.ts or venue.rs, never trip it.
//
// Both are built from parts, so this file does not carry them. The name's three characters are also a hundredfold
// leverage figure, which is ours and passes: after "at " or "±", in a side name before UP or DOWN, as a JSON key (the
// backtest's leverage tiers), and inside an identifier, where they follow a letter.

const NAME = ["10", "0x"].join("");
const CLI = ["x", "100"].join("");
const PHRASE = ["reference", "app"].join("[ -]");

const NAME_RE = new RegExp(`(?<![\\w$])${NAME}(?![\\w×])`, "gi");
const CLI_RE = new RegExp(`(?<![\\w.])${CLI}(?:\\.mjs|['’]s\\b)|\\.${CLI}\\b`, "gi");
const PHRASE_RE = new RegExp(`\\b${PHRASE}\\b`, "gi");
const OLD_DOC = ["TWAP", "2OBS"].join("-");
const OLD_PROGRAM = ["programs", "hooked"].join("/");
const OLD_FILE = String.raw`(?:processor|oracle|venue|math|cpi)\.rs|(?:upstream|keeper|alt|burner|mobile|winners|clmm-math|das|exit|hooked)\.ts|${OLD_DOC}\.md`;
const CITE_RE = new RegExp(
  [
    String.raw`\b(?:ports?|ported(?:\s+from)?|port\s+of)\s+(?:the\s+)?[\`'"]?(?:[\w.{},/-]*/)?(?:${OLD_FILE})\b`,
    String.raw`\b(?:processor|oracle|math)\.rs(?:'s)?(?:\s+\`?\w+\`?)?\s+\(?L\d+`,
    String.raw`\b${OLD_PROGRAM}\b|\b${OLD_DOC}\b`,
  ].join("|"),
  "gi",
);

const snippet = (line: string, at: number, i: number) => `${i + 1}:${at + 1} ${line.slice(Math.max(0, at - 30), at + 40).trim()}`;

/**
 * Each banned mention in `text`, as `line:column snippet`: the name (a leverage figure is not one), and with `shipped`
 * the provenance phrase and the old codebase's file citations too.
 */
export function referenceMentions(text: string, o: { shipped?: boolean } = {}): string[] {
  const out: string[] = [];
  text.split("\n").forEach((line, i) => {
    for (const m of line.matchAll(NAME_RE)) {
      const before = line.slice(0, m.index);
      const after = line.slice(m.index! + m[0].length);
      const leverage = /(?:\bat |±)$/i.test(before) || /^ (?:UP|DOWN)\b/.test(after) || (before.endsWith('"') && after.startsWith('":'));
      if (!leverage) out.push(snippet(line, m.index!, i));
    }
    for (const m of line.matchAll(CLI_RE)) out.push(snippet(line, m.index!, i));
    if (o.shipped) for (const re of [PHRASE_RE, CITE_RE]) for (const m of line.matchAll(re)) out.push(snippet(line, m.index!, i));
  });
  return out;
}
