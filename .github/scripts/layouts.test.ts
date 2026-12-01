// Tests for .github/scripts/layouts.sh, the contracts job's storage-layout check, run against a fake `forge` that
// answers `forge inspect <contract> storageLayout --json` with $LAYOUTS/<contract>.json (and fails when there is none).
// MarketCore, the four facets and the monolith must lay out storage alike whatever their AST ids, declaring contract
// and type-label qualifiers; the router must declare none; anything else fails, naming the contract.

import { afterAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isolatedEnv, removeScratch, scratch, write } from "./testkit";

afterAll(removeScratch);

const SCRIPT = readFileSync(join(import.meta.dir, "layouts.sh"), "utf8");
const JQ_DIR = Bun.which("jq")?.replace(/\/jq$/, "") ?? "/usr/bin";
const SAME = ["MarketCore", "MarketExec", "MarketCommit", "MarketSettle", "MarketMisc", "MarketMonolith"] as const;

const FAKE_FORGE =
  '#!/bin/sh\necho "forge $*" >> "$LOG"\n' +
  'case "$1 $3 $4" in\n' +
  '  "inspect storageLayout --json") [ -f "$LAYOUTS/$2.json" ] && cat "$LAYOUTS/$2.json" || { echo "Error: no artifact" >&2; exit 1; } ;;\n' +
  "  *) exit 2 ;;\n" +
  "esac\n";

type Var = { astId: number; contract: string; label: string; offset: number; slot: string; type: string };
type Layout = { storage: Var[]; types: Record<string, Record<string, unknown>> | null };

/** A slice of the Market's real layout as `forge inspect` prints it for `name`: its AST ids are offset by `id`, and
 *  `owner` is the contract its structs' labels name. */
function layout(name: string, id: number, owner = "MarketCore"): Layout {
  const where = `src/core/${name}.sol:${name}`;
  const v = (n: number, label: string, slot: string, offset: number, type: string): Var => ({ astId: id + n, contract: where, label, offset, slot, type });
  const side = `t_struct(SideData)${id + 10}_storage`;
  const ticket = `t_struct(TicketData)${id + 20}_storage`;
  const status = `t_enum(Status)${id + 30}`;
  return {
    storage: [
      v(1, "_sides", "0", 0, `t_array(${side})2_storage`),
      v(2, "_escrow", "4", 0, "t_uint128"),
      v(3, "_totalOwed", "4", 16, "t_uint128"),
      v(4, "_status", "5", 28, status),
      v(5, "_tickets", "7", 0, `t_mapping(t_uint256,${ticket})`),
    ],
    types: {
      [`t_array(${side})2_storage`]: { encoding: "inplace", label: `struct ${owner}.SideData[2]`, numberOfBytes: "128", base: side },
      [side]: {
        encoding: "inplace",
        label: `struct ${owner}.SideData`,
        numberOfBytes: "64",
        members: [v(11, "pot", "0", 0, "t_uint96"), v(12, "supply", "0", 12, "t_uint128"), v(13, "escrowShares", "1", 0, "t_uint256")],
      },
      [status]: { encoding: "inplace", label: "enum IMarket.Status", numberOfBytes: "1" },
      [`t_mapping(t_uint256,${ticket})`]: { encoding: "mapping", key: "t_uint256", label: `mapping(uint256 => struct ${owner}.TicketData)`, numberOfBytes: "32", value: ticket },
      [ticket]: { encoding: "inplace", label: `struct ${owner}.TicketData`, numberOfBytes: "64", members: [v(21, "recipient", "0", 0, "t_address"), v(22, "amount", "1", 0, "t_uint160")] },
      t_uint128: { encoding: "inplace", label: "uint128", numberOfBytes: "16" },
      t_uint96: { encoding: "inplace", label: "uint96", numberOfBytes: "12" },
      t_uint160: { encoding: "inplace", label: "uint160", numberOfBytes: "20" },
      t_uint256: { encoding: "inplace", label: "uint256", numberOfBytes: "32" },
      t_address: { encoding: "inplace", label: "address", numberOfBytes: "20" },
    },
  };
}

/** The six layouts as a real build gives them (each its own AST ids and contract; the monolith's structs its own),
 *  and the router's empty one. */
function healthy(): Record<string, Layout | string> {
  const out: Record<string, Layout | string> = {};
  SAME.forEach((name, i) => (out[name] = layout(name, 1000 * (i + 1), name === "MarketMonolith" ? "MarketMonolith" : "MarketCore")));
  out.Market = { storage: [], types: {} };
  return out;
}

