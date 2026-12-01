// The Take position ticket's side tints. The chosen side (Long · UP / Short · DOWN) and the one action button that follows it sit on a
// green or red wash (styles.css --up-tint / --down-tint). These tests keep the hooks those selectors need on the
// rendered ticket (the side class with aria-pressed, and the action button's side class), keep the selectors in
// the stylesheet with hover unable to wipe them, and keep the tints at AA contrast for the text set on them.
import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { createConfig, http } from "@wagmi/core";
import { MarketsResponse } from "@sagitta/api-types";
import { EXAMPLES } from "@sagitta/api-types/openapi";
import { color } from "@sagitta/tokens";
import { parseEther } from "viem";
import { MIN_MINT_WEI } from "../config";
import { toView } from "../data/api";
import { ToastProvider } from "../components/Toasts";
import { elysium } from "../wallet/chain";
import { WalletProviders } from "../wallet/context";
import { TicketCard } from "./MarketPage";

const T = 1_793_793_600;
const board = MarketsResponse.parse(EXAMPLES.getMarkets!.response!.board!.value);
const v = toView(board.markets[0]!, undefined, T);
const config = createConfig({ chains: [elysium], transports: { [elysium.id]: http("http://127.0.0.1:9") } });

/** The ticket's server markup at `search` (?side=, ?tab=), without React's dev warnings about hooks in an SSR tree. */
function ticket(search: string): string {
  const error = console.error;
  console.error = () => {};
  try {
    return renderToStaticMarkup(
      <MemoryRouter initialEntries={[`/m/${v.key}${search}`]}>
        <WalletProviders kit={{ config, open: null, kind: "injected" }}>
          <ToastProvider>
            <TicketCard v={v} book={null} now={T} onDone={() => {}} />
          </ToastProvider>
        </WalletProviders>
      </MemoryRouter>,
    );
  } finally {
    console.error = error;
  }
}

type Button = { cls: string[]; pressed: string | null; text: string };
/** Every <button> in the markup: its classes, its aria-pressed and its text. */
function buttons(html: string): Button[] {
  return [...html.matchAll(/<button([^>]*)>([\s\S]*?)<\/button>/g)].map(([, attrs, body]) => ({
    cls: (/\sclass="([^"]*)"/.exec(attrs!)?.[1] ?? "").split(/\s+/).filter(Boolean),
    pressed: /\saria-pressed="([^"]*)"/.exec(attrs!)?.[1] ?? null,
    text: body!.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim(),
  }));
}
const has = (b: Button, ...cs: string[]) => cs.every((c) => b.cls.includes(c));

describe("the chosen side carries its tint hooks", () => {
  for (const [side, mine, other] of [
    [0, "u", "d"],
    [1, "d", "u"],
  ] as const) {
    test(`?side=${side}: the ${mine === "u" ? "UP" : "DOWN"} option is pressed and the one Commit button follows it`, () => {
      const bs = buttons(ticket(`?side=${side}`));
      const opts = bs.filter((b) => has(b, "tk-opt"));
      expect(opts).toHaveLength(2);
      expect(opts.filter((b) => b.pressed === "true").map((b) => b.cls)).toEqual([["tk-opt", mine]]);
      expect(opts.find((b) => has(b, other))!.pressed).toBe("false");
      const commits = bs.filter((b) => has(b, "bigside"));
      expect(commits).toHaveLength(1);
      const word = mine === "u" ? "up" : "down";
      expect(has(commits[0]!, "wide", word)).toBe(true);
      expect(commits[0]!.cls).not.toContain(mine === "u" ? "down" : "up");
      expect(commits[0]!.text).toMatch(new RegExp(`^Commit.*${mine === "u" ? "UP" : "DOWN"}`));
    });
  }

  test("every quick amount is one the ticket takes: in HYPE, at or above its smallest ticket", () => {
    const quick = buttons(ticket("")).filter((b) => has(b, "chip") && /^[\d.]+ HYPE$/.test(b.text));
    expect(quick.map((b) => b.text)).toEqual(["0.1 HYPE", "0.5 HYPE", "1 HYPE"]);
    for (const b of quick) expect(parseEther(b.text.replace(" HYPE", "")) >= BigInt(v.limits?.minMint ?? MIN_MINT_WEI)).toBe(true);
  });

  test("the Cash out tab's one button carries the chosen side's class, like Commit's", () => {
    for (const [side, word] of [
      [0, "up"],
      [1, "down"],
    ] as const) {
      const wide = buttons(ticket(`?side=${side}&tab=redeem`)).filter((b) => has(b, "bigside"));
      expect(wide).toHaveLength(1);
      expect(has(wide[0]!, "wide", word)).toBe(true);
    }
  });
});

