// The OpenAPI document, generated from the zod schemas.
// OpenAPI 3.1, whose Schema Object is JSON Schema 2020-12, so zod's own toJSONSchema converts every schema with no
// extra dependency. Every exported schema becomes a named component; refs point at #/components/schemas/<Name>.
// Platform-free: buildOpenApi() returns a plain object; scripts/write-openapi.ts writes it to openapi.json.
import { z } from "zod";
import { color } from "@sagitta/tokens";
import * as primitives from "./primitives";
import * as tx from "./tx";
import * as market from "./market";
import * as prove from "./prove";
import * as portfolio from "./portfolio";
import * as feed from "./feed";
import * as winners from "./winners";
import * as leaders from "./leaders";
import * as reads from "./reads";
import * as tokens from "./tokens";
import * as misc from "./misc";
import * as arena from "./arena";
import * as keys from "./keys";
import { routes, TAGS, type Media, type Route, type RouteId, type Tag } from "./routes";
import { EXAMPLES, type Example } from "./examples";

export { EXAMPLES, type Example };
export const DEFAULT_SERVER = "https://api.sagitta.broker";
export const API_VERSION = "1";

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
type JsonObject = { [k: string]: Json };
export type OpenApiDocument = JsonObject & {
  openapi: "3.1.0";
  paths: JsonObject;
  components: { schemas: JsonObject; securitySchemes: JsonObject; responses: JsonObject; headers: JsonObject };
};

const DESCRIPTION = [
  "The public interface to Sagitta: ±100× UP and DOWN markets on Elysium, settled in native HYPE.",
  "",
  "**Three kinds of market**, all at a fixed 100× with no cap, and all open from the moment they list. A **stock market** (`kind: stock`) trades one tokenized stock or ETF from xStocks, Ondo or Backpack, priced per raw unit from the token's own market: Jupiter's price at a stated Solana block. A **crypto market** (`kind: feed`) trades one of Chainlink's feeds on Solana (BTC, SOL, JUP and others), its rounds copied as they are. Either way the price arrives as a round of the market's relayed feed, signed by Sagitta's price signers and posted on chain (`badge: relayed`), and `GET /api/readings` lists every round with its signers and the transaction that posted it. A ticket fills at the first round observed more than 60 s after it was committed; `reading` says what a market's queue is waiting for. A **memecoin market** (`category: memecoin`) trades a coin from one of three launchpads, its origin chain in `origin`: a Pump.fun coin on Solana or a Pons coin on Robinhood Chain is a relayed feed (`kind: feed`, `feed_class: pool`) whose rounds are the mean of three marks 5 s apart of its pool's history on its origin chain, and a ticket fills at the first round on the 5 s grid more than 15 s after it; a Montra coin on Elysium is a v4 market (`kind: pool`, `venue: uniswap-v4`) on proven readings of its own pool, and a ticket fills at the reading of the second after it. A memecoin's prices are per whole coin in its own quote: SOL, ETH or HYPE. `mint_open` says whether a market accepts new buys; selling always works.",
  "",
  "**Nothing here holds a key.** Endpoints that trade answer with a transaction for you to sign, `{ tx: { to, data, value, chainId }, summary }`, and you submit it yourself: `POST /api/arena` builds trades, upkeep and listings. The command-line clients at `/cli/sagitta.mjs` and `/cli/nash.mjs` build and check their own (docs: /agents/). Every buy or sell is a ticket priced at NAV by the first reading after it is committed, with a 4% fee each way. A relayed round is never lost: if none comes for 7 days the market freezes, and a waiting buy comes back whole while a waiting sell is paid at the frozen price less the fee. A read may be served from the edge cache, up to 10 to 30 seconds old. Fields ending in `_hype` are HYPE; raw amounts are wei as decimal strings. `sig` holds a transaction hash and `mint` a token address.",
  "",
  "**Listing:** markets open on the feeds the Registry lists: the crypto feeds, and each stock token's feed once the token passes the listing floor (a fresh Jupiter price backed by at least $10,000 of liquidity) and the timelock adds it. Several markets can sit on one feed, each with its own pots.",
  "",
  `**Limits.** Every call counts against one budget per ${keys.LIMIT_WINDOW_S} seconds, decided before the call is served: without a key, ${keys.TIER_DEFAULTS.external} calls per IP address; with a free API key, ${keys.TIER_DEFAULTS.key} calls per key; sagitta.broker's own pages have a larger budget sized for the site. Answers that no shared cache keeps carry \`RateLimit-Limit\`, \`RateLimit-Remaining\` and \`RateLimit-Reset\`; a \`429\` adds \`Retry-After\` and names the budget. This page, its spec, \`/health\` and the link-preview routes are never counted.`,
  "",
  "**A free key** takes two calls and a wallet signature: `GET /api/keys/challenge?address=<you>`, sign the `message` with personal_sign, then `POST /api/keys` with `{ address, message, signature }`. The key is shown once; pass it as `Authorization: Bearer <key>` (the Authorize button above) or `X-Api-Key`. Issuing again rotates it, and `DELETE /api/keys` with a fresh signature revokes it.",
].join("\n");

