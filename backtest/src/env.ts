// Key-safe environment for the backtest's RPC endpoints.
//
// Keys come from the repository's root `.env` (found by walking up from the working directory, so a git worktree
// under `.claude/worktrees/` finds it too) or from `SAGITTA_ENV_FILE`. Values are never printed: every message
// that leaves this package goes through `scrub`, which removes each loaded value and its URL-encoded form.

import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const secrets = new Set<string>();

function parseEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq < 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (value.length >= 2 && value[0] === value[value.length - 1] && (value[0] === '"' || value[0] === "'")) {
      value = value.slice(1, -1);
    }
    out[key] = value;
  }
  return out;
}

function findEnvFile(start: string): string | null {
  const explicit = process.env.SAGITTA_ENV_FILE;
  if (explicit) return existsSync(explicit) ? explicit : null;
  let dir = resolve(start);
  for (let i = 0; i < 8; i++) {
    const candidate = join(dir, ".env");
    if (existsSync(candidate)) return candidate;
    const up = dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return null;
}

let loaded: Record<string, string> | null = null;

/** The `.env` values (cached). Every value of 4+ characters is registered as a secret for `scrub`. */
export function env(): Record<string, string> {
  if (loaded) return loaded;
  const file = findEnvFile(process.cwd());
  loaded = file ? parseEnv(readFileSync(file, "utf8")) : {};
  for (const v of Object.values(loaded)) if (v.length >= 4) secrets.add(v);
  return loaded;
}

/** A required variable. The error names the variable, never a value. */
export function requireEnv(name: string): string {
  const v = env()[name] ?? process.env[name];
  if (!v) throw new Error(`missing ${name} in .env`);
  if (v.length >= 4) secrets.add(v);
  return v;
}

/** Removes every known secret (raw and URL-encoded) from a message. */
export function scrub(message: unknown): string {
  env();
  let s = message instanceof Error ? `${message.name}: ${message.message}` : String(message);
  for (const v of [...secrets].sort((a, b) => b.length - a.length)) {
    s = s.split(v).join("<redacted>");
    const q = encodeURIComponent(v);
    if (q !== v) s = s.split(q).join("<redacted>");
  }
  // Belt and braces: drop any query string that slipped into a message.
  return s.replace(/([?&](api[_-]?key|key|token)=)[^&\s"']+/gi, "$1<redacted>");
}
