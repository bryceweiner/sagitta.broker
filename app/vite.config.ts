import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig, loadEnv, type Plugin } from "vite";
import {
  API_OVERRIDE_ENV,
  buildMode,
  CHAIN_RPC_OVERRIDE_ENV,
  contentSecurityPolicy,
  cspMeta,
  headersFile,
  headersForAll,
  MAINNET_RECORD_PATH,
  mainnetRecordProblems,
  MOCK_DIR,
  MOCK_HOUSE_ENV,
  mockHouseRecord,
  NETWORK_RPCS,
  PENDING_MAINNET_ENV,
  PREVIEW_META,
  PRODUCTION_API,
  PRODUCTION_DIR,
  ROBOTS_TXT,
  STAGING_API,
  STAGING_DIR,
  STAGING_RECORD_PATH,
  STAGING_REDIRECTS,
  stagingIndexHtml,
  TURNSTILE_HEAD,
  turnstileSiteKey,
} from "./scripts/build-mode.ts";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const NETWORK = fileURLToPath(new URL("./src/network.ts", import.meta.url));
const NETWORK_STAGING = fileURLToPath(new URL("./src/network.staging.ts", import.meta.url));
const MOCK = fileURLToPath(new URL("./src/data/mock/index.ts", import.meta.url));
const MOCK_OFF = fileURLToPath(new URL("./src/data/mock-off.ts", import.meta.url));

/**
 * Every build but the mock board's (`--mode mock`): ./src/data/mock resolves to ./src/data/mock-off.ts, so the
 * simulation, its universe and its banner never reach the bundle. Only the mock module's own files may import it whole.
 */
function noMock(): Plugin {
  return {
    name: "sagitta-no-mock",
    enforce: "pre",
    async resolveId(source, importer, options) {
      if (!importer || !/(?:^|\/)mock(?:\/index(?:\.ts)?)?$/.test(source)) return null;
      const r = await this.resolve(source, importer, { ...options, skipSelf: true });
      return r && r.id === MOCK ? MOCK_OFF : null;
    },
  };
}

/**
 * Every build that reads the API (all but the mock board's): Turnstile's host connected and its script fetched from
 * index.html's head, alongside the bundle, so the site token the first polls wait for isn't held up by the bundle.
 */
function turnstilePreload(): Plugin {
  return {
    name: "sagitta-turnstile-preload",
    transformIndexHtml(html) {
      return html.replace(/(\s*)<title>/, `$1${TURNSTILE_HEAD}$1<title>`);
    },
  };
}

/**
 * The staging build (`vite build --mode staging`): ./src/network.ts resolves to ./src/network.staging.ts (the testnet
 * and the staging record), index.html says noindex, names the staging API (which the Pages Function reads) and its
 * preview points at staging.sagitta.broker, and the output gains robots.txt, a noindex `_headers` and `_redirects` to the
 * staging API. scripts/check-build.ts checks all of it after the build.
 */
function stagingBuild(): Plugin {
  let outDir = STAGING_DIR;
  return {
    name: "sagitta-staging",
    enforce: "pre",
    configResolved(c) {
      outDir = c.build.outDir.startsWith("/") ? c.build.outDir : `${c.root}/${c.build.outDir}`;
    },
    async resolveId(source, importer, options) {
      if (!importer || !/(?:^|\/)network(?:\.ts)?$/.test(source)) return null;
      const r = await this.resolve(source, importer, { ...options, skipSelf: true });
      return r && r.id === NETWORK && importer !== NETWORK_STAGING ? NETWORK_STAGING : null;
    },
    transformIndexHtml(html) {
      return stagingIndexHtml(html);
    },
    // after Vite has copied public/ (whose _redirects names the production API); securityHeaders writes _headers
    async writeBundle() {
      await writeFile(`${outDir}/robots.txt`, ROBOTS_TXT);
      await writeFile(`${outDir}/_redirects`, STAGING_REDIRECTS);
    },
  };
}

/**
 * Every build that reads the API (production and staging): the site's Content-Security-Policy for this build's API and
 * chain endpoints, with frame-ancestors 'none' and its companion headers, in Cloudflare Pages' `_headers` (staging adds
 * its noindex), and the same policy in the shell's head, where the Pages Function reads it for the routes it serves
 * (Pages applies `_headers` to static files only). scripts/check-build.ts checks both.
 */
