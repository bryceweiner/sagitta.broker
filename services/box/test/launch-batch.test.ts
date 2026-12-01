// The launch batch's guard (scripts/launch-batch.ts boxRunning): a sending run refuses while the box itself answers on
// its port, since both would send from one keeper key and list the same feeds; it names the box's own unit.
import { describe, expect, test } from "bun:test";
import { boxRunning } from "../scripts/launch-batch";

describe("the launch batch's guard", () => {
  test("refuses while the box answers on its port, naming this line's unit; runs once nothing answers", async () => {
    const asked: string[] = [];
    const answers = async (url: string) => (asked.push(url), new Response("{}"));
    const silent = async () => Promise.reject(new TypeError("connection refused"));
    const api = await boxRunning({ port: 8793, network: "mainnet", role: "api" }, answers);
    expect(asked).toEqual(["http://127.0.0.1:8793/health"]);
    expect(api).toContain("sudo systemctl stop sagitta-ely-box)");
    expect(api).toContain("sudo systemctl start sagitta-ely-box)");
    expect(await boxRunning({ port: 8794, network: "testnet", role: "api" }, answers)).toContain("sudo systemctl stop sagitta-ely-box-staging)");
    expect(await boxRunning({ port: 8793, network: "mainnet", role: "api" }, silent)).toBeNull();
  });
});
