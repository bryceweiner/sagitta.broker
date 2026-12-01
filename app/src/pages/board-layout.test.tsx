// The board's layout (owner, 2026-11-07): "List a market" and "House rules" sit side by side, half each, in their own
// row between the top grid and the Markets section, not stacked under the ticket in the right-hand column.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const board = readFileSync(new URL("./Board.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../styles.css", import.meta.url), "utf8");

describe("the board's listing and house-rules row", () => {
  const pair = board.indexOf('<section className="board-pair"');
  const pairEnd = board.indexOf("</section>", pair);

  test("both cards sit in the board-pair row, and nowhere else", () => {
    expect(pair).toBeGreaterThan(0);
    const row = board.slice(pair, pairEnd);
    expect(row).toContain("<SpawnCard />");
    expect(row).toContain("<HouseRules />");
    expect(board.split("<SpawnCard />").length - 1).toBe(1);
    expect(board.split("<HouseRules />").length - 1).toBe(1);
  });

  test("the row comes after the top grid and before the Markets section", () => {
    expect(board.indexOf('className="tgrid board-tgrid"')).toBeLessThan(pair);
    expect(pairEnd).toBeLessThan(board.indexOf('className="tmarkets"'));
  });

  test("the row is two equal columns on wider screens and one on phones", () => {
    expect(css).toMatch(/\.board-pair \{[^}]*grid-template-columns: minmax\(0, 1fr\);/);
    expect(css).toMatch(/@media \(min-width: 760px\) \{\s*\.board-pair \{\s*grid-template-columns: repeat\(2, minmax\(0, 1fr\)\);/);
  });
});
