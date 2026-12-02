import { afterEach, beforeEach, expect, test } from "bun:test";
import { createECDH, randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HomeFileKind, HomeFileRow, PutResult } from "../../src/gateway/home-store.ts";
import { setPushStateStore, type PushStateStore } from "../../src/server/push-state.ts";
import { ResetExpiryNotifier } from "../../src/server/reset-expiry-push.ts";
import { addSubscription, hasSubscription, loadSubscriptions, loadVapid, removeSubscription, sendToAll } from "../../src/server/web-push.ts";

/** An in-memory HomeStore with the real compare-and-swap contract. */
class FakeStore implements PushStateStore {
  rows = new Map<string, { content: Buffer; version: number; kind: HomeFileKind }>();
  /** Writes to refuse before one succeeds: simulates a rival replica writing first (HTTP 409). */
  conflicts = 0;
  private next = 1;
  async get(paths: string[]): Promise<HomeFileRow[]> {
    return paths.flatMap((path) => {
      const r = this.rows.get(path);
      return r ? [{ path, account: null, kind: r.kind, sha256: "", version: r.version, content: r.content }] : [];
    });
  }
  async put(path: string, content: Buffer, opts: { account: string | null; kind: HomeFileKind; expectedVersion?: number | null }): Promise<PutResult> {
    const cur = this.rows.get(path);
    if (this.conflicts > 0) {
      this.conflicts--;
      this.rows.set(path, { content: cur?.content ?? Buffer.from("{}"), version: this.next++, kind: opts.kind });
      return { ok: false };
    }
    if ((opts.expectedVersion ?? null) !== (cur?.version ?? null)) return { ok: false };
    const version = this.next++;
    this.rows.set(path, { content, version, kind: opts.kind });
    return { ok: true, version };
  }
}

const dirs: string[] = [];
const saved = { ...process.env };
beforeEach(() => {
  const home = mkdtempSync(join(tmpdir(), "ais-push-gw-"));
  dirs.push(home);
  process.env.AIS_WEB_STATE_DIR = join(home, "web");
  process.env.AIS_WEB_PUSH_STATE_DIR = join(home, "push");
});
afterEach(() => {
  setPushStateStore(undefined);
  // Restore in place. Replacing `process.env` with a plain object detaches Bun's TZ hook, so later `withTz` calls do nothing.
  for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
  Object.assign(process.env, saved);
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function sub(label: string) {
  const key = createECDH("prime256v1");
  return { endpoint: `https://push.example.com/send/SYNTHETIC_FIXTURE_${label}`, keys: { p256dh: key.generateKeys().toString("base64url"), auth: randomBytes(16).toString("base64url") } };
}
const diskEmpty = () => ["web", "push"].every((n) => !existsSync(join(dirs[0]!, n)) || readdirSync(join(dirs[0]!, n)).length === 0);

test("gateway mode keeps VAPID keys and subscriptions in the store as derived rows and writes no file", async () => {
  const store = new FakeStore();
  setPushStateStore(store);
  const vapid = await loadVapid();
  expect((await loadVapid()).publicKey).toBe(vapid.publicKey);
  const a = sub("a");
  const b = sub("b");
  expect(await addSubscription(a, "https://console.example.com")).toBe(1);
  expect(await addSubscription(b, undefined)).toBe(2);
  expect(await hasSubscription(a.endpoint)).toBe(true);
  expect(await removeSubscription(a.endpoint)).toBe(true);
  expect((await loadSubscriptions()).map((s) => s.endpoint)).toEqual([b.endpoint]);
  expect([...store.rows.keys()].sort()).toEqual(["console/push/push-subscriptions.json", "console/push/push-vapid.json"]);
  expect([...store.rows.values()].every((r) => r.kind === "derived")).toBe(true);
  expect(diskEmpty()).toBe(true);
});

test("a lost compare-and-swap race retries and keeps the rival's write", async () => {
  const store = new FakeStore();
  setPushStateStore(store);
  await addSubscription(sub("a"), undefined);
  store.conflicts = 2;
  expect(await addSubscription(sub("b"), undefined)).toBe(2);
  expect((await loadSubscriptions()).length).toBe(2);
});

test("send drops a gone subscription from the store", async () => {
  const store = new FakeStore();
  setPushStateStore(store);
  await addSubscription(sub("a"), undefined);
  const result = await sendToAll({ title: "t", body: "b" }, { fetchImpl: (async () => new Response(null, { status: 410 })) as unknown as typeof fetch });
  expect(result.removed).toBe(1);
  expect(await loadSubscriptions()).toEqual([]);
  expect(diskEmpty()).toBe(true);
});

test("reset-expiry and pool state go to the store, never to disk", async () => {
  const store = new FakeStore();
  setPushStateStore(store);
  await addSubscription(sub("a"), undefined);
  const now = Date.parse("2030-01-01T00:00:00Z");
  const endsAt = new Date(now + 2 * 24 * 3600 * 1000).toISOString();
  const notifier = new ResetExpiryNotifier({
    now: () => now,
    log: () => {},
    scanLimits: async () => ({
      ok: true,
      payload: { results: [{ provider: "anthropic", toolName: "claude", identity: { name: "sample" }, manualReset: { grants: [{ id: "g1", label: "Weekly", resetsLeft: 1, endsAt }] } }] as never },
    }),
    scanPoolThresholds: async () => [{ tool: "codex", pool: "sample pool", percent: 90, complete: true, observedAt: 1 }],
    reviewPoolReset: async () => ({ availability: "available" }) as never,
    send: async () => ({ sent: 1, removed: 0, failed: 0 }),
  });
  expect(await notifier.tick()).toBe(1);
  expect(await notifier.tick()).toBe(0);
  expect(await notifier.tickPools()).toBe(1);
  expect(await notifier.tickPools()).toBe(0);
  expect(store.rows.has("console/push/reset-expiry-push.json")).toBe(true);
  expect(store.rows.has("console/push/pool-threshold-push.json")).toBe(true);
  expect(diskEmpty()).toBe(true);
});

test("local mode (no store) still writes the JSON files", async () => {
  setPushStateStore(null);
  await addSubscription(sub("a"), undefined);
  expect((await loadSubscriptions()).length).toBe(1);
  expect(existsSync(join(dirs[0]!, "push", "push-subscriptions.json"))).toBe(true);
});
