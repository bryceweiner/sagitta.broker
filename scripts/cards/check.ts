// What makes a page's link preview correct (owner, 2026-11-07: "make sure that the URL image card is correct for every
// single page that's linked"), as one check that every crawl uses: the app's routes through its Pages Function
// (crawl.test.ts), the docs build (docs/site/scripts/check-cards.ts), the app's built shell (app/scripts/check-build.ts)
// and a live deployment (live.ts, `bun run cards:check <base-url>`).
//
// A page's head must carry, once each: og:title, og:description and og:url; og:image and twitter:image, absolute https
// URLs on our hosts; twitter:card summary_large_image; og:image:width 1200 and og:image:height 630; and og:image:alt.
// Its image must be a PNG of exactly 1200 × 630 and under 5 MB. Bun globals only (HTMLRewriter), no imports.

export const CARD_WIDTH = 1200;
export const CARD_HEIGHT = 630;
/** X's limit for a summary_large_image picture. */
export const CARD_MAX_BYTES = 5 * 1024 * 1024;
/** Our hosts: sagitta.broker and its subdomains. */
export const OUR_HOSTS = /^(?:[a-z0-9-]+\.)*sagitta\.broker$/;

/** The tags a preview needs, each exactly once. */
export const REQUIRED = ["og:title", "og:description", "og:url", "og:image", "og:image:width", "og:image:height", "og:image:alt", "twitter:card", "twitter:image"] as const;

export interface Head {
  title: string | null;
  /** Every meta tag's property or name, with every value it was given (in order). */
  tags: Map<string, string[]>;
}

/** An attribute's text as a crawler reads it: HTMLRewriter hands back the raw value, entities and all. */
export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|#39);/gi, (all, e: string) => {
    const k = e.toLowerCase();
    if (k === "amp") return "&";
    if (k === "lt") return "<";
    if (k === "gt") return ">";
    if (k === "quot") return '"';
    if (k === "apos" || k === "#39") return "'";
    const n = k.startsWith("#x") ? parseInt(k.slice(2), 16) : parseInt(k.slice(1), 10);
    return Number.isFinite(n) && n >= 0 && n <= 0x10ffff ? String.fromCodePoint(n) : all;
  });
}

/** The <title> and the meta tags of a page, as a crawler reads them. */
export async function readHead(html: string): Promise<Head> {
  const tags = new Map<string, string[]>();
  let title: string | null = null;
  let inTitle = false;
  await new HTMLRewriter()
    .on("meta", {
      element(el) {
        const key = el.getAttribute("property") ?? el.getAttribute("name");
        const content = el.getAttribute("content");
        if (key === null || content === null) return;
        tags.set(key, [...(tags.get(key) ?? []), decodeEntities(content)]);
      },
    })
    .on("title", {
      element() {
        inTitle = true;
        title = "";
      },
      text(t) {
        if (inTitle) title += t.text;
        if (t.lastInTextNode) inTitle = false;
      },
    })
    .transform(new Response(html))
    .arrayBuffer();
  return { title: title === null ? null : decodeEntities(title), tags };
}

/** An absolute https URL on one of `hosts`, else why not. */
export function urlProblem(url: string, hosts: RegExp = OUR_HOSTS): string | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return "is not an absolute URL";
  }
  if (u.protocol !== "https:") return "is not https";
  if (!hosts.test(u.hostname)) return `is not on our hosts (${u.hostname})`;
  return null;
}

export interface HeadCheck {
  problems: string[];
  /** The card's URL (og:image), when the head names one. */
  image: string | null;
  head: Head;
}

/** Whether a page's head is a correct link preview; `hosts` are where its URLs may point. */
export async function checkHead(html: string, hosts: RegExp = OUR_HOSTS): Promise<HeadCheck> {
  const head = await readHead(html);
  const problems: string[] = [];
  const one = (k: string) => {
    const v = head.tags.get(k) ?? [];
    if (v.length === 0) problems.push(`no ${k}`);
    else if (v.length > 1) problems.push(`${k} appears ${v.length} times`);
    return v[0] ?? null;
  };
  const got = Object.fromEntries(REQUIRED.map((k) => [k, one(k)])) as Record<(typeof REQUIRED)[number], string | null>;
  for (const k of ["og:title", "og:description", "og:image:alt"] as const) if (got[k] !== null && got[k]!.trim() === "") problems.push(`${k} is empty`);
  for (const k of ["og:url", "og:image", "twitter:image"] as const) {
    const why = got[k] === null ? null : urlProblem(got[k]!, hosts);
    if (why) problems.push(`${k} ${why}: ${got[k]}`);
  }
  if (got["twitter:card"] !== null && got["twitter:card"] !== "summary_large_image") problems.push(`twitter:card is ${got["twitter:card"]}, not summary_large_image`);
  if (got["og:image:width"] !== null && got["og:image:width"] !== String(CARD_WIDTH)) problems.push(`og:image:width is ${got["og:image:width"]}`);
  if (got["og:image:height"] !== null && got["og:image:height"] !== String(CARD_HEIGHT)) problems.push(`og:image:height is ${got["og:image:height"]}`);
  if (got["og:image"] && got["twitter:image"] && got["og:image"] !== got["twitter:image"]) problems.push("og:image and twitter:image differ");
  return { problems, image: got["og:image"], head };
}

/** Whether `bytes` is a PNG of exactly 1200 × 630 under 5 MB (its IHDR, not its claims). */
export function pngProblems(bytes: Uint8Array): string[] {
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (bytes.length < 24 || sig.some((b, i) => bytes[i] !== b)) return ["is not a PNG"];
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const problems: string[] = [];
  if (new TextDecoder().decode(bytes.subarray(12, 16)) !== "IHDR") problems.push("has no IHDR first");
  const w = v.getUint32(16);
  const h = v.getUint32(20);
  if (w !== CARD_WIDTH || h !== CARD_HEIGHT) problems.push(`is ${w} × ${h}, not ${CARD_WIDTH} × ${CARD_HEIGHT}`);
  if (bytes.byteLength >= CARD_MAX_BYTES) problems.push(`is ${bytes.byteLength} bytes, over 5 MB`);
  return problems;
}
