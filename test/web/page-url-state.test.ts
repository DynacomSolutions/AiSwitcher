import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { BROWSERS_SCHEMA } from "../../apps/web/src/lib/browsers-view.ts";
import { chatSegment, flipAfterSetAll, normaliseSessions, parseChatSegment, SESSIONS_SCHEMA, sessionMatcher, singleServerValue, type SessionsState } from "../../apps/web/src/lib/sessions-view.ts";
import { buildAccountTree } from "../../apps/web/src/lib/account-tree.ts";
import { parseUrlState, writeUrlState } from "../../apps/web/src/lib/url-state-core.ts";
import { targetHref, GATEWAY_PATH } from "../../apps/web/src/features/gateway/model.ts";
import type { GatewayAppDto } from "../../apps/web/src/types/api.ts";

const tok = (provider: string, name: string): string => [provider, name].join(String.fromCharCode(46));
const params = (s: string) => new URLSearchParams(s);

describe("sessions URL schema", () => {
  const state = (q: string) => parseUrlState(SESSIONS_SCHEMA, params(q)) as SessionsState;
  test("round-trips every field", () => {
    const s: SessionsState = { provider: ["claude", "codex"], tool: [], identity: [tok("claude", "alpha")], pool: [tok("claude", "team")], view: "all", show: "", days: 7, flip: ["s1", "s2"] };
    expect(parseUrlState(SESSIONS_SCHEMA, writeUrlState(SESSIONS_SCHEMA, s))).toEqual(s);
  });
  test("defaults leave the URL clean", () => {
    expect(writeUrlState(SESSIONS_SCHEMA, state("")).toString()).toBe("");
  });
  test("old keys still read: tool and show=all", () => {
    const n = normaliseSessions(state("tool=claude&show=all&days=90"));
    expect(n.provider).toEqual(["claude"]);
    expect(n.view).toBe("all");
    expect(n.days).toBe(90);
  });
  test("a bad days value gives the default", () => {
    expect(state("days=5").days).toBe(30);
  });
  test("the matcher takes tokens, pools and old bare names", () => {
    const tree = buildAccountTree(
      [{ toolName: "claude", identities: [{ name: "alpha", label: "alpha" }, { name: "beta", label: "beta" }] }] as never,
      [{ tool: "claude", name: "team", members: [{ name: "beta" }] }] as never,
    );
    const base = { provider: [], identity: [], pool: [] };
    expect(sessionMatcher({ ...base, identity: [tok("claude", "alpha")] }, tree)("claude", "alpha")).toBe(true);
    expect(sessionMatcher({ ...base, identity: [tok("claude", "alpha")] }, tree)("claude", "beta")).toBe(false);
    expect(sessionMatcher({ ...base, pool: [tok("claude", "team")] }, tree)("claude", "beta")).toBe(true);
    expect(sessionMatcher({ ...base, identity: ["alpha"] }, tree)("claude", "alpha")).toBe(true);
    expect(sessionMatcher({ ...base, provider: ["codex"] }, tree)("claude", "alpha")).toBe(false);
  });
  test("a server read takes one value only", () => {
    expect(singleServerValue(["claude"])).toBe("claude");
    expect(singleServerValue(["claude", "codex"])).toBe("");
  });
  test("the chat is one path segment and reads back", () => {
    const seg = chatSegment("claude", "alpha", "id:with:colons");
    expect(parseChatSegment(decodeURIComponent(seg))).toEqual({ tool: "claude", identity: "alpha", id: "id:with:colons" });
    expect(parseChatSegment("claude:alpha")).toBeNull();
  });
  test("fold flips are relative to each row's default", () => {
    const rows = [{ id: "a", folded: true }, { id: "b", folded: false }];
    expect(flipAfterSetAll(["x"], rows, true)).toEqual(["x", "b"]);
    expect(flipAfterSetAll([], rows, false)).toEqual(["a"]);
  });
});

describe("browsers URL schema", () => {
  test("round-trips", () => {
    expect(parseUrlState(BROWSERS_SCHEMA, writeUrlState(BROWSERS_SCHEMA, { revoked: true }))).toEqual({ revoked: true });
    expect(writeUrlState(BROWSERS_SCHEMA, { revoked: false }).toString()).toBe("");
  });
});

describe("gateway targets and routes", () => {
  const app = (target: GatewayAppDto["target"], pool?: string) => ({ provider: "claude", target, ...(pool ? { pool } : {}) }) as unknown as GatewayAppDto;
  test("a pool key links to its pool, else to the provider filter", () => {
    expect(targetHref(app({ kind: "pool" }, "claude-pool"))).toBe("/identities/pools/claude/claude-pool");
    expect(targetHref(app({ kind: "pool" }))).toBe("/identities?provider=claude");
    expect(targetHref(app({ kind: "pin", identity: "alpha" }))).toBe("/identities/claude/alpha");
  });
  test("the page does not live under the proxy prefix", () => {
    expect(GATEWAY_PATH).toBe("/gateway-apps");
    const source = readFileSync(new URL("../../apps/web/src/App.tsx", import.meta.url), "utf8");
    const paths = [...source.matchAll(/<Route path="([^"]+)"/g)].map((m) => m[1]!);
    expect(paths.length).toBeGreaterThan(10);
    const clashes = paths.filter((p) => p === "gateway" || p.startsWith("gateway/") || p === "api" || p.startsWith("api/") || p === "v1" || p.startsWith("v1/"));
    // Only the two client redirects may name the old prefix.
    for (const p of clashes) expect(source).toMatch(new RegExp(`<Route path="${p.replace(/[/:?]/g, "\\$&")}" element=\\{<GatewayRedirect />\\}`));
    expect(clashes.sort()).toEqual(["gateway", "gateway/:app"]);
  });
});
