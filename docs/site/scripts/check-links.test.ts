import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { checkLinks, internalTarget, pageUrl, scanHtml, srcsetUrls } from "./check-links";

const ORIGIN = "https://docs.example.test";

describe("pageUrl", () => {
  test("maps index files to their directory URL", () => {
    expect(pageUrl("index.html")).toBe("/");
    expect(pageUrl(join("trading", "fees", "index.html"))).toBe("/trading/fees/");
    expect(pageUrl("404.html")).toBe("/404.html");
  });
});

describe("internalTarget", () => {
  test("resolves relative, root-relative and same-origin URLs", () => {
    expect(internalTarget("../pots/", "/trading/fees/", ORIGIN)).toEqual({ path: "/trading/pots/", hash: "" });
    expect(internalTarget("/oracles/#chainlink", "/", ORIGIN)).toEqual({ path: "/oracles/", hash: "chainlink" });
    expect(internalTarget(`${ORIGIN}/start/`, "/", ORIGIN)).toEqual({ path: "/start/", hash: "" });
    expect(internalTarget("#_top", "/start/", ORIGIN)).toEqual({ path: "/start/", hash: "_top" });
  });

  test("decodes percent-escapes in paths and fragments", () => {
    expect(internalTarget("/a%20b/#caf%C3%A9", "/", ORIGIN)).toEqual({ path: "/a b/", hash: "café" });
  });

  test("throws on a malformed percent-escape, which checkLinks reports", () => {
    expect(() => internalTarget("/a%zz/", "/", ORIGIN)).toThrow(URIError);
    expect(() => internalTarget("/a/#%E0%A4%A", "/", ORIGIN)).toThrow(URIError);
  });

  test("ignores other origins and non-navigational schemes", () => {
    for (const url of ["https://example.com/", "//example.com/x", "mailto:security@example.test", "tel:+1", "data:,x", "javascript:void(0)", ""]) {
      expect(internalTarget(url, "/", ORIGIN), url).toBeNull();
    }
  });
});

test("srcsetUrls takes the URL of each candidate", () => {
  expect(srcsetUrls("/a.png 1x, /b.png 2x")).toEqual(["/a.png", "/b.png"]);
  expect(srcsetUrls(" /c.png ")).toEqual(["/c.png"]);
});

test("scanHtml collects ids, anchors and URLs, and marks the page's own URL", async () => {
  const { ids, urls } = await scanHtml(
    [
      `<link rel="canonical" href="${ORIGIN}/x/"><link rel="stylesheet" href="/s.css">`,
      `<meta property="og:url" content="${ORIGIN}/x/"><meta property="og:image" content="/og.png">`,
      `<h2 id="one">x</h2><a name="two"></a><a href="/x/">x</a><img src="/i.svg" srcset="/i.png 1x, /j.png 2x">`,
    ].join(""),
  );
  expect([...ids].sort()).toEqual(["one", "two"]);
  expect(urls).toEqual([
    { url: `${ORIGIN}/x/`, self: true },
    { url: "/s.css", self: false },
    { url: `${ORIGIN}/x/`, self: true },
    { url: "/og.png", self: false },
    { url: "/x/", self: false },
    { url: "/i.svg", self: false },
    { url: "/i.png", self: false },
    { url: "/j.png", self: false },
  ]);
});

describe("checkLinks", () => {
  let dir: string;
  const put = async (path: string, body: string) => {
    await mkdir(dirname(join(dir, path)), { recursive: true });
    await writeFile(join(dir, path), body);
  };

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "check-links-"));
    await put(
      "index.html",
      [
        `<h1 id="_top">Home</h1>`,
        `<a href="/a/">ok</a>`,
        `<a href="/a/#sec">ok anchor</a>`,
        `<a href="#_top">ok self anchor</a>`,
        `<a href="${ORIGIN}/a/">ok same origin</a>`,
        `<a href="a/">ok relative</a>`,
        `<a href="https://example.com/nope/">external, not checked</a>`,
        `<a href="mailto:x@example.test">mail</a>`,
        `<img src="/img.svg" alt="">`,
        `<a href="/a/#missing">bad anchor</a>`,
        `<a href="/b">no trailing slash</a>`,
        `<a href="/missing/">missing page</a>`,
        `<script src="/missing.js"></script>`,
        `<a href="#nowhere">bad self anchor</a>`,
      ].join("\n"),
    );
    await put(join("a", "index.html"), `<h2 id="sec">Section</h2><a href="../">up</a>`);
    await put(join("b", "index.html"), `<p>b</p>`);
    await put("img.svg", "<svg/>");
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test("reports exactly the broken links, with reasons", async () => {
    const report = await checkLinks(dir, ORIGIN);
    expect(report.pages).toBe(3);
    const broken = report.broken.map((b) => [b.page, b.url, b.reason.split(" (")[0]]);
    expect(broken).toEqual([
      ["index.html", "/a/#missing", 'no element with id "missing" on /a/'],
      ["index.html", "/b", "page link without its trailing slash"],
      ["index.html", "/missing/", "no such file in the build"],
      ["index.html", "/missing.js", "no such file in the build"],
      ["index.html", "#nowhere", 'no element with id "nowhere" on /'],
    ]);
  });

  test("a page's own URL must be the page itself, except on the 404 page", async () => {
    await put(join("d", "index.html"), `<link rel="canonical" href="${ORIGIN}/a/"><meta property="og:url" content="https://elsewhere.test/d/">`);
    await put("404.html", `<link rel="canonical" href="${ORIGIN}/404/"><a href="/gone/">gone</a>`);
    const broken = (await checkLinks(dir, ORIGIN)).broken.filter((b) => b.page === "d/index.html" || b.page === "404.html");
    expect(broken.map((b) => [b.page, b.reason])).toEqual([
      ["404.html", "no such file in the build"],
      ["d/index.html", "the page's own URL should be /d/"],
      ["d/index.html", "the page's own URL is not on this site"],
    ]);
  });

  test("reports a malformed URL as broken and checks the rest of the page", async () => {
    await put(
      join("e", "index.html"),
      [`<a href="/a%zz/">bad path escape</a>`, `<a href="/a/#%E0%A4%A">bad fragment escape</a>`, `<a href="/gone/">gone</a>`].join(""),
    );
    const broken = (await checkLinks(dir, ORIGIN)).broken.filter((b) => b.page === "e/index.html");
    expect(broken.map((b) => [b.url, b.reason])).toEqual([
      ["/a%zz/", "malformed URL"],
      ["/a/#%E0%A4%A", "malformed URL"],
      ["/gone/", "no such file in the build"],
    ]);
  });

  test("never lets the stock logo reference into a build", async () => {
    await put(join("brand", "logo-reference.webp"), "x");
    await put(join("c", "index.html"), `<img src="/brand/logo-reference.webp" alt="">`);
    const reasons = (await checkLinks(dir, ORIGIN)).broken.map((b) => b.reason);
    expect(reasons).toContain("file must never be published");
    expect(reasons).toContain("links a file that must never be published");
  });
});