function securityHeaders(policy: string, o: { noindex: boolean }): Plugin {
  let outDir = PRODUCTION_DIR;
  return {
    name: "sagitta-security-headers",
    configResolved(c) {
      outDir = c.build.outDir.startsWith("/") ? c.build.outDir : `${c.root}/${c.build.outDir}`;
    },
    transformIndexHtml(html) {
      return html.replace(/(\s*)<title>/, `$1${cspMeta(policy)}$1<title>`);
    },
    async writeBundle() {
      await writeFile(`${outDir}/_headers`, headersFile(policy, o));
    },
  };
}

/**
 * `vite preview` of a deployed build sends its `_headers` rule for every path on every response, as Cloudflare Pages
 * does, so a local preview and the e2e suite (whose live project previews dist-e2e/) run under the build's own policy.
 * A build without `_headers` (the mock board's) is previewed as it is.
 */
function pagesHeaders(): Plugin {
  return {
    name: "sagitta-preview-headers",
    async configurePreviewServer(server) {
      const out = server.config.build.outDir;
      const dir = out.startsWith("/") ? out : `${server.config.root}/${out}`;
      const file = await readFile(`${dir}/_headers`, "utf8").catch(() => null);
      const headers = file === null ? null : headersForAll(file);
      if (!headers) return;
      server.middlewares.use((_req, res, next) => {
        for (const [k, v] of headers) res.setHeader(k, v);
        next();
      });
    },
  };
}

/**
 * A production build made with SAGITTA_ALLOW_PENDING_MAINNET=1 while the mainnet record is incomplete: every page's head
 * carries PREVIEW_META, which scripts/check-build.ts refuses, so such a build can be previewed but never shipped.
 */
function previewMark(): Plugin {
  return {
    name: "sagitta-preview-mark",
    transformIndexHtml(html) {
      return html.replace(/(\s*)<title>/, `$1${PREVIEW_META}$1<title>`);
    },
  };
}

/** Why the mainnet record cannot ship in a production build ([] when it can). Read as JSON: see the staging check below. */
async function mainnetRecord(): Promise<string[]> {
  let text: string;
  try {
    text = await readFile(`${repoRoot}${MAINNET_RECORD_PATH}`, "utf8");
  } catch {
    return ["the file is missing"];
  }
  try {
    return mainnetRecordProblems(JSON.parse(text));
  } catch {
    return ["the file is not JSON"];
  }
}

