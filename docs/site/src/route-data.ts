// Starlight route middleware: gives each page its own share card (src/lib/cards.ts) in place of any site-wide one.
import { defineRouteMiddleware } from "@astrojs/starlight/route-data";
import { cardHead } from "./lib/cards";

export const onRequest = defineRouteMiddleware((context) => {
  const route = context.locals.starlightRoute;
  const card = new Set(["og:image", "og:image:width", "og:image:height", "og:image:alt", "twitter:image", "twitter:image:alt"]);
  route.head = [...route.head.filter((t) => !card.has(t.attrs?.property as string) && !card.has(t.attrs?.name as string)), ...cardHead(route.id, route.entry.data.title)];
});
