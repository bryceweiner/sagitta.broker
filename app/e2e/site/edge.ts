// The site rehearsal's stand-in for Cloudflare's edge and the tunnel (scripts/rehearse-site.sh): TLS on 127.0.0.1 with
// a self-signed certificate for sagitta.broker, www and api, and each request on one of those three names forwarded to
// the box over plain HTTP as cloudflared forwards it (infra/box/cloudflared.yml.tmpl): its own Host, and the headers
// the edge adds to every request (CF-Connecting-IP and the rest, so the box sees an outside visitor, never itself).
// Any other name gets the tunnel's catch-all, 404. The box never compresses (the edge does), so the stand-in asks it
// for identity encoding.
//
//   EDGE_PORT=8443 EDGE_BOX=http://127.0.0.1:18787 EDGE_CERT=cert.pem EDGE_KEY=key.pem bun e2e/site/edge.ts
//
// It listens on loopback only and forwards to loopback only.

/** The hostnames the tunnel routes to the production box, every path (infra/box/cloudflared.yml.tmpl). */
export const TUNNEL_HOSTS = ["sagitta.broker", "www.sagitta.broker", "api.sagitta.broker"] as const;
/** The visitor every forwarded request comes from (TEST-NET-3, RFC 5737: never a real address). */
export const VISITOR_IP = "203.0.113.7";

/** The request the box receives for `req` through the tunnel, or null when the tunnel routes its host nowhere. */
export function forwarded(req: Request, box: string, ray: string): Request | null {
  const url = new URL(req.url);
  const host = (req.headers.get("host") ?? url.host).toLowerCase().replace(/:\d+$/, "").replace(/\.$/, "");
  if (!(TUNNEL_HOSTS as readonly string[]).includes(host)) return null;
  const headers = new Headers(req.headers);
  headers.set("host", host);
  // identity, not a dropped header: fetch would otherwise ask for gzip, br and zstd itself
  headers.set("accept-encoding", "identity");
  headers.set("cf-connecting-ip", VISITOR_IP);
  headers.set("x-forwarded-for", VISITOR_IP);
  headers.set("x-forwarded-proto", "https");
  headers.set("cf-ray", ray);
  headers.set("cf-visitor", '{"scheme":"https"}');
  headers.set("cf-ipcountry", "XX");
  headers.set("cdn-loop", "cloudflare");
  const target = new URL(`${url.pathname}${url.search}`, box);
  const body = req.method === "GET" || req.method === "HEAD" ? null : req.body;
  return new Request(target, { method: req.method, headers, body, redirect: "manual" });
}

if (import.meta.main) {
  const port = Number(process.env.EDGE_PORT ?? 8443);
  const box = process.env.EDGE_BOX ?? "http://127.0.0.1:18787";
  const cert = process.env.EDGE_CERT;
  const key = process.env.EDGE_KEY;
  if (!cert || !key) throw new Error("set EDGE_CERT and EDGE_KEY (scripts/rehearse-site.sh makes a self-signed pair)");
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(box)) throw new Error("EDGE_BOX must be http://127.0.0.1:<port>: the stand-in forwards to loopback only");
  let n = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port,
    tls: { cert: Bun.file(cert), key: Bun.file(key) },
    idleTimeout: 120,
    async fetch(req) {
      const ray = `${(++n).toString(16).padStart(16, "0")}-REH`;
      const fwd = forwarded(req, box, ray);
      if (!fwd) return new Response(null, { status: 404 });
      try {
        const res = await fetch(fwd, { redirect: "manual" });
        return new Response(req.method === "HEAD" ? null : res.body, { status: res.status, statusText: res.statusText, headers: res.headers });
      } catch {
        // cloudflared's answer when the origin is down
        return new Response("Bad Gateway", { status: 502, headers: { "content-type": "text/plain; charset=utf-8" } });
      }
    },
  });
  console.log(`edge: https://127.0.0.1:${server.port} for ${TUNNEL_HOSTS.join(", ")}, forwarding to ${box}`);
}
