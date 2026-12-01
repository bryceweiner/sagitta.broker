// Line logger for journald. Every line is scrubbed of registered secrets and URLs before it is written.
//
// Under systemd (JOURNAL_STREAM is set) lines carry a syslog priority prefix such as "<4>", which journald turns
// into the entry's priority (`sudo journalctl -u sagitta-ely-box -p warning` then works), and no timestamp, since
// journald adds its own. Elsewhere lines start with an ISO timestamp.

import { errorMessage, scrub } from "./secret";

export type Level = "debug" | "info" | "warn" | "error";
export const LEVELS: readonly Level[] = ["debug", "info", "warn", "error"];

const RANK: Record<Level, number> = { debug: 0, info: 1, warn: 2, error: 3 };
const SYSLOG: Record<Level, number> = { debug: 7, info: 6, warn: 4, error: 3 };

export type Fields = Record<string, string | number | bigint | boolean | null | undefined>;
export type Sink = (line: string, level: Level) => void;

export interface Logger {
  debug(msg: string, fields?: Fields): void;
  info(msg: string, fields?: Fields): void;
  warn(msg: string, fields?: Fields): void;
  error(msg: string, fields?: Fields): void;
  /** A logger whose lines are tagged with `component`. */
  child(component: string): Logger;
}

export interface LoggerOptions {
  level?: Level;
  component?: string;
  /** Where lines go. Default: stdout for debug/info, stderr for warn/error. */
  sink?: Sink;
  /** Syslog-prefixed lines without timestamps. Default: whether JOURNAL_STREAM is set. */
  journald?: boolean;
}

const defaultSink: Sink = (line, level) => {
  if (RANK[level] >= RANK.warn) console.error(line);
  else console.log(line);
};

function formatValue(v: Fields[string]): string {
  if (v === null || v === undefined) return "-";
  const s = String(v);
  return /^[\w.:/@+-]*$/.test(s) && s.length > 0 ? s : JSON.stringify(s);
}

export function createLogger(opts: LoggerOptions = {}): Logger {
  const threshold = RANK[opts.level ?? "info"];
  const sink = opts.sink ?? defaultSink;
  const journald = opts.journald ?? Boolean(process.env.JOURNAL_STREAM);

  const make = (component: string | undefined): Logger => {
    const write = (level: Level, msg: string, fields?: Fields) => {
      if (RANK[level] < threshold) return;
      let line = component ? `${level} ${component}: ${msg}` : `${level} ${msg}`;
      if (fields) for (const [k, v] of Object.entries(fields)) line += ` ${k}=${formatValue(v)}`;
      line = scrub(line);
      sink(journald ? `<${SYSLOG[level]}>${line}` : `${new Date().toISOString()} ${line}`, level);
    };
    return {
      debug: (m, f) => write("debug", m, f),
      info: (m, f) => write("info", m, f),
      warn: (m, f) => write("warn", m, f),
      error: (m, f) => write("error", m, f),
      child: (c) => make(component ? `${component}.${c}` : c),
    };
  };
  return make(opts.component);
}

/** A logger that drops everything (tests, or libraries used without one). */
export const silentLogger: Logger = createLogger({ sink: () => {}, journald: false });

export { errorMessage };
