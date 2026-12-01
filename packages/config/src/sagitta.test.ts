import { expect, test } from "bun:test";
import raw from "./sagitta.json";
import { ELYSIUM_DEPLOYMENT } from "./deployments/99901";
import { houseStage, houseTokenOfRecord, parseHouseToken, SAGITTA } from "./sagitta";

const A = (n: number) => `0x${n.toString(16).padStart(40, "0")}`;
const FULL = { token: A(1), symbol: "SAGITTA", stack: "A", poolId: `0x${"ab".repeat(32)}`, oracle: A(2), burnPrice: A(3), burner: A(4), market: A(5), maxSpend: "6000000000000000" };

test("the committed record loads, and stays empty on this line (Elysium reads its deployment record's burn block)", () => {
  expect(parseHouseToken(raw)).toEqual(SAGITTA);
  expect(SAGITTA.token).toBeNull();
  if (SAGITTA.token === null) expect(raw).toEqual({ token: null });
  else if (houseStage(SAGITTA) === "token") expect(Object.keys(raw)).toEqual(["token"]);
});

test("a switch-on record parses; anything malformed is refused", () => {
  expect(parseHouseToken(FULL)).toEqual(FULL as never);
  expect(() => parseHouseToken({ token: null, oracle: A(2) })).toThrow(/details but no token/);
  expect(() => parseHouseToken({ token: A(0) })).toThrow(/nonzero address/);
  expect(() => parseHouseToken({ ...FULL, stack: "C" })).toThrow(/stack/);
  expect(() => parseHouseToken({ ...FULL, maxSpend: "0.006" })).toThrow(/maxSpend/);
  expect(() => parseHouseToken({ token: A(1), extra: 1 })).toThrow(/unknown field extra/);
  expect(() => parseHouseToken({ token: A(1), burner: "0x12" })).toThrow(/burner/);
  expect(() => parseHouseToken([])).toThrow(/not an object/);
});

test("launch day: the token alone parses; part of the switch-on's record never does", () => {
  expect(parseHouseToken({ token: A(1) })).toEqual({ token: A(1) } as never);
  // the market is optional (an earlier lister's market is found by the coin), the modules are not
  const { market: _m, ...unlisted } = FULL;
  expect(parseHouseToken(unlisted)).toEqual(unlisted as never);
  expect(() => parseHouseToken({ token: A(1), market: A(5) })).toThrow(/part of the switch-on's record: symbol, stack, poolId, oracle, burnPrice, burner, maxSpend missing/);
  expect(() => parseHouseToken({ token: A(1), symbol: "SAGITTA" })).toThrow(/part of the switch-on's record/);
  const { burner: _b, ...noBurner } = FULL;
  expect(() => parseHouseToken(noBurner)).toThrow(/burner missing/);
});

test("the stage: none, the token alone, switched on", () => {
  expect(houseStage(parseHouseToken({ token: null }))).toBe("none");
  expect(houseStage(parseHouseToken({ token: A(1) }))).toBe("token");
  expect(houseStage(parseHouseToken(FULL))).toBe("switched-on");
});

test("Elysium: the house token from the deployment record's burn block, the token alone, once deployed", () => {
  const burn = { token: A(7) as `0x${string}`, poolId: `0x${"cd".repeat(32)}` as `0x${string}`, oracle: A(8) as `0x${string}`, priceSource: A(9) as `0x${string}`, burner: A(10) as `0x${string}`, skimBps: 300, maxSpend: "50000000000000000" };
  expect(houseTokenOfRecord({ status: "deployed", burn })).toEqual({ token: A(7) } as never);
  expect(houseStage(houseTokenOfRecord({ status: "deployed", burn }))).toBe("token");
  // a pending record, a vault sealed with no setup, or no record: none
  expect(houseTokenOfRecord({ status: "pending", burn }).token).toBeNull();
  expect(houseTokenOfRecord({ status: "deployed", burn: null }).token).toBeNull();
  expect(houseTokenOfRecord(null).token).toBeNull();
  // the committed 99901 record, as the site and the box read it
  expect(houseTokenOfRecord(ELYSIUM_DEPLOYMENT).token).toBe(ELYSIUM_DEPLOYMENT?.burn?.token ?? null);
});