const css = await Bun.file(new URL("../styles.css", import.meta.url)).text();
/** The declarations of the rule whose selector list includes `selector` exactly. */
function rule(selector: string): { at: number; body: string } {
  for (const m of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selectors = m[1]!.replace(/\/\*[\s\S]*?\*\//g, "").split(",").map((s) => s.trim());
    if (selectors.includes(selector)) return { at: m.index!, body: m[2]! };
  }
  throw new Error(`no rule for ${selector}`);
}

describe("the tint selectors", () => {
  test("a pressed option is tinted, after .tk-opt:hover and with its hover state named", () => {
    const hover = rule(".tk-opt:hover").at;
    for (const [s, tint] of [
      ["u", "--up-tint"],
      ["d", "--down-tint"],
    ] as const) {
      for (const sel of [`.tk-opt.${s}[aria-pressed="true"]`, `.tk-opt.${s}[aria-pressed="true"]:hover`]) {
        const r = rule(sel);
        expect(r.body).toContain(`var(${tint})`);
        expect(r.at).toBeGreaterThan(hover);
      }
      // the bar and outline: the cue that isn't colour alone
      expect(rule(`.tk-opt.${s}[aria-pressed="true"]`).body).toMatch(/box-shadow:[^;]*inset 0 -4px 0/);
    }
  });

  test("the one action button (Commit or Cash out) is tinted and outlined for its side, hover included", () => {
    const hover = rule(".bigside:hover:not(:disabled)").at;
    for (const [s, tint] of [
      ["up", "--up-tint"],
      ["down", "--down-tint"],
    ] as const) {
      for (const sel of [`.bigside.wide.${s}`, `.bigside.wide.${s}:hover:not(:disabled)`]) {
        const r = rule(sel);
        expect(r.body).toContain(`var(${tint})`);
        expect(r.body).toContain(`var(--color-${s})`);
        expect(r.at).toBeGreaterThan(hover);
      }
    }
    // disabled only fades it a little, so the chosen side still shows before an amount is typed
    expect(rule(".bigside.wide:disabled").body).toMatch(/opacity:\s*0\.75/);
  });
});

// ---- contrast, from the tokens and the mix the stylesheet names

const hex = (h: string) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
const tokenOf = (cssVar: string): string => {
  const key = cssVar.replace(/^--color-/, "").replace(/-([a-z0-9])/g, (_, c: string) => c.toUpperCase());
  const v = (color as Record<string, string>)[key];
  if (!v) throw new Error(`no token for ${cssVar}`);
  return v;
};
/** `color-mix(in srgb, var(--a) p%, var(--b))`, mixed the way the srgb space does: channel by channel. */
function tint(name: string): number[] {
  const m = new RegExp(`${name}:\\s*color-mix\\(in srgb, var\\((--[\\w-]+)\\) (\\d+)%, var\\((--[\\w-]+)\\)\\)`).exec(css);
  if (!m) throw new Error(`${name} is not a color-mix of two tokens`);
  const p = Number(m[2]) / 100;
  const a = hex(tokenOf(m[1]!));
  const b = hex(tokenOf(m[3]!));
  return a.map((x, i) => p * x + (1 - p) * b[i]!);
}
const lum = (rgb: number[]) => {
  const [r, g, b] = rgb.map((c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
};
const contrast = (a: number[], b: number[]) => {
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
};

describe("the tints keep AA contrast", () => {
  for (const [name, side] of [
    ["--up-tint", color.up],
    ["--down-tint", color.down],
  ] as const) {
    test(`${name}: primary text and the side's colour stay at 4.5:1 or better`, () => {
      const bg = tint(name);
      expect(contrast(hex(color.textPrimary), bg)).toBeGreaterThanOrEqual(4.5);
      expect(contrast(hex(side), bg)).toBeGreaterThanOrEqual(4.5);
    });
  }
});
