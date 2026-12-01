// The app's own text, for the guard words (@sagitta/copy words.ts): every string a shipped source puts in the bundle.
// A source is transpiled as the build transpiles it (Bun's transpiler: types and comments gone, JSX text turned into
// string children), and every string literal and template's text is read out of the JavaScript, regex literals and
// code skipped. The words test (words.test.ts) holds the app's shipped sources, its Pages Function, its CLIs, its
// public files and its mock board to the lists; check-build.ts holds the built bundle to the other lines' markers.

/** Every string literal and every template's literal text in JavaScript `js`, in order (comments and regexes skipped). */
export function jsStrings(js: string): string[] {
  const out: string[] = [];
  const n = js.length;
  // the contexts the scanner is in: code (with its brace depth) or a template literal (with the text read so far)
  const stack: ({ kind: "code"; depth: number } | { kind: "template"; text: string })[] = [{ kind: "code", depth: 0 }];
  // the last significant token, to tell a regex literal from a division
  let prev = "";
  const regexMayFollow = () => prev === "" || /[(,=:[!&|?{};+\-*%<>~^]$/.test(prev) || /^(?:return|typeof|instanceof|in|of|new|delete|void|throw|case|do|else|yield|await|export|default)$/.test(prev);
  let i = 0;
  while (i < n) {
    const top = stack[stack.length - 1]!;
    if (top.kind === "template") {
      const c = js[i]!;
      if (c === "\\") {
        top.text += js.slice(i, i + 2);
        i += 2;
      } else if (c === "`") {
        out.push(top.text);
        stack.pop();
        prev = "str";
        i++;
      } else if (c === "$" && js[i + 1] === "{") {
        out.push(top.text);
        top.text = "";
        stack.push({ kind: "code", depth: 0 });
        prev = "{";
        i += 2;
      } else {
        top.text += c;
        i++;
      }
      continue;
    }
    const c = js[i]!;
    if (c === "/" && js[i + 1] === "/") {
      const e = js.indexOf("\n", i);
      i = e < 0 ? n : e;
    } else if (c === "/" && js[i + 1] === "*") {
      const e = js.indexOf("*/", i + 2);
      i = e < 0 ? n : e + 2;
    } else if (c === '"' || c === "'") {
      let j = i + 1;
      let s = "";
      while (j < n && js[j] !== c) {
        if (js[j] === "\\") {
          s += js.slice(j, j + 2);
          j += 2;
        } else s += js[j++];
      }
      out.push(s);
      prev = "str";
      i = j + 1;
    } else if (c === "`") {
      stack.push({ kind: "template", text: "" });
      i++;
    } else if (c === "/" && regexMayFollow()) {
      // a regex literal: to its closing slash outside a character class, then its flags
      let j = i + 1;
      let inClass = false;
      while (j < n && (js[j] !== "/" || inClass) && js[j] !== "\n") {
        if (js[j] === "\\") j++;
        else if (js[j] === "[") inClass = true;
        else if (js[j] === "]") inClass = false;
        j++;
      }
      j++;
      while (j < n && /[a-z]/i.test(js[j]!)) j++;
      prev = "regex";
      i = j;
    } else if (/[A-Za-z0-9_$]/.test(c)) {
      let j = i;
      while (j < n && /[A-Za-z0-9_$]/.test(js[j]!)) j++;
      prev = js.slice(i, j);
      i = j;
    } else if (/\s/.test(c)) {
      i++;
    } else {
      if (c === "{") top.depth++;
      else if (c === "}") {
        if (top.depth === 0 && stack.length > 1) {
          // the end of a template's ${…}: back to its text
          stack.pop();
          i++;
          continue;
        }
        top.depth--;
      }
      prev = c;
      i++;
    }
  }
  return out;
}

const TRANSPILERS = {
  ts: new Bun.Transpiler({ loader: "ts" }),
  tsx: new Bun.Transpiler({ loader: "tsx", tsconfig: { compilerOptions: { jsx: "react-jsx" } } }),
} as const;

/** Every string a TypeScript (or TSX) source ships, after the transpiler the build uses. */
export function sourceStrings(code: string, loader: "ts" | "tsx"): string[] {
  return jsStrings(TRANSPILERS[loader].transformSync(code));
}

/** The files under `dir` (relative to `root`) a glob matches, sorted, less the tests. */
export async function shippedFiles(root: string, dir: string, glob = "**/*.{ts,tsx}"): Promise<string[]> {
  const out: string[] = [];
  for await (const rel of new Bun.Glob(glob).scan({ cwd: `${root}/${dir}`, onlyFiles: true })) {
    if (/\.test\.tsx?$|(?:^|\/)test\//.test(rel)) continue;
    out.push(`${dir}/${rel}`);
  }
  return out.sort();
}
