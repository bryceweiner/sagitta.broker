// A minimal structured logger the box can replace (it forwards warnings to the SagittaOps alerts).
// Never pass a URL or a key in `data`: upstreams are named, not addressed.

export type Logger = {
  info(msg: string, data?: Record<string, unknown>): void;
  warn(msg: string, data?: Record<string, unknown>): void;
  error(msg: string, data?: Record<string, unknown>): void;
};

const line = (level: string, msg: string, data?: Record<string, unknown>) =>
  JSON.stringify({ at: new Date().toISOString(), level, svc: "indexer", msg, ...data }, (_k, v) => (typeof v === "bigint" ? v.toString() : v));

export const consoleLogger: Logger = {
  info: (msg, data) => console.log(line("info", msg, data)),
  warn: (msg, data) => console.warn(line("warn", msg, data)),
  error: (msg, data) => console.error(line("error", msg, data)),
};

export const silentLogger: Logger = { info: () => {}, warn: () => {}, error: () => {} };