/** Every exported zod schema, by export name; `*Query` objects become parameters instead. */
function componentNames(): Map<z.ZodType, string> {
  const modules = [primitives, tx, market, prove, portfolio, arena, feed, winners, leaders, reads, tokens, misc, keys];
  const ids = new Map<z.ZodType, string>();
  const taken = new Set<string>();
  for (const mod of modules) {
    for (const [name, value] of Object.entries(mod)) {
      if (!(value instanceof z.ZodType) || name.endsWith("Query") || !/^[A-Z]/.test(name)) continue;
      if (ids.has(value)) continue; // an alias of a schema already named
      if (taken.has(name)) throw new Error(`two schemas are exported as ${name}`);
      ids.set(value, name);
      taken.add(name);
    }
  }
  return ids;
}

/** A metadata registry that adds component ids to whatever the global registry holds (descriptions, examples). */
function componentRegistry(ids: Map<z.ZodType, string>) {
  const reg = z.registry<Record<string, unknown>>();
  const get = (schema: z.core.$ZodType) => {
    const base = z.globalRegistry.get(schema);
    const id = ids.get(schema as z.ZodType);
    return id ? { ...base, id } : base;
  };
  return Object.assign(reg, { get, has: (schema: z.core.$ZodType) => ids.has(schema as z.ZodType) || z.globalRegistry.has(schema) });
}

const SAFE = Number.MAX_SAFE_INTEGER;

function walk(node: Json, visit: (o: JsonObject) => void): void {
  if (Array.isArray(node)) for (const x of node) walk(x, visit);
  else if (node && typeof node === "object") {
    visit(node);
    for (const v of Object.values(node)) walk(v, visit);
  }
}

class Converter {
  readonly schemas: JsonObject = {};
  private readonly reg;
  constructor(ids: Map<z.ZodType, string>) {
    this.reg = componentRegistry(ids);
  }

  /** One schema as an OpenAPI Schema Object; named schemas it uses are hoisted into components. */
  convert(schema: z.ZodType, io: "input" | "output"): JsonObject {
    const out = z.toJSONSchema(schema, {
      target: "draft-2020-12",
      io,
      metadata: this.reg,
      override: ({ jsonSchema }) => {
        const js = jsonSchema as Record<string, unknown>;
        // Responses may gain fields (additive changes): don't promise closed objects.
        if (js.additionalProperties === false) delete js.additionalProperties;
        // zod bounds every int to the safe range; that is noise in a document.
        if (js.minimum === -SAFE) delete js.minimum;
        if (js.maximum === SAFE) delete js.maximum;
      },
    }) as unknown as JsonObject;
    const defs = (out.$defs ?? {}) as JsonObject;
    delete out.$defs;
    delete out.$schema;
    walk(out, rewrite);
    for (const [name, def] of Object.entries(defs)) {
      walk(def, rewrite);
      const prev = this.schemas[name];
      if (prev !== undefined && JSON.stringify(prev) !== JSON.stringify(def)) {
        throw new Error(`component ${name} converts differently as ${io}; give the ${io} form its own export`);
      }
      this.schemas[name] = def;
    }
    return out;
  }
}