export default defineConfig(async ({ command, mode }) => {
  const staging = buildMode(mode) === "staging";
  const mock = buildMode(mode) === "mock";
  // A production build reads the production API and mainnet's public endpoints, always: SAGITTA_API and
  // SAGITTA_CHAIN_RPC are for the staging, mock and dev builds (the e2e suite's staging build points both at its
  // fixture). check-build.ts then checks the endpoints the bundle names.
  if (command === "build" && !staging && !mock && process.env[API_OVERRIDE_ENV] !== undefined) {
    throw new Error(`a production build reads ${PRODUCTION_API}: unset ${API_OVERRIDE_ENV} (it is for --mode staging, --mode mock and the dev server)`);
  }
  if (command === "build" && !staging && !mock && process.env[CHAIN_RPC_OVERRIDE_ENV] !== undefined) {
    throw new Error(`a production build reads mainnet's public endpoints: unset ${CHAIN_RPC_OVERRIDE_ENV} (it is for --mode staging, --mode mock and the dev server)`);
  }
  // $SAGITTA is the deployment record's burn block in every build but the mock board's, which may stand one in
  if (!mock && process.env[MOCK_HOUSE_ENV] !== undefined) {
    throw new Error(`${MOCK_HOUSE_ENV} is for --mode mock only: unset it (every other build reads the deployment record's burn block)`);
  }
  const house = mock ? mockHouseRecord(process.env[MOCK_HOUSE_ENV]) : "";
  const chainRpc = (process.env[CHAIN_RPC_OVERRIDE_ENV] ?? "").trim();
  if (chainRpc && !/^https?:\/\/\S+$/.test(chainRpc)) throw new Error(`${CHAIN_RPC_OVERRIDE_ENV} must be an http(s) URL`);
  const override = process.env[API_OVERRIDE_ENV] !== undefined || chainRpc !== "";
  // A production build bundles the mainnet record (src/network.ts): it may only start from a complete one. A local
  // preview may build from a pending record with SAGITTA_ALLOW_PENDING_MAINNET=1, marked so check-build refuses it.
  let preview = false;
  if (command === "build" && !staging && !mock) {
    const problems = await mainnetRecord();
    if (problems.length > 0) {
      const listed = `${problems.slice(0, 6).join("; ")}${problems.length > 6 ? `; and ${problems.length - 6} more` : ""}`;
      if (process.env[PENDING_MAINNET_ENV] !== "1") {
        throw new Error(
          `a production build needs a complete mainnet record in ${MAINNET_RECORD_PATH}: ${listed}. For a local preview only, set ${PENDING_MAINNET_ENV}=1; that build is marked as a preview and check-build refuses to ship it.`,
        );
      }
      preview = true;
      console.warn(`${PENDING_MAINNET_ENV}=1: building a preview from an incomplete mainnet record (${listed}). check-build refuses to ship it.`);
    }
  }
  if (staging) {
    // the staging deploy writes the record; a staging build of a pending one would name no contract. (Vite loads this
    // config under Node, which cannot import the record's .ts module, so the JSON is read as data here.)
    const record = JSON.parse(await readFile(`${repoRoot}${STAGING_RECORD_PATH}`, "utf8")) as { status?: string };
    if (record.status !== "deployed") throw new Error(`the staging build needs ${STAGING_RECORD_PATH} to say deployed`);
  }
  // Only REOWN_* keys are read from the repo's .env, so no other value in it can reach the bundle.
  // A REOWN_PROJECT_ID set in the environment wins, and an empty one turns AppKit off (the e2e build does this).
  const fromFile = loadEnv(mode, repoRoot, "REOWN_");
  const projectId = process.env.REOWN_PROJECT_ID ?? fromFile.REOWN_PROJECT_ID ?? "";
  // Production reads https://api.sagitta.broker and staging https://api-staging.sagitta.broker; SAGITTA_API overrides
  // staging and the dev server (the e2e suite points it at a local fixture). The mock board reads no API.
  const api = (process.env[API_OVERRIDE_ENV] ?? (staging ? STAGING_API : PRODUCTION_API)).replace(/\/$/, "");
  // the policy names this build's own API and chain endpoints (the e2e build's: its fixture)
  const policy = contentSecurityPolicy({ api, rpcs: chainRpc ? [chainRpc] : NETWORK_RPCS[staging ? "staging" : "production"] });
  return {
    plugins: [
      react(),
      ...(mock ? [] : [noMock(), turnstilePreload(), securityHeaders(policy, { noindex: staging }), pagesHeaders()]),
      ...(staging ? [stagingBuild()] : []),
      ...(preview ? [previewMark()] : []),
    ],
    define: {
      __REOWN_PROJECT_ID__: JSON.stringify(projectId),
      __SAGITTA_API__: JSON.stringify(api),
      // empty in every deployed build: the chain is read from the network's public endpoints
      __SAGITTA_CHAIN_RPC__: JSON.stringify(chainRpc),
      // empty in every build but the mock board's with SAGITTA_MOCK_HOUSE: the committed record's burn block is what ships
      __SAGITTA_HOUSE__: JSON.stringify(house),
      // the real widget's key for the deployed builds; Cloudflare's always-pass test key for dev, mock and test builds
      __TURNSTILE_SITE_KEY__: JSON.stringify(turnstileSiteKey(buildMode(mode), command, override)),
    },
    build: {
      outDir: staging ? STAGING_DIR : mock ? MOCK_DIR : PRODUCTION_DIR,
      target: "es2022",
      // AppKit is one lazy chunk of about 1 MB; only builds with a project ID ever load it.
      chunkSizeWarningLimit: 1600,
    },
    server: { port: 5173, strictPort: true },
    preview: { port: 4173, strictPort: true },
  };
});
