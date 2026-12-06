import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SQL } from "bun";
import { createAdminApp } from "../../src/gateway/admin.ts";
import { consumeCodexResetForIdentity } from "../../src/gateway/account.ts";
import { MemoryGatewayStore } from "../../src/gateway/store.ts";
import { PgRefreshBackend } from "../../src/gateway/pg-refresh-backend.ts";
import { HttpError } from "../../src/server/types.ts";
import { useCodexResetViaGateway } from "../../src/server/gateway-limits.ts";
import { createApp } from "../../src/server/app.ts";
import { guardBusyText } from "../../src/gateway/admin.ts";
import { GatewayCredentialError } from "../../src/gateway/credentials.ts";

const ADMIN = "SYNTHETIC_FIXTURE_admin";
const IDENTITY = "codex-SYNTHETIC_FIXTURE-member";
const REQUEST_ID = "edcd553c-a594-4e1c-9aa8-0101110d4ca6";

/** A fake database pool: every reserved connection grants its advisory lock at once. Only the slot count limits holders. */
const fakeSql = (): SQL => {
  const reserve = async () => {
    const tag = ((strings: TemplateStringsArray) => Promise.resolve(strings.join("?").includes("pg_try_advisory_lock") ? [{ got: true }] : [])) as unknown as Record<string, unknown>;
    tag.unsafe = async () => [];
    tag.release = () => {};
    tag.close = async () => {};
    return tag;
  };
  return { reserve, close: async () => {} } as unknown as SQL;
};

/** A fake OpenAI reset service: one credit, and a repeated request ID answers already_redeemed without a second spend. */
function fakeOpenAI() {
  const seen = new Set<string>();
  const state = { credits: 1, spends: 0, posts: 0 };
  const fetch: typeof globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    if (init?.method !== "POST") return Response.json({ available_count: state.credits });
    state.posts += 1;
    const id = (JSON.parse(String(init.body)) as { redeem_request_id: string }).redeem_request_id;
    if (seen.has(id)) return Response.json({ code: "already_redeemed" });
    seen.add(id);
    state.credits -= 1;
    state.spends += 1;
    return Response.json({ code: "reset", windows_reset: 2 });
  }) as typeof fetch;
  return { fetch, state };
}

describe("a Codex reset when the refresh guard has no free slot", () => {
  const dirs: string[] = [];
  afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

  function build() {
    const backend = new PgRefreshBackend("postgres://unused", 50, fakeSql(), 3, { holders: 1 });
    const openai = fakeOpenAI();
    const events: string[] = [];
    const creds = {
      // What the refresh guard does around each Codex credential read: take the lock, read, release.
      get: async (_provider: string, identity: string) => {
        const lock = await backend.acquire({ provider: "codex", identity }, 150);
        await lock.release();
        return { identity, accessToken: "access-SYNTHETIC_FIXTURE_member", accountId: "account-SYNTHETIC_FIXTURE_member" };
      },
    };
    const app = createAdminApp({
      store: new MemoryGatewayStore(), adminToken: ADMIN, now: () => new Date(), instances: { namespaces: [], log() {} },
      resetEventLog: (line) => events.push(line),
      spendCodexReset: (identity, requestId, signal) => consumeCodexResetForIdentity(identity, requestId, { creds, fetch: openai.fetch, signal } as never),
    });
    const dir = mkdtempSync(join(tmpdir(), "codex-reset-guard-"));
    dirs.push(dir);
    const secretsPath = join(dir, "secrets.env");
    writeFileSync(secretsPath, "AIS_GATEWAY_ADMIN_URL=https://gateway.invalid/admin\nAIS_GATEWAY_ADMIN_TOKEN=SYNTHETIC_FIXTURE_token\n");
    const toAdmin = (async (input: string | URL | Request, init?: RequestInit) => {
      const path = new URL(String(input)).pathname.replace(/^\/admin/, "");
      return app.request(path, { ...init, headers: { ...(init?.headers as Record<string, string>), authorization: `Bearer ${ADMIN}` } });
    }) as typeof fetch;
    const consoleReset = () => useCodexResetViaGateway(IDENTITY, REQUEST_ID, { fetch: toAdmin, secretsPath });
    return { backend, openai, events, consoleReset, app };
  }

  test("the console gets a clear 503 with the cause and a retry hint, the gateway logs the code, and a retry spends one credit", async () => {
    const { backend, openai, events, consoleReset } = build();
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const slow = await backend.acquire({ provider: "claude", identity: "slow-holder" }, 1_000);

      const failed = await consoleReset().then(() => undefined, (e: unknown) => e as { status: number; message: string });
      expect(failed?.status).toBe(503);
      expect(failed?.message).toMatchInlineSnapshot(
        `"refresh lock for codex/codex-SYNTHETIC_FIXTURE-member: no free guard connection (max 1; held by claude/slow-holder 0s; 1 waiting: codex/codex-SYNTHETIC_FIXTURE-member). No credit was spent. Wait a minute and press the button again."`,
      );
      expect(openai.state.posts).toBe(0);

      const parsed = events.map((l) => JSON.parse(l) as Record<string, unknown>);
      expect(parsed.map((e) => e.event)).toEqual(["codex_reset_request", "codex_reset_outcome"]);
      expect(parsed[0]).toMatchObject({ identity: IDENTITY, requestId: REQUEST_ID });
      expect(parsed[1]).toMatchObject({ identity: IDENTITY, requestId: REQUEST_ID, outcome: "error", code: "refresh_lock_busy", status: 503 });
      expect(typeof parsed[1]?.durationMs).toBe("number");
      expect(typeof parsed[1]?.pod).toBe("string");
      const gatewayLog = JSON.parse(String(warn.mock.calls[0]?.[0])) as Record<string, unknown>;
      expect(gatewayLog).toMatchObject({ event: "refresh_lock_no_slot", provider: "codex", identity: IDENTITY, code: "guard_slots_full", maxHolders: 1 });
      expect(JSON.stringify([events, warn.mock.calls])).not.toContain("SYNTHETIC_FIXTURE_token");

      await slow.release();
      const retried = await consoleReset();
      expect(retried).toMatchObject({ identity: IDENTITY, result: "reset", windowsReset: 2 });
      expect(openai.state.spends).toBe(1);

      // A second press with the same request ID cannot spend a second credit.
      const again = await consoleReset();
      expect(again.result).toBe("already_redeemed");
      expect(openai.state).toEqual({ credits: 0, spends: 1, posts: 2 });
      expect(JSON.parse(events.at(-1) as string)).toMatchObject({ event: "codex_reset_outcome", outcome: "already_redeemed", code: null, status: 200 });
    } finally {
      warn.mockRestore();
    }
  });

  test("the admin answer for a busy guard has an exact body and status", async () => {
    const { backend, app } = build();
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const slow = await backend.acquire({ provider: "claude", identity: "slow-holder" }, 1_000);
      const res = await app.request(`/limits/codex/${IDENTITY}/resets/use`, {
        method: "POST", headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" }, body: JSON.stringify({ redeemRequestId: REQUEST_ID }),
      });
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchInlineSnapshot(`
        {
          "code": "refresh_lock_busy",
          "error": "refresh lock for codex/codex-SYNTHETIC_FIXTURE-member: no free guard connection (max 1; held by claude/slow-holder 0s; 1 waiting: codex/codex-SYNTHETIC_FIXTURE-member). No credit was spent. Wait a minute and press the button again.",
        }
      `);
      await slow.release();
    } finally {
      warn.mockRestore();
    }
  });
});

