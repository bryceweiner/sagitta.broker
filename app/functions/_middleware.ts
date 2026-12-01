// Cloudflare Pages Function, on a market's page (/m/*) and a wallet's (/p/*) only, as public/_routes.json lists: each
// page's own link preview in the shell's head, for every visitor. Every other page is a static file with its preview
// baked in (scripts/static-pages.ts). The work is in ../edge/cards.ts; infra/pages/deploy.sh deploys this directory with
// the build (wrangler compiles functions/ from the directory it runs in, app/).
import { cardsMiddleware } from "../edge/cards";

export const onRequest = cardsMiddleware();
