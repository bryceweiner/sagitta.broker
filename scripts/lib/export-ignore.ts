// .gitattributes' export-ignore rules, read the way `git archive` applies them: what the public repository's tree
// leaves
// out. The snapshot's scan and the repository test (reference-name.test.ts) both read them.

/** One export-ignore rule of .gitattributes: its pattern, and whether it leaves the path out or (`-export-ignore`) keeps it. */
export interface ExportRule {
  readonly pattern: string;
  readonly ignore: boolean;
}

/** The export-ignore rules in .gitattributes, in order. */
export function exportRules(gitattributes: string): ExportRule[] {
  return gitattributes
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"))
    .flatMap((l) => {
      const [pattern, ...attrs] = l.split(/\s+/);
      const a = attrs.find((x) => x === "export-ignore" || x === "-export-ignore");
      return a ? [{ pattern: pattern!, ignore: a === "export-ignore" }] : [];
    });
}

// a pattern with a slash is anchored at the root and one without matches a name at any depth; each covers what is below
// it
const globRe = (p: string) => new RegExp(`${p.includes("/") ? "^" : "(?:^|/)"}${p.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*")}(?:/.*)?$`);

/** Whether git archive leaves the path out: the last rule that matches it, or a folder above it, decides. */
export function exportIgnored(rules: readonly ExportRule[], path: string): boolean {
  let out = false;
  for (const r of rules) if (globRe(r.pattern).test(path)) out = r.ignore;
  return out;
}