function rewrite(o: JsonObject) {
  const ref = o.$ref;
  if (typeof ref === "string" && ref.startsWith("#/$defs/")) o.$ref = `#/components/schemas/${ref.slice("#/$defs/".length)}`;
}

const MEDIA_SCHEMA: Record<Exclude<Media, "application/json">, JsonObject> = {
  "image/png": { type: "string", contentMediaType: "image/png" },
  "text/html": { type: "string", contentMediaType: "text/html" },
};

function exampleMap(examples: Readonly<Record<string, Example>> | undefined, leaveOut: ReadonlySet<string> = new Set()): JsonObject | undefined {
  if (!examples) return undefined;
  const out: JsonObject = {};
  for (const [name, ex] of Object.entries(examples)) {
    if (leaveOut.has(name)) continue;
    out[name] = { ...(ex.summary ? { summary: ex.summary } : {}), value: ex.value as Json };
  }
  return out;
}

const ref = (kind: "schemas" | "responses" | "headers", name: string): JsonObject => ({ $ref: `#/components/${kind}/${name}` });

/** The RateLimit-* headers every counted answer carries, as references. */
const limitHeaders = (): JsonObject => Object.fromEntries(keys.RATE_LIMIT_HEADERS.map((h) => [h, ref("headers", h)]));

/** Response headers, schemas and responses the limits add to the document. */
function limitComponents(): { headers: JsonObject; responses: JsonObject; securitySchemes: JsonObject } {
  const headers: JsonObject = {
    "RateLimit-Limit": { description: "Calls allowed in this window for the budget the call counted against", schema: { type: "integer" } },
    "RateLimit-Remaining": { description: "Calls left in this window", schema: { type: "integer" } },
    "RateLimit-Reset": { description: "Seconds until the window resets", schema: { type: "integer" } },
    "RateLimit-Policy": { description: `The budget as \`<calls>;w=<seconds>\`, e.g. \`${keys.TIER_DEFAULTS.external};w=${keys.LIMIT_WINDOW_S}\``, schema: { type: "string" } },
    "Retry-After": { description: "Seconds to wait before trying again", schema: { type: "integer" } },
  };
  const responses: JsonObject = {
    RateLimited: {
      description: "Over the budget this call counted against. The body names the budget and where to get a free key",
      headers: { ...limitHeaders(), "Retry-After": ref("headers", "Retry-After") },
      content: { "application/json": { schema: ref("schemas", "RateLimited") } },
    },
    BadKey: {
      description: "{ error }: the API key sent is not valid (unknown, revoked or replaced by a newer one). It is never ignored: send a valid key, or none",
      content: { "application/json": { schema: ref("schemas", "ErrorBody") } },
    },
  };
  const securitySchemes: JsonObject = {
    apiKey: { type: "http", scheme: "bearer", description: `A free key from POST /api/keys (\`${keys.API_KEY_PREFIX}…\`): ${keys.TIER_DEFAULTS.key} calls per ${keys.LIMIT_WINDOW_S} s instead of ${keys.TIER_DEFAULTS.external}` },
    apiKeyHeader: { type: "apiKey", in: "header", name: "X-Api-Key", description: "The same key in its own header" },
    siteToken: {
      type: "apiKey",
      in: "header",
      name: keys.SITE_HEADER,
      description: `sagitta.broker's own pages only: a site token from POST /api/session, which takes a Cloudflare Turnstile token from the site's pages. ${keys.TIER_DEFAULTS.site} calls per ${keys.LIMIT_WINDOW_S} s per token, at most ${keys.SITE_DEFAULTS.perIp} per IP address across tokens, from the address that got it. An answer to a call whose token is no longer valid carries \`${keys.SITE_HEADER}: ${keys.SITE_REFRESH}\` and counts the call as one without a key`,
    },
  };
  return { headers, responses, securitySchemes };
}

