// The one definition of a correct link preview, which every crawl uses (check.ts).
import { describe, expect, test } from "bun:test";
import { checkHead, decodeEntities, pngProblems, urlProblem } from "./check";

const GOOD = [
  ["property", "og:title", "A page"],
  ["property", "og:description", "What it is."],
  ["property", "og:url", "https://sagitta.broker/winners"],
  ["property", "og:image", "https://api.sagitta.broker/api/og?m=eth-usd&amp;v=1"],
  ["property", "og:image:width", "1200"],
  ["property", "og:image:height", "630"],
  ["property", "og:image:alt", "A card"],
  ["name", "twitter:card", "summary_large_image"],
  ["name", "twitter:image", "https://api.sagitta.broker/api/og?m=eth-usd&amp;v=1"],
] as const;
const page = (drop: string | null = null, extra = "") =>
  `<html><head><title>A &amp; B</title>${GOOD.filter(([, k]) => k !== drop).map(([a, k, v]) => `<meta ${a}="${k}" content="${v}" />`).join("")}${extra}</head></html>`;

describe("checkHead", () => {
  test("a full head passes, read as a crawler reads it: entities decoded", async () => {
    const r = await checkHead(page());
    expect(r.problems).toEqual([]);
    expect(r.image).toBe("https://api.sagitta.broker/api/og?m=eth-usd&v=1");
    expect(r.head.title).toBe("A & B");
  });

  test("every required tag, missing, is reported; so is a second one", async () => {
    for (const [, k] of GOOD) expect((await checkHead(page(k))).problems, k).toContain(`no ${k}`);
    expect((await checkHead(page(null, '<meta property="og:title" content="Again" />'))).problems).toEqual(["og:title appears 2 times"]);
  });

  test("URLs must be absolute https on our hosts", () => {
    expect(urlProblem("https://docs.sagitta.broker/og/index.png")).toBeNull();
    expect(urlProblem("/og/index.png")).toBe("is not an absolute URL");
    expect(urlProblem("http://sagitta.broker/")).toBe("is not https");
    expect(urlProblem("https://sagitta.broker.evil.example/")).toContain("is not on our hosts");
    expect(urlProblem("https://evilsagitta.broker/")).toContain("is not on our hosts");
  });

  test("entities", () => {
    expect(decodeEntities("a &amp; b &lt;c&gt; &quot;d&quot; &#39;e&#39; &#x2715; &#215; &bogus;")).toBe(`a & b <c> "d" 'e' ✕ × &bogus;`);
  });
});

describe("pngProblems", () => {
  test("reads the PNG's own header, not its claims", () => {
    const png = (w: number, h: number) => {
      const b = new Uint8Array(33);
      b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
      new DataView(b.buffer).setUint32(16, w);
      new DataView(b.buffer).setUint32(20, h);
      return b;
    };
    expect(pngProblems(png(1200, 630))).toEqual([]);
    expect(pngProblems(png(1200, 600))).toEqual(["is 1200 × 600, not 1200 × 630"]);
    expect(pngProblems(new TextEncoder().encode("<svg></svg>"))).toEqual(["is not a PNG"]);
  });
});
