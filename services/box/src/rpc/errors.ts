// Which JSON-RPC errors are the chain's answer and which are an upstream's own problem. An answer (a revert, a
// nonce or fee error) goes back to the caller untouched; a fault (rate limit, internal error, a node that is behind
// or has pruned the state asked for) sends the call to the next upstream.

import { scrub } from "../secret";

export interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

/** A JSON-RPC error that is the chain's answer, e.g. a revert. Carries code and data so viem can decode it. */
export class RpcError extends Error {
  readonly code: number;
  readonly data?: unknown;
  readonly upstream: string;

  constructor(err: JsonRpcErrorObject, upstream: string) {
    super(scrub(err.message).slice(0, 500));
    this.name = "RpcError";
    this.code = err.code;
    this.data = err.data;
    this.upstream = upstream;
  }
}

export type FaultKind = "busy" | "timeout" | "transport" | "http" | "rpc" | "bad-response" | "ineligible";

export interface Attempt {
  upstream: string;
  kind: FaultKind;
  status?: number;
  code?: number;
  detail: string;
}

/** No upstream gave an answer. `busy` means every eligible upstream was out of capacity, not broken. */
export class UpstreamsFailed extends Error {
  readonly method: string;
  readonly attempts: readonly Attempt[];

  constructor(method: string, attempts: readonly Attempt[]) {
    const summary = attempts.map((a) => `${a.upstream} ${a.kind}${a.status ? ` ${a.status}` : ""}`).join(", ") || "no upstream";
    super(`${method}: every upstream failed (${summary})`);
    this.name = "UpstreamsFailed";
    this.method = method;
    this.attempts = attempts;
  }

  get busy(): boolean {
    return this.attempts.some((a) => a.kind === "busy") && this.attempts.every((a) => a.kind === "busy" || a.kind === "ineligible");
  }
}

// Answers, checked first so that a revert reason mentioning "limit" is never taken for a rate limit.
const ANSWER =
  /execution reverted|\brevert|out of gas|insufficient funds|nonce too (low|high)|already known|known transaction|already exists|replacement transaction underpriced|transaction underpriced|intrinsic gas too low|gas required exceeds|max fee per gas less than|max priority fee per gas higher|exceeds block gas limit|invalid sender|invalid signature|invalid transaction|tx fee .* exceeds|oversized data|chain ?id/i;

// EIP-1474 and provider codes for "not my answer": limit exceeded, internal error, method not found/supported,
// resource not found/unavailable, and the 429s some providers put inside the JSON-RPC body.
const FAULT_CODES = new Set([-32005, -32603, -32601, -32004, -32001, -32002, -32090, 429]);

const FAULT_MESSAGE =
  /rate.?limit|too many requests|request limit|limit exceeded|exceeded the|capacity|try again|timed? ?out|timeout|internal error|header not found|block not found|unknown block|missing trie node|historical state|state (is )?(not available|unavailable)|pruned|not supported|method not found|does not exist|not available|unavailable|unauthori[sz]ed|forbidden|api.?key|quota|overloaded|query returned more than|response (size|too large)|block range|range (is )?too (large|wide)|too large/i;

/** A node that serves this depth only to paying callers: the next upstream (or the deep archive) may answer. */
const ARCHIVE_ONLY = /archive requests? require|personal token|requires? (an )?archive|archive (node|data) (is )?required/i;

export function isUpstreamFault(err: JsonRpcErrorObject, method: string): boolean {
  const message = String(err.message ?? "");
  if (err.code === 3 || ANSWER.test(message)) return false;
  if (FAULT_CODES.has(err.code)) return true;
  // PublicNode answers a log filter with more than 10 addresses with -32602 (owner checklist, "RPC use"), and a state read
  // past its window (an eth_getProof 60-80 blocks back) with -32602 "Archive requests require a personal token"
  if (method === "eth_getLogs" && err.code === -32602) return true;
  if (ARCHIVE_ONLY.test(message)) return true;
  return FAULT_MESSAGE.test(message);
}

/**
 * The same question for Solana's JSON-RPC (the relay's Solana reads: rpc/solana.ts), the Solana line's table: the
 * provider's problem rather than an answer is an internal error, a node unhealthy or behind, a slot or block not available
 * (skipped, cleaned up, missing from long-term storage, its status not yet known), a minimum context slot not reached, a
 * transaction outside this node's history, a long-term storage query that failed (-32603, -32001, -32004, -32005, -32007,
 * -32009, -32014, -32016, -32017, -32019), a rate limit or a method the node lacks. The chain's own answers pass through:
 * a failed preflight simulation (-32002) and a signature that does not verify (-32003), unless the node words a blockhash
 * it has not seen that way (a lagging bank).
 */
const SOLANA_FAULT_CODES = new Set([-32603, -32001, -32004, -32005, -32007, -32009, -32014, -32016, -32017, -32019]);
const SOLANA_ANSWER_CODES = new Set([-32002, -32003]);
const SOLANA_DECLINED = /Too Many Requests|not supported|Method not found|excluded from account secondary indexes|too many accounts|invalid api key|unauthorized/i;
const SOLANA_FAULT_MESSAGE = /internal error|unhealthy|is behind|timed? ?out|blockhash ?not ?found/i;

export function isSolanaUpstreamFault(err: JsonRpcErrorObject): boolean {
  if (SOLANA_FAULT_CODES.has(err.code)) return true;
  if (err.code === -32429 || err.code === -32601 || err.code === 429) return true;
  const message = String(err.message ?? "");
  let data = "";
  try {
    data = JSON.stringify(err.data ?? null);
  } catch {
    data = "";
  }
  if (/blockhash ?not ?found/i.test(message) || /BlockhashNotFound/.test(data)) return true;
  if (SOLANA_ANSWER_CODES.has(err.code)) return false;
  return SOLANA_DECLINED.test(message) || SOLANA_FAULT_MESSAGE.test(message);
}

/** A node that already holds the transaction: the send succeeded, possibly through another upstream. */
export function isAlreadyKnown(err: JsonRpcErrorObject): boolean {
  return /already known|known transaction|already exists|already imported/i.test(String(err.message ?? ""));
}

/** Range-related log failures, which a smaller block range may avoid. */
export function isRangeFault(a: Attempt): boolean {
  if (a.kind === "timeout") return true;
  if (a.kind === "ineligible") return a.detail.startsWith("span");
  if (a.kind === "http") return a.status === 413 || a.status === 504 || a.status === 524;
  return a.kind === "rpc" && /more than|too many|exceed|limit|range|too large|size|timeout|timed out/i.test(a.detail);
}