function operation(id: RouteId, route: Route, conv: Converter, errorRef: Json): JsonObject {
  const ex = EXAMPLES[id];
  const op: JsonObject = {
    operationId: id,
    tags: [...route.tags],
    summary: route.summary,
  };
  if (route.description) op.description = route.description;
  if (route.query) {
    const js = conv.convert(route.query, "input");
    const required = new Set((js.required as string[] | undefined) ?? []);
    op.parameters = Object.entries((js.properties ?? {}) as JsonObject).map(([name, prop]) => {
      const { description, ...schema } = prop as JsonObject;
      return { name, in: "query", required: required.has(name), ...(description ? { description } : {}), schema };
    });
  }
  if (route.body) {
    const content: JsonObject = { schema: conv.convert(route.body, "input") };
    const examples = exampleMap(ex?.request);
    if (examples) content.examples = examples;
    op.requestBody = { required: true, content: { "application/json": content } };
  }
  const media = route.ok.media ?? "application/json";
  const okContent: JsonObject = {};
  // a view the route serves but the document leaves out (the agents' board behind the hidden /arena page)
  const hiddenViews = new Set(route.ok.hiddenViews ?? []);
  for (const m of [media, ...(route.ok.alt ?? [])]) {
    const entry: JsonObject = {};
    if (m === "application/json") {
      // views: open objects with overlapping keys, so anyOf (an answer may match more than one), never oneOf
      entry.schema = route.ok.views
        ? { anyOf: Object.entries(route.ok.views).filter(([v]) => !hiddenViews.has(v)).map(([, s]) => conv.convert(s, "output")) }
        : route.ok.schema
          ? conv.convert(route.ok.schema, "output")
          : { type: "object", description: "This OpenAPI document" };
      const examples = exampleMap(ex?.response, hiddenViews);
      if (examples) entry.examples = examples;
    } else entry.schema = MEDIA_SCHEMA[m];
    okContent[m] = entry;
  }
  const exempt = keys.isLimitExempt(route.method, route.path);
  const keyRoute = keys.isKeyPath(route.path);
  const sessionRoute = keys.isSessionPath(route.path);
  const ok: JsonObject = { description: route.ok.description, content: okContent };
  // the count goes only on answers no shared cache keeps (the edge would replay one caller's count to everyone)
  const unshared = (typeof route.cache === "string" ? [route.cache] : Object.values(route.cache)).some((c) => /no-store|private/.test(c));
  if (!exempt && unshared) ok.headers = limitHeaders();
  const responses: JsonObject = { "200": ok };
  for (const [status, description] of Object.entries(route.errors ?? {})) {
    responses[status] =
      status === "429"
        ? { description: `{ error }: ${description}`, headers: { ...limitHeaders(), "Retry-After": ref("headers", "Retry-After") }, content: { "application/json": { schema: ref("schemas", "RateLimited") } } }
        : { description: `{ error }: ${description}`, content: { "application/json": { schema: errorRef } } };
  }
  if (!exempt) {
    responses["429"] ??= ref("responses", "RateLimited");
    if (!keyRoute && !sessionRoute) responses["401"] ??= ref("responses", "BadKey");
  }
  op.responses = responses;
  // exempt routes and the key and session endpoints never read a key or a site token; every other route takes one,
  // optionally (the document's default)
  if (exempt || keyRoute || sessionRoute) op.security = [];
  op["x-rate-limit"] = exempt ? "exempt" : keyRoute ? "external" : sessionRoute ? "session" : "tiered";
  op["x-cache-control"] = route.cache as Json;
  return op;
}

/** Swagger UI, pinned, from cdnjs. */
export const SWAGGER_UI = "https://cdnjs.cloudflare.com/ajax/libs/swagger-ui/5.17.14";

