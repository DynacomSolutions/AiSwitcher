import { describe, expect, test } from "bun:test";
import type { CallRequest } from "../../../src/browser/protocol.ts";
import { Executor } from "../src/background/executor.ts";
import { State } from "../src/background/state.ts";
import { TabManager } from "../src/background/tabs.ts";
import { FakeChrome } from "./fakes.ts";

const mk = (id: string, root: string) => ({ id, identity: "alice", label: "Job", chatId: root, rootChatId: root });
const keep = mk("s-keep", "thread:keep");
const dead = mk("s-dead", "thread:dead");
let n = 0;

function setup() {
  const api = new FakeChrome();
  const executor = new Executor({ api, tabs: new TabManager(api, () => 9_000_000), state: new State(api.storage) });
  const run = (tool: string, args: Record<string, unknown>, s = { id: "thread-sweep", identity: "thread-sweep", label: "sweep" } as typeof keep) => executor.run({ id: `r${++n}`, session: s, tool, args } as unknown as CallRequest);
  const json = (r: Awaited<ReturnType<typeof run>>) => JSON.parse(r.ok && r.content[0]?.type === "text" ? r.content[0].text : "{}");
  const open = async (s: typeof keep): Promise<number> => json(await run("tabs_create", { url: "https://jobs.example.com/x", newTab: true }, s)).tabId;
  return { api, run, json, open };
}

describe("thread sweep calls", () => {
  test("sweep_list names each root once with its tab count", async () => {
    const t = setup();
    await t.open(keep);
    await t.open(dead);
    await t.open(dead);
    const roots = t.json(await t.run("sweep_list", {})).roots as Array<{ root: string; tabs: number }>;
    expect(roots.map(r => r.root).sort()).toEqual(["thread:dead", "thread:keep"]);
    expect(roots.find(r => r.root === "thread:dead")!.tabs).toBe(2);
  });

  test("sweep_end closes the tabs of one root and leaves another root alone", async () => {
    const t = setup();
    const a = await t.open(keep);
    const b = await t.open(dead);
    const r = t.json(await t.run("sweep_end", { root: "thread:dead" }));
    expect(r.sessionsEnded).toBe(1);
    expect(t.api.tabList.has(b)).toBe(false);
    expect(t.api.tabList.has(a)).toBe(true);
  });

  test("sweep_end needs a root", async () => {
    const t = setup();
    expect((await t.run("sweep_end", {})).ok).toBe(false);
  });
});