function run(layouts: Record<string, Layout | string>) {
  const dir = scratch({ "layouts.sh": SCRIPT });
  write(dir, "bin/forge", FAKE_FORGE, 0o755);
  for (const [name, l] of Object.entries(layouts)) write(dir, `layouts/${name}.json`, typeof l === "string" ? l : JSON.stringify(l));
  const log = join(dir, "calls.log");
  const proc = Bun.spawnSync(["bash", join(dir, "layouts.sh")], {
    cwd: dir,
    env: isolatedEnv(dir, { PATH: `${join(dir, "bin")}:${JQ_DIR}:/usr/bin:/bin`, LOG: log, LAYOUTS: join(dir, "layouts") }),
  });
  let calls: string[] = [];
  try {
    calls = readFileSync(log, "utf8").trim().split("\n");
  } catch {}
  return { code: proc.exitCode, out: proc.stdout.toString(), calls };
}

/** `name`'s layout, changed by `edit`. */
function edited(name: (typeof SAME)[number], edit: (l: Layout) => void): Record<string, Layout | string> {
  const all = healthy();
  edit(all[name] as Layout);
  return all;
}

describe("layouts.sh", () => {
  test("passes six layouts that differ only in AST ids, declaring contract and label qualifiers, and an empty router", () => {
    const { code, out, calls } = run(healthy());
    expect(code).toBe(0);
    expect(out).toContain("layouts: MarketCore MarketExec MarketCommit MarketSettle MarketMisc MarketMonolith lay out storage alike (5 variables), and Market declares none");
    expect(calls).toEqual([...SAME, "Market"].map((c) => `forge inspect ${c} storageLayout --json`));
  });

  test("fails a facet with one more variable, naming it and the reference", () => {
    const { code, out } = run(edited("MarketSettle", (l) => l.storage.push({ ...l.storage[1]!, label: "_extra", slot: "16" })));
    expect(code).toBe(1);
    expect(out).toContain("::error file=contracts/src/core/MarketCore.sol::MarketSettle lays out storage unlike MarketCore");
    expect(out).toContain('"_extra"');
  });

  test("fails a variable at another slot or offset, or in another order", () => {
    expect(run(edited("MarketExec", (l) => (l.storage[2]!.offset = 0))).code).toBe(1);
    expect(run(edited("MarketMisc", (l) => (l.storage[4]!.slot = "8"))).code).toBe(1);
    expect(run(edited("MarketCommit", (l) => ([l.storage[1], l.storage[2]] = [l.storage[2]!, l.storage[1]!]))).code).toBe(1);
  });

  test("fails a variable of another type, a struct member that differs, and an array of another length", () => {
    expect(run(edited("MarketMonolith", (l) => (l.storage[1]!.type = "t_uint96"))).code).toBe(1);
    const member = run(edited("MarketExec", (l) => ((Object.values(l.types!).find((t) => t.label === "struct MarketCore.SideData")!.members as Var[])[1]!.offset = 16)));
    expect(member.code).toBe(1);
    expect(member.out).toContain("MarketExec lays out storage unlike MarketCore");
    // the AST id goes, the array's length stays
    const longer = run(edited("MarketSettle", (l) => (l.storage[0]!.type = l.storage[0]!.type.replace(")2_storage", ")3_storage"))));
    expect(longer.code).toBe(1);
  });

  test("fails a router that declares storage", () => {
    const all = healthy();
    all.Market = layout("Market", 9000);
    const { code, out } = run(all);
    expect(code).toBe(1);
    expect(out).toContain("::error file=contracts/src/core/Market.sol::Market declares storage");
  });

  test("fails a contract with no storage among the six, and an inspect that fails or gives no layout", () => {
    const empty = run(edited("MarketCore", (l) => ((l.storage = []), (l.types = null))));
    expect(empty.code).toBe(1);
    expect(empty.out).toContain("MarketCore declares no storage");
    for (const bad of ["", "not json", "[]", '{"storage": "x"}']) {
      const all = healthy();
      all.MarketMisc = bad;
      const { code, out } = run(all);
      expect({ bad, code }).toEqual({ bad, code: 1 });
      expect(out).toContain("forge inspect MarketMisc storageLayout gave no layout");
    }
    const all = healthy();
    delete all.MarketMonolith;
    const missing = run(all);
    expect(missing.code).toBe(1);
    expect(missing.out).toContain("forge inspect MarketMonolith storageLayout gave no layout");
  });
});
