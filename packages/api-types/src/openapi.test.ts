import { describe, expect, test } from "bun:test";
import SwaggerParser from "@apidevtools/swagger-parser";
import Ajv2020 from "ajv/dist/2020.js";
import type { OpenAPIV3_1 } from "openapi-types";
import { color } from "@sagitta/tokens";
import { buildOpenApi, DEFAULT_SERVER, SWAGGER_UI, swaggerHtml } from "./openapi";
import { routes, type Route } from "./routes";

const doc = buildOpenApi();
type Op = OpenAPIV3_1.OperationObject;
const ops = (): [string, string, Op][] =>
  Object.entries(doc.paths).flatMap(([path, item]) => Object.entries(item as Record<string, Op>).map(([method, op]) => [path, method, op] as [string, string, Op]));

describe("OpenAPI document", () => {
  test("is valid OpenAPI 3.1 (swagger-parser: the OAS 3.1 schema plus its spec checks)", async () => {
    expect(doc.openapi).toBe("3.1.0");
    await SwaggerParser.validate(structuredClone(doc) as unknown as OpenAPIV3_1.Document);
  });

  test("openapi.json on disk is the generated document", async () => {
    const file = Bun.file(new URL("../openapi.json", import.meta.url));
    expect(await file.exists()).toBe(true);
    expect(await file.text()).toBe(`${JSON.stringify(doc, null, 2)}\n`);
  });

  test("serves at api.sagitta.broker", () => {
    expect(doc.servers).toEqual([{ url: DEFAULT_SERVER }]);
    expect(DEFAULT_SERVER).toBe("https://api.sagitta.broker");
  });

  test("one operation per route the document lists, unique operationIds; hidden routes and the agents' board view left out", () => {
    const ids = ops().map(([, , op]) => op.operationId);
    const all = Object.entries(routes) as [string, Route][];
    expect(ids.length).toBe(all.filter(([, r]) => !r.hidden).length);
    expect(new Set(ids).size).toBe(ids.length);
    for (const [id, route] of all) {
      const op = (doc.paths[route.path] as Record<string, Op> | undefined)?.[route.method];
      expect(op?.operationId, `${route.method} ${route.path}`).toBe(route.hidden ? undefined : id);
    }
    // a tag group lists only when a route the document lists names it: the v4 provers' group is gone with its routes
    expect((doc.tags as { name: string }[]).map((t) => t.name)).toEqual(["history", "read", "tokens", "arena", "tools"]);
    // the trading API and the free keys are public (owner, 2026-11-09); the board view feeds only the /arena page, which
    // is reachable by URL alone, so the document describes the other five views
    const arena = (doc.paths["/api/arena"] as Record<string, Op>).get!;
    const json = (arena.responses!["200"] as OpenAPIV3_1.ResponseObject).content!["application/json"]!;
    expect((json.schema as { anyOf: unknown[] }).anyOf).toHaveLength(5);
    expect(Object.keys(json.examples ?? {}).sort()).toEqual(["keeper", "list", "pools", "seed", "who"]);
    expect(JSON.stringify(doc.components.schemas)).not.toContain('"ArenaBoard"');
    expect(JSON.stringify(arena)).not.toMatch(/standings/i);
  });

  test("keeps the documented paths, with the renames, drops and hidden routes", () => {
    const paths = new Set(Object.keys(doc.paths));
    const kept = ["/api", "/api/markets", "/api/feed", "/api/winners", "/api/leaders", "/api/ref", "/api/price", "/api/readings", "/api/og", "/api/page", "/api/deployment"];
    for (const p of kept) expect(paths.has(p), p).toBe(true);
    for (const p of ["/tokenlist.json", "/api/session", "/api/portfolio", "/api/arena", "/api/keys", "/api/keys/challenge"]) expect(paths.has(p), p).toBe(true);
    // hidden on Elysium (docs/decisions.md, "Hidden routes"): routes no Elysium market uses (the coin search and runners,
    // which answer 400; pool volume and APR; v4 proofs) and the ones the box never mounts (404)
    const hidden = ["/api/search", "/api/runners", "/api/poolvol", "/api/poolapr", "/api/proofs-due", "/api/prove", "/api/asset", "/api/meta", "/api/img", "/api/icon"];
    for (const p of hidden) expect(paths.has(p), p).toBe(false);
    expect((Object.values(routes) as Route[]).filter((r) => r.hidden).map((r): string => r.path).sort()).toEqual([...hidden].sort());
    // dropped: the box's RPC and the vanity salts (docs/port-map.md); the vaults (dnfeed, dnzap), Swap, companions
    // (pumps), Stars War and NGU (owner, 2026-11-09: mission creep; docs/decisions.md)
    const dropped = ["/api/raypool", "/api/dflow", "/api/backed", "/api/launch", "/api/rpc", "/api/vanity"];
    dropped.push("/api/dnfeed", "/api/dnzap", "/api/swap", "/api/legs", "/api/pumps", "/api/companions", "/api/war", "/api/warbot");
    dropped.push("/api/ngu-history", "/api/ngu-buys", "/api/ngu-clanker", "/api/ngu-cranker");
    for (const p of dropped) expect(paths.has(p), p).toBe(false);
  });

  test("its words send no reader to a hidden route, and promise no refund for a lost reading: a relayed round is never lost", () => {
    const words = JSON.stringify(doc);
    // the introduction, the summaries, the descriptions and the examples alike (docs/decisions.md, "Hidden routes")
    for (const path of (Object.values(routes) as Route[]).filter((r) => r.hidden).map((r): string => r.path)) {
      expect(new RegExp(`${path.replace(/\//g, "\\/")}(?![\\w-])`).test(words), path).toBe(false);
    }
    expect(words).not.toMatch(/refunded if that reading is lost|refunds if that reading is lost|If that reading never comes|retire, prove\)/);
    expect(String((doc.info as { description?: unknown }).description)).toContain("A relayed round is never lost");
  });

  test("every $ref resolves to a component", () => {
    const refs = new Set<string>();
    JSON.stringify(doc, (k, v) => (k === "$ref" && typeof v === "string" && refs.add(v), v));
    expect(refs.size).toBeGreaterThan(20);
    for (const ref of refs) {
      const m = /^#\/components\/(schemas|responses|headers)\/(.+)$/.exec(ref);
      expect(m, ref).not.toBeNull();
      expect((doc.components as Record<string, Record<string, unknown>>)[m![1]!]![m![2]!], ref).toBeDefined();
    }
  });

  test("objects stay open for additive changes, and carry no zod noise", () => {
    const text = JSON.stringify(doc);
    expect(text).not.toContain('"additionalProperties":false');
    expect(text).not.toContain("9007199254740991");
    expect(text).not.toContain("$defs");
    expect(text).not.toContain('"$schema"');
  });

  test("every operation answers 200 with content, and every error with { error } (a 429 with the limit's body)", () => {
    const resolve = (r: OpenAPIV3_1.ResponseObject | OpenAPIV3_1.ReferenceObject) =>
      "$ref" in r ? ((doc.components as unknown as { responses: Record<string, OpenAPIV3_1.ResponseObject> }).responses[r.$ref.split("/").pop()!] as OpenAPIV3_1.ResponseObject) : r;
    for (const [path, method, op] of ops()) {
      const responses = (op.responses ?? {}) as Record<string, OpenAPIV3_1.ResponseObject | OpenAPIV3_1.ReferenceObject>;
      expect(Object.keys(resolve(responses[200]!).content ?? {}).length, `${method} ${path}`).toBeGreaterThan(0);
      for (const [status, r] of Object.entries(responses)) {
        if (status === "200") continue;
        const want = status === "429" ? "#/components/schemas/RateLimited" : "#/components/schemas/ErrorBody";
        expect(resolve(r).content?.["application/json"]?.schema, `${method} ${path} ${status}`).toEqual({ $ref: want });
      }
    }
  });

  test("limits: every counted operation lists 429, the uncacheable ones the RateLimit headers; the exempt ones and the key endpoints read no key", () => {
    const exempt: string[] = [];
    for (const [path, method, op] of ops()) {
      const o = op as Op & Record<string, unknown>;
      const responses = (op.responses ?? {}) as Record<string, OpenAPIV3_1.ResponseObject>;
      if (o["x-rate-limit"] === "exempt") {
        exempt.push(`${method.toUpperCase()} ${path}`);
        expect(o.security, path).toEqual([]);
        expect(responses["429"], path).toBeUndefined();
        continue;
      }
      expect(responses["429"], `${method} ${path}`).toBeDefined();
      const cache = o["x-cache-control"] as string | Record<string, string>;
      const unshared = (typeof cache === "string" ? [cache] : Object.values(cache)).some((c) => /no-store|private/.test(c));
      expect(Object.keys(responses["200"]?.headers ?? {}), `${method} ${path}`).toEqual(unshared ? ["RateLimit-Limit", "RateLimit-Remaining", "RateLimit-Reset", "RateLimit-Policy"] : []);
      if (path.startsWith("/api/keys")) {
        expect(o["x-rate-limit"], path).toBe("external");
        expect(o.security, path).toEqual([]);
      } else if (path === "/api/session") {
        // its own per-IP budget; it reads no key and no site token
        expect(o["x-rate-limit"], path).toBe("session");
        expect(o.security, path).toEqual([]);
        expect(responses["401"], path).toBeUndefined();
      } else {
        expect(o["x-rate-limit"], path).toBe("tiered");
        expect(responses["401"], `${method} ${path}`).toBeDefined();
      }
    }
    expect(exempt.sort()).toEqual(["GET /api", "GET /api/og", "GET /api/page"]);
    expect(doc.security).toEqual([{}, { apiKey: [] }, { apiKeyHeader: [] }, { siteToken: [] }]);
    expect(doc.components.securitySchemes.apiKey).toMatchObject({ type: "http", scheme: "bearer" });
    expect(doc.components.securitySchemes.apiKeyHeader).toMatchObject({ type: "apiKey", in: "header", name: "X-Api-Key" });
    expect(doc.components.securitySchemes.siteToken).toMatchObject({ type: "apiKey", in: "header", name: "X-Sagitta-Site" });
  });

  test("every operation names its tag and its cache policy, and none is marked not live", () => {
    const tags = new Set((doc.tags as { name: string }[]).map((t) => t.name));
    for (const [path, method, op] of ops()) {
      const o = op as Op & Record<string, unknown>;
      expect(o.tags?.length, `${method} ${path}`).toBeGreaterThan(0);
      for (const t of o.tags ?? []) expect(tags.has(t), t).toBe(true);
      expect(o["x-sagitta-live"], `${method} ${path}`).toBeUndefined();
      expect(o.description ?? "", `${method} ${path}`).not.toMatch(/not live/i);
      expect(o["x-cache-control"], `${method} ${path}`).toBeDefined();
    }
  });

  test("every example validates against its operation's schema (Ajv, JSON Schema 2020-12)", () => {
    const ajv = new Ajv2020({ strict: false, allErrors: true, validateFormats: false });
    ajv.addSchema({ $id: "urn:sagitta:openapi", components: doc.components } as object);
    let checked = 0;
    const check = (schema: unknown, examples: Record<string, { value: unknown }> | undefined, where: string) => {
      if (!examples) return;
      const validate = ajv.compile({ $id: `urn:sagitta:check:${checked}`, ...rebase(schema) } as object);
      for (const [name, ex] of Object.entries(examples)) {
        const ok = validate(ex.value);
        expect(ok, `${where} ${name}: ${ajv.errorsText(validate.errors)}`).toBe(true);
        checked++;
      }
    };
    for (const [path, method, op] of ops()) {
      const json = (op.requestBody as OpenAPIV3_1.RequestBodyObject | undefined)?.content?.["application/json"];
      check(json?.schema, json?.examples as never, `${method} ${path} request`);
      const ok = (op.responses?.["200"] as OpenAPIV3_1.ResponseObject | undefined)?.content?.["application/json"];
      check(ok?.schema, ok?.examples as never, `${method} ${path} response`);
    }
    expect(checked).toBeGreaterThan(20);
  });
});

