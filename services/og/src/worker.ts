// The Bun Worker that renders cards off the box's main thread (owner-checklist "Plan deltas", API and web: OG
// cards render in a Bun Worker). It loads its own fonts once, then answers one message per card.
// Protocol: { id, card } in; { id, png } or { id, error } out, the PNG's buffer transferred rather than copied.
import { renderCard } from "./render";
import type { Card } from "./types";

export interface RenderRequest {
  id: number;
  card: Card;
}

export type RenderReply = { id: number; png: Uint8Array } | { id: number; error: string };

declare const self: Worker;

self.onmessage = async (e: MessageEvent<RenderRequest>) => {
  const { id, card } = e.data;
  try {
    const png = await renderCard(card);
    self.postMessage({ id, png } satisfies RenderReply, [png.buffer as ArrayBuffer]);
  } catch (err) {
    self.postMessage({ id, error: err instanceof Error ? err.message : String(err) } satisfies RenderReply);
  }
};
