// Chainlink ABI fragments: the EACAggregatorProxy a feed is read through, and the event its aggregators emit.
// On chain 4663 every feed's aggregator is a DualAggregator 1.0.0 (Smart Value Recapture) that emits AnswerUpdated per
// round; the proxy emits nothing, so the indexer reads it for phases and follows each phase's aggregator.

import { parseAbi, parseAbiItem, toEventSelector } from "viem";

export const ANSWER_UPDATED_EVENT = parseAbiItem("event AnswerUpdated(int256 indexed current, uint256 indexed roundId, uint256 updatedAt)");
export const ANSWER_UPDATED_TOPIC = toEventSelector(ANSWER_UPDATED_EVENT);

export const PROXY_ABI = parseAbi([
  "function phaseId() view returns (uint16)",
  "function phaseAggregators(uint16 phase) view returns (address)",
  "function aggregator() view returns (address)",
  "function decimals() view returns (uint8)",
  "function description() view returns (string)",
  "function latestRoundData() view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)",
]);

/** A proxy round id packs the phase above the aggregator's own round id: (phase << 64) | aggregatorRound. */
export const PHASE_OFFSET = 64n;
export const proxyRoundId = (phase: number, aggregatorRound: bigint): bigint => (BigInt(phase) << PHASE_OFFSET) | aggregatorRound;
export const splitRoundId = (roundId: bigint): { phase: number; aggregatorRound: bigint } => ({
  phase: Number(roundId >> PHASE_OFFSET),
  aggregatorRound: roundId & ((1n << PHASE_OFFSET) - 1n),
});