export interface SwaggerHtmlOptions {
  /** Where the page fetches the document (default /api?spec=1, on the API host). */
  readonly specUrl?: string;
  /** The site, for the pitch's links (default https://sagitta.broker). */
  readonly site?: string;
  /** The docs site (default https://docs.sagitta.broker). */
  readonly docs?: string;
}

const attr = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");

/** The GET /api page. Dark only, in the brand's indigo and copper. */
export function swaggerHtml(options: SwaggerHtmlOptions = {}): string {
  const spec = JSON.stringify(options.specUrl ?? "/api?spec=1").replace(/</g, "\\u003c");
  const site = attr(options.site ?? "https://sagitta.broker");
  const docs = attr(options.docs ?? "https://docs.sagitta.broker");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Sagitta API</title><link rel="icon" href="${site}/favicon.svg">
<link rel="stylesheet" href="${SWAGGER_UI}/swagger-ui.min.css">
<style>body{margin:0;background:${color.base}}.swagger-ui .topbar{display:none}.swagger-ui{filter:invert(.92) hue-rotate(180deg)}.swagger-ui img,.swagger-ui .microlight{filter:invert(1) hue-rotate(180deg)}
.pitch{font:15px/1.5 system-ui,sans-serif;color:${color.textPrimary};padding:18px 24px 0;max-width:72ch}.pitch a{color:${color.accent}}</style></head>
<body><p class="pitch">Take aim at <b>100×</b>. Every number on sagitta.broker can be read here as plain JSON, and anything that trades comes back for your own key to sign. For agents: <a href="${docs}/agents/">docs/agents</a> · <a href="${site}/cli/README.md">/cli/README.md</a> · <a href="${docs}/api/">docs</a></p>
<div id="ui"></div>
<script src="${SWAGGER_UI}/swagger-ui-bundle.min.js" crossorigin></script>
<script>window.ui=SwaggerUIBundle({url:${spec},dom_id:"#ui",deepLinking:true,tryItOutEnabled:true,defaultModelsExpandDepth:-1})</script></body></html>`;
}

export interface BuildOptions {
  /** Server URL in the document (default https://api.sagitta.broker). */
  readonly server?: string;
}

/** The whole OpenAPI 3.1 document, the same object GET /api?spec=1 serves. */
export function buildOpenApi(options: BuildOptions = {}): OpenApiDocument {
  const conv = new Converter(componentNames());
  const errorRef = conv.convert(primitives.ErrorBody, "output");
  conv.convert(keys.RateLimited, "output"); // components.responses.RateLimited points at it
  const paths: JsonObject = {};
  for (const [id, route] of Object.entries(routes) as [RouteId, Route][]) {
    // a route the site serves but the document leaves out
    if (route.hidden) continue;
    const item = (paths[route.path] ??= {}) as JsonObject;
    if (item[route.method]) throw new Error(`${route.method.toUpperCase()} ${route.path} is defined twice`);
    item[route.method] = operation(id, route, conv, errorRef);
  }
  const schemas: JsonObject = {};
  for (const name of Object.keys(conv.schemas).sort()) schemas[name] = conv.schemas[name] as Json;
  const parts = limitComponents();
  return {
    openapi: "3.1.0",
    info: {
      title: "Sagitta API",
      version: API_VERSION,
      summary: "±100× UP and DOWN markets on Elysium, settled in HYPE",
      description: DESCRIPTION,
    },
    servers: [{ url: options.server ?? DEFAULT_SERVER }],
    // the groups the listed operations name: a group whose every route is hidden is left out
    tags: Object.entries(TAGS)
      .filter(([name]) => (Object.values(routes) as Route[]).some((r) => !r.hidden && r.tags.includes(name as Tag)))
      .map(([name, description]) => ({ name, description })),
    // a key is optional everywhere: {} is "no key"; a site token is the site's own pages'
    security: [{}, { apiKey: [] }, { apiKeyHeader: [] }, { siteToken: [] }],
    paths,
    components: { schemas, securitySchemes: parts.securitySchemes, responses: parts.responses, headers: parts.headers },
  };
}
