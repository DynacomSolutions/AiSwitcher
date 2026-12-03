import { describe, expect, test } from "bun:test";
import { archiveFor, archiveParam, gatewayCount, ledgerKeyOf, serverLists, sourceCountText, transcriptColumnNote, windowDisabledReason } from "../../apps/web/src/lib/sessions-view.ts";

const none = { loaded: false, total: 0, live: 0 };
const arch = (sessionId: string, node: string, tool = "claude") => ({ node, tool, identity: "alpha", projectKey: "p", sessionId, generation: 0 });

describe("sessions: one count per source", () => {
  test("a pod: 20 gateway rows and no local transcript never read as 0 sessions", () => {
    const rows = Array.from({ length: 20 }, () => ({ active: true }));
    const text = sourceCountText(gatewayCount(rows, false, false), { loaded: true, total: 0, live: 0 });
    expect(text).toBe("Gateway: 20 sessions, 20 active · This node: no local transcripts");
    expect(text).not.toMatch(/(^|\D)0 sessions/);
  });
  test("a source that has not answered adds nothing", () => {
    expect(sourceCountText(none, none)).toBe("");
    expect(sourceCountText(gatewayCount([{ active: false }], false, false), none)).toBe("Gateway: 1 session");
    expect(sourceCountText(none, { loaded: true, total: 3, live: 1 })).toBe("This node: 3 sessions, 1 live");
  });
  test("a failed read says unavailable, never zero", () => {
    expect(sourceCountText(gatewayCount(undefined, false, true), { loaded: true, failed: true, total: 0, live: 0 })).toBe("Gateway: unavailable · This node: unavailable");
  });
  test("a cut list is a floor", () => {
    expect(sourceCountText(gatewayCount([{ active: false }, { active: false }], true, false), none)).toBe("Gateway: at least 2 sessions");
  });
  test("the count is of the rows that show", () => {
    expect(gatewayCount([{ active: true }, { active: false }], false, false)).toEqual({ loaded: true, failed: false, total: 2, live: 1, truncated: false });
  });
});

describe("sessions: window and server lists", () => {
  test("the window has no effect while only active sessions show, and says why", () => {
    expect(windowDisabledReason("active")).toContain("Active only");
    expect(windowDisabledReason("all")).toBeNull();
  });
  test("lists go to the server as comma lists", () => {
    expect(serverLists(["claude", "codex"], [["claude", "alpha"].join("."), "beta"])).toEqual({ provider: "claude,codex", identity: "claude.alpha,beta" });
    expect(serverLists([], [])).toEqual({ provider: "", identity: "" });
  });
});

describe("sessions: transcript column", () => {
  test("a gateway session joins its archive copy by the client session id, also for a subagent file", () => {
    expect(ledgerKeyOf("abc/agent-1")).toBe("abc");
    const archive = [arch("zzz", "n1"), arch("abc/agent-1", "n2"), arch("abc", "n3", "codex")];
    expect(archiveFor("abc", "claude", archive)).toMatchObject({ node: "n2", sessionId: "abc/agent-1" });
    expect(archiveFor("abc", "codex", archive)?.node).toBe("n3");
    expect(archiveFor("nope", "claude", archive)).toBeNull();
  });
  test("the archive address carries the full key", () => {
    expect(JSON.parse(archiveParam(arch("abc", "n1")))).toEqual(["n1", "claude", "alpha", "p", "abc", 0]);
  });
  test("the column note is said once and is honest", () => {
    expect(transcriptColumnNote("loading", 0, 5)).toBe("");
    expect(transcriptColumnNote("off", 0, 5)).toContain("archive is off");
    expect(transcriptColumnNote("failed", 0, 5)).toContain("did not answer");
    expect(transcriptColumnNote("ready", 0, 5)).toContain("does not say which node");
    expect(transcriptColumnNote("ready", 2, 5)).toContain("2 of 5");
    expect(transcriptColumnNote("ready", 5, 5)).toBe("");
    expect(transcriptColumnNote("ready", 0, 0)).toBe("");
  });
});
