import { expect, test } from "bun:test";

// app/public/favicon.svg is served at a fixed URL, so it is a copy; this keeps it identical to the brand's.
test("the favicon is docs/brand/favicon.svg", async () => {
  const served = await Bun.file(new URL("../public/favicon.svg", import.meta.url)).text();
  const brand = await Bun.file(new URL("../../docs/brand/favicon.svg", import.meta.url)).text();
  expect(served).toBe(brand);
});
