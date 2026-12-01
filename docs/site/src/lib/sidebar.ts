// The docs sidebar: its groups and the pages in each, in order. astro.config.ts gives it to Starlight, and each page's
// share card names the group it sits in (src/lib/cards.ts).

export interface SidebarGroup {
  readonly label: string;
  readonly items: readonly string[];
}

export const SIDEBAR: readonly SidebarGroup[] = [
  { label: "Start", items: ["start", "start/how-it-works", "start/elysium"] },
  {
    label: "Trading",
    items: [
      "trading/up-and-down",
      "trading/pots",
      "trading/epochs",
      "trading/delayed-nav",
      "trading/fees",
      "trading/refunds",
      "trading/on-the-site",
      "trading/exit-without-the-site",
    ],
  },
  {
    label: "Markets",
    items: [
      "markets",
      "markets/stock-tokens",
      "markets/weekends",
      "markets/chainlink",
      "markets/memecoins",
      "markets/montra",
      "markets/manipulation-cost",
      "markets/sagitta",
    ],
  },
  {
    label: "Oracles",
    items: [
      "oracles",
      "oracles/relayed-prices",
      "oracles/chainlink-rounds",
      "oracles/pool-readings",
      "oracles/price-proofs",
      "oracles/held-pushes",
      "oracles/splits-and-dividends",
    ],
  },
  { label: "Build", items: ["parameters", "contracts", "api", "agents", "sdk", "keepers", "data"] },
  { label: "Project", items: ["security", "brand", "glossary", "changelog", "privacy", "terms"] },
];

/** The sidebar group a page sits in, by its entry id ("trading/fees"), or null (the home page, the 404 page). */
export function sectionOf(id: string): string | null {
  const slug = id.replace(/^\/+|\/+$/g, "");
  return SIDEBAR.find((g) => g.items.includes(slug))?.label ?? null;
}
