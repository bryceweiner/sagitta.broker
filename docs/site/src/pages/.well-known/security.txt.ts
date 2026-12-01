// /.well-known/security.txt for docs.sagitta.broker, stamped with this build's date.
import type { APIRoute } from "astro";
import { securityTxt } from "../../lib/security-txt";

export const prerender = true;

export const GET: APIRoute = () =>
  new Response(securityTxt(new Date()), { headers: { "Content-Type": "text/plain; charset=utf-8" } });
