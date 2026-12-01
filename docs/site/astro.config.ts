// docs.sagitta.broker: Astro Starlight, built to static files for Cloudflare Pages (project sagitta-ely-docs,
// root directory docs/site). See README.md for the build settings.
import starlight from "@astrojs/starlight";
import { color } from "@sagitta/tokens";
import { defineConfig } from "astro/config";
import brandAssets from "./src/integrations/brand";
import { SIDEBAR } from "./src/lib/sidebar";
import { SITE_URL, TELEGRAM_URL } from "./src/lib/site";

export default defineConfig({
  site: SITE_URL,
  trailingSlash: "always",
  vite: {
    environments: {
      // Bundle every dependency into the prerender chunks instead of importing them from the build
      // directory at render time. Bun's isolated installs keep transitive packages out of
      // docs/site/node_modules, so an externalized import can resolve to a stray node_modules higher
      // up the disk (seen with `cookie` on 2026-11-04) or to nothing on a clean CI box. sharp stays
      // external: it is native, and nothing here needs raster image processing.
      // Native modules can't be bundled, which rules out Starlight's Steps, Tabs and FileTree: they load
      // satteri's native binding at render time. src/content/content.test.ts keeps them out of the pages.
      prerender: { resolve: { noExternal: true, external: ["sharp"] } },
    },
  },
  integrations: [
    starlight({
      title: "Sagitta Docs",
      description: "±100× UP/DOWN pots on Elysium, settled in native HYPE.",
      social: [{ icon: "telegram", label: "Telegram", href: TELEGRAM_URL }],
      customCss: [
        // the site's type (app/src/theme.css): Space Grotesk for words, Space Mono for numbers; the wordmark is outlined
        "@fontsource/space-grotesk/400.css",
        "@fontsource/space-grotesk/500.css",
        "@fontsource/space-grotesk/600.css",
        "@fontsource/space-grotesk/700.css",
        "@fontsource/space-mono/400.css",
        "@fontsource/space-mono/700.css",
        "@sagitta/tokens/tokens.css",
        "./src/styles/theme.css",
      ],
      components: {
        Banner: "./src/components/Banner.astro",
        Footer: "./src/components/Footer.astro",
        SiteTitle: "./src/components/SiteTitle.astro",
        ThemeProvider: "./src/components/ThemeProvider.astro",
        ThemeSelect: "./src/components/ThemeSelect.astro",
      },
      routeMiddleware: "./src/route-data.ts",
      head: [
        { tag: "meta", attrs: { name: "theme-color", content: color.base } },
        // each page's own card (og:image, twitter:image) comes from src/route-data.ts
        { tag: "meta", attrs: { name: "twitter:site", content: "@sagittabroker" } },
        { tag: "link", attrs: { rel: "icon", type: "image/png", sizes: "16x16", href: "/favicon-16.png" } },
        { tag: "link", attrs: { rel: "icon", type: "image/png", sizes: "32x32", href: "/favicon-32.png" } },
        { tag: "link", attrs: { rel: "icon", type: "image/png", sizes: "48x48", href: "/favicon-48.png" } },
        { tag: "link", attrs: { rel: "apple-touch-icon", href: "/apple-touch-icon.png" } },
      ],
      expressiveCode: {
        themes: ["starlight-dark"],
        useStarlightDarkModeSwitch: false,
        styleOverrides: {
          borderRadius: "14px",
          borderWidth: "1px",
          borderColor: "rgba(255, 255, 255, 0.08)",
          codeFontFamily: "var(--font-mono)",
          uiFontFamily: "var(--font-body)",
          codeBackground: "rgba(11, 10, 31, 0.6)",
          frames: {
            editorTabBarBackground: "rgba(27, 25, 69, 0.7)",
            terminalTitlebarBackground: "rgba(27, 25, 69, 0.7)",
            frameBoxShadowCssValue: "0 20px 50px rgba(0, 0, 0, 0.3)",
          },
        },
      },
      sidebar: SIDEBAR.map((g) => ({ label: g.label, items: [...g.items] })),
      lastUpdated: false,
      credits: false,
    }),
    brandAssets(),
  ],
});