describe("the console route and the credential path", () => {
  const headers = { Host: "127.0.0.1:47129", "X-AIS-Console": "1", "content-type": "application/json" };
  const consoleApp = (spend: () => Promise<unknown>) => createApp({
    token: "t", port: 47129, startedAt: Date.now(), peerAddress: "127.0.0.1", peerPort: 50000, peerUid: () => process.getuid?.(),
    codexUseReset: spend as never,
  });
  const busy = () => Promise.reject(new HttpError(503, "refresh lock for codex/x: no free guard connection (max 1; held by claude/a 5s; 0 waiting). No credit was spent. Wait a minute and press the button again.", "refresh_lock_busy"));

  test("the console route keeps status 503, the body with its code, and logs the code", async () => {
    const info = spyOn(console, "info").mockImplementation(() => {});
    try {
      const res = await consoleApp(busy).request(`/api/limits/codex/${IDENTITY}/resets/use`, { method: "POST", headers, body: JSON.stringify({ redeemRequestId: REQUEST_ID }) });
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchInlineSnapshot(`
        {
          "code": "refresh_lock_busy",
          "error": "refresh lock for codex/x: no free guard connection (max 1; held by claude/a 5s; 0 waiting). No credit was spent. Wait a minute and press the button again.",
        }
      `);
      const lines = info.mock.calls.map((c) => JSON.parse(String(c[0])) as Record<string, unknown>);
      expect(lines.map((l) => l.event)).toEqual(["codex_reset_request", "codex_reset_outcome"]);
      expect(lines[1]).toMatchObject({ identity: IDENTITY, requestId: REQUEST_ID, outcome: "error", code: "refresh_lock_busy", status: 503 });
    } finally {
      info.mockRestore();
    }
  });

  test("a guard timeout inside creds.get gets the same 503, code and hint", async () => {
    const app = createAdminApp({
      store: new MemoryGatewayStore(), adminToken: ADMIN, now: () => new Date(), instances: { namespaces: [], log() {} }, resetEventLog: () => {},
      spendCodexReset: async (identity) => { throw new GatewayCredentialError("refresh-lock-timeout", "codex", identity); },
    });
    const res = await app.request(`/limits/codex/${IDENTITY}/resets/use`, { method: "POST", headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" }, body: JSON.stringify({ redeemRequestId: REQUEST_ID }) });
    expect(res.status).toBe(503);
    const body = await res.json() as { error: string; code: string };
    expect(body.code).toBe("refresh_lock_busy");
    expect(body.error).toContain("No credit was spent. Wait a minute and press the button again.");
  });

  test("a long holder list is cut at a whole name and keeps its closing bracket", () => {
    const names = Array.from({ length: 12 }, (_, i) => `codex/long-identity-name-${i} 59s`).join(", ");
    const out = guardBusyText(`refresh lock for codex/x: no free guard connection (max 3; held by ${names}; 0 waiting)`);
    expect(out.length).toBeLessThanOrEqual(300);
    expect(out).toMatch(/, \.\.\.\)\. No credit was spent\./);
    expect(out).not.toMatch(/long-identity-name-\d+ 5\.\.\./);
  });
});