describe("the /api page", () => {
  test("loads the spec into a pinned Swagger UI, on the brand's indigo", () => {
    const html = swaggerHtml();
    expect(html.startsWith("<!doctype html>")).toBe(true);
    expect(html).toContain('url:"/api?spec=1"');
    expect(html).toContain(`${SWAGGER_UI}/swagger-ui-bundle.min.js`);
    expect(SWAGGER_UI).toMatch(/\/swagger-ui\/\d+\.\d+\.\d+$/);
    expect(html).toContain(color.base);
    expect(html).toContain('href="https://docs.sagitta.broker/agents/"');
    expect(html).toContain('href="https://sagitta.broker/cli/README.md"');
  });
  test("escapes what it is given", () => {
    const html = swaggerHtml({ specUrl: "/x</script><b>", site: 'https://e.test/"><b>' });
    expect(html).not.toContain("</script><b>");
    expect(html).not.toContain('"><b>');
  });
});

/** Point #/components refs at the document registered under urn:sagitta:openapi. */
function rebase(schema: unknown): Record<string, unknown> {
  return JSON.parse(JSON.stringify(schema ?? {}), (k, v) => (k === "$ref" && typeof v === "string" && v.startsWith("#/components/") ? `urn:sagitta:openapi${v}` : v));
}
