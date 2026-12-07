import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256Hex, type HomeFileKind, type HomeFileRow, type PgHomeStore, type PutResult } from "../../src/gateway/home-store.ts";
import { makeOpencodeRefresher } from "../../src/server/auth-refresh.ts";

/** A renewed OpenCode Console grant reaches the credential store at once, with no host-sync import running. */

const NOW = 1_800_000_000_000;
const DAY = 86_400_000;
const KEY_ROW = "xhome/opencode/data/opencode/ais-gateway-key.json";
let root = "";
let configDir = "";

class FakeStore {
  rows = new Map<string, HomeFileRow>();
  fail = false;
  private version = 0;
  async get(paths: string[]): Promise<HomeFileRow[]> {
    return paths.flatMap((p) => (this.rows.has(p) ? [this.rows.get(p)!] : []));
  }
  async put(path: string, content: Buffer, opts: { account: string | null; kind: HomeFileKind; expectedVersion?: number | null }): Promise<PutResult> {
    if (this.fail) throw new Error("store down");
    const cur = this.rows.get(path);
    if ((opts.expectedVersion === null && cur) || (typeof opts.expectedVersion === "number" && cur?.version !== opts.expectedVersion)) return { ok: false };
    this.version += 1;
    this.rows.set(path, { path, account: opts.account, kind: opts.kind, sha256: sha256Hex(content), version: this.version, content });
    return { ok: true, version: this.version };
  }
  async close(): Promise<void> {}
}

function seed(expires: number): void {
  const db = new Database(join(configDir, "data", "opencode", "opencode.db"), { create: true });
  db.run("CREATE TABLE credential (id TEXT, integration_id TEXT, label TEXT, value TEXT, connector_id TEXT, method_id TEXT, active INTEGER, time_created INTEGER, time_updated INTEGER)");
  const value = { type: "oauth", methodID: "device", access: "SYNTHETIC_FIXTURE-oc-access-0001", refresh: "SYNTHETIC_FIXTURE-oc-refresh-0001", expires, metadata: { server: "https://console.example.test/console", orgID: "org-1" } };
  db.run("INSERT INTO credential VALUES ('cred-oauth','opencode','Default', ?, NULL, NULL, 1, 2, 2)", [JSON.stringify(value)]);
  db.close();
}

const okFetch = (async () =>
  new Response(JSON.stringify({ access_token: "SYNTHETIC_FIXTURE-oc-access-0002", refresh_token: "SYNTHETIC_FIXTURE-oc-refresh-0002", expires_in: 30 * 86_400 }), {
    status: 200,
    headers: { "content-type": "application/json" },
  })) as unknown as typeof fetch;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "oc-push-"));
  configDir = join(root, "xhome", "opencode");
  await mkdir(join(configDir, "data", "opencode"), { recursive: true });
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const ctx = { force: false, lastSuccessAt: null, expiryWindowHours: 72 };
const identity = () => ({ name: "oc1", label: "oc1", configDir });

describe("OpenCode Console renewal reaches the database", () => {
  test("a renewed grant is written to the derived row, no import involved", async () => {
    seed(NOW + DAY);
    const store = new FakeStore();
    const refresher = makeOpencodeRefresher({ fetch: okFetch, now: () => NOW, push: { root, home: root, store: store as unknown as PgHomeStore } });
    const r = await refresher(identity(), ctx);
    expect(String(r)).toContain("renewed");
    const row = store.rows.get(KEY_ROW)!;
    expect(row.kind).toBe("derived");
    expect(row.account).toBe("opencode/oc1");
    expect(JSON.parse(row.content.toString("utf8"))["opencode-go"].key).toBe("SYNTHETIC_FIXTURE-oc-access-0002");
  });

  test("a failed push is a loud error and the next pass pushes it again", async () => {
    seed(NOW + DAY);
    const store = new FakeStore();
    store.fail = true;
    const refresher = makeOpencodeRefresher({ fetch: okFetch, now: () => NOW, push: { root, home: root, store: store as unknown as PgHomeStore } });
    await expect(refresher(identity(), ctx)).rejects.toThrow(/database/);
    expect(store.rows.size).toBe(0);
    store.fail = false;
    await refresher(identity(), ctx); // the host copy is fresh now: no renewal, the push is retried
    expect(JSON.parse(store.rows.get(KEY_ROW)!.content.toString("utf8"))["opencode-go"].key).toBe("SYNTHETIC_FIXTURE-oc-access-0002");
  });
});
