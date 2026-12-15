import { beforeAll, describe, expect, test } from "bun:test";
import { Encrypter } from "age-encryption";
import { sessionsRestoreFromEnv } from "../../src/cli/gateway/dispatch.ts";
import { createAdminApp } from "../../src/gateway/admin.ts";
import { PrometheusMetrics } from "../../src/gateway/metrics.ts";
import { startGateway } from "../../src/gateway/serve.ts";
import { PartReadError, type PartSource } from "../../src/gateway/sessions/part-reader.ts";
import type { SessionPartRow, SessionRestoreFile, SessionsRestoreStore } from "../../src/gateway/sessions/session-store.ts";
import { MemoryGatewayStore } from "../../src/gateway/store.ts";
import { FakeObjects, makeKeys, sha, type Keys } from "./sessions-enrich-kit.ts";

const ADMIN = "adm-test-value-0001-0123456789abcdef";
const INGEST = "ing-test-value-0002-0123456789abcdef";
const RESTORE = "rst-test-value-0003-0123456789abcdef";
const NOW = new Date("2026-11-28T10:00:00.000Z");
const enc = new TextEncoder();

let keys: Keys;
beforeAll(async () => {
  keys = await makeKeys();
});

interface Stored {
  file: SessionRestoreFile;
  /** Rows by generation, for the part route. A generation that is not current still serves its parts. */
  generations: Map<number, SessionPartRow[]>;
}

/** Index of fake sessions, keyed `kind/ref`. */
class FakeRestoreStore implements SessionsRestoreStore {
  readonly sessions = new Map<string, Stored>();
  failWith: Error | undefined;
  async restoreFile(kind: string, ref: string) {
    if (this.failWith) throw this.failWith;
    return this.sessions.get(`${kind}/${ref}`)?.file ?? null;
  }
  async restorePart(kind: string, ref: string, generation: number, start: number) {
    if (this.failWith) throw this.failWith;
    return this.sessions.get(`${kind}/${ref}`)?.generations.get(generation)?.find((p) => p.startOffset === start) ?? null;
  }
}

/** Encrypts `texts` as consecutive parts of one generation and registers the session. */
async function addSession(store: FakeRestoreStore, objects: FakeObjects, texts: string[], over: { kind?: string; ref?: string; generation?: number; paths?: SessionRestoreFile["paths"] } = {}) {
  const kind = over.kind ?? "claude";
  const ref = over.ref ?? "sess-1";
  const generation = over.generation ?? 0;
  const parts: SessionPartRow[] = [];
  let at = 0;
  for (const t of texts) {
    const plain = enc.encode(t);
    const e = new Encrypter();
    e.addRecipient(keys.recipient);
    const stored = await e.encrypt(Bun.gzipSync(plain));
    const key = `objects/v1/${kind}/x/g${generation}/${at}-${at + plain.length}.gz.age`;
    objects.objects.set(key, stored);
    parts.push({ startOffset: at, endOffset: at + plain.length, lines: t.split("\n").length - 1, plainBytes: plain.length, objectBytes: stored.length, plainSha256: sha(plain), objectKey: key });
    at += plain.length;
  }
  const file: SessionRestoreFile = {
    generation,
    committedBytes: at,
    committedLines: parts.reduce((n, p) => n + p.lines, 0),
    headSha256: sha("head"),
    updatedAt: NOW.getTime(),
    parts,
    paths: over.paths ?? [{ node: "node-a", root: "/data/pool", relPath: `projects/p/${ref}.jsonl` }],
  };
  const cur = store.sessions.get(`${kind}/${ref}`);
  const generations = cur?.generations ?? new Map<number, SessionPartRow[]>();
  generations.set(generation, parts);
  store.sessions.set(`${kind}/${ref}`, { file: !cur || generation >= cur.file.generation ? file : cur.file, generations });
  return parts;
}

function build(over: { restore?: boolean; ingest?: boolean; store?: FakeRestoreStore; source?: PartSource; identity?: string } = {}) {
  const metrics = new PrometheusMetrics({ ledgerDepth: () => 0, ledgerDropped: () => 0 });
  const store = over.store ?? new FakeRestoreStore();
  const objects = new FakeObjects();
  const app = createAdminApp({
    store: new MemoryGatewayStore(),
    adminToken: ADMIN,
    now: () => NOW,
    metrics,
    ...(over.ingest ? { sessions: { token: INGEST, store: { cursors: async () => [], ingest: async () => { throw new Error("no"); }, hold: async () => { throw new Error("no"); }, ping: async () => {} }, now: () => NOW, metrics } } : {}),
    ...(over.restore === false ? {} : { sessionsRestore: { token: RESTORE, store, source: over.source ?? objects, identity: over.identity ?? keys.identity, metrics } }),
  });
  const get = (path: string, token: string | null = RESTORE) => app.request(`http://admin.test${path}`, { headers: token ? { authorization: `Bearer ${token}` } : {} });
  const q = (kind: string, ref: string) => `kind=${kind}&ref=${encodeURIComponent(ref)}`;
  return { app, get, q, store, objects, metrics };
}

describe("session restore: token scope and switch", () => {
  test("no token, a wrong token and the ingest token get 401 on both routes", async () => {
    const h = build({ ingest: true });
    await addSession(h.store, h.objects, ["a\n"]);
    for (const token of [null, "wrong", `${RESTORE}x`, INGEST]) {
      expect((await h.get(`/sessions/v1/restore?${h.q("claude", "sess-1")}`, token)).status).toBe(401);
      expect((await h.get(`/sessions/v1/restore/part?${h.q("claude", "sess-1")}&generation=0&start=0`, token)).status).toBe(401);
    }
    expect(h.metrics.render()).toMatch(/ais_sessions_restore_requests_total\{route="manifest",outcome="auth"\} 4/);
    expect(h.metrics.render()).toMatch(/ais_sessions_restore_requests_total\{route="part",outcome="auth"\} 4/);
  });

  test("the restore token opens the two GET routes and nothing else", async () => {
    const h = build({ ingest: true });
    await addSession(h.store, h.objects, ["a\n"]);
    expect((await h.get(`/sessions/v1/restore?${h.q("claude", "sess-1")}`)).status).toBe(200);
    for (const [method, path] of [
      ["GET", "/sessions/v1/ping"],
      ["POST", "/sessions/v1/cursors"],
      ["POST", "/sessions/v1/ingest"],
      ["POST", "/sessions/v1/restore"],
      ["POST", "/sessions/v1/restore/part"],
      ["GET", "/sessions/v1/restore/other"],
      ["GET", "/sessions/v1/restorex"],
      ["GET", "/apps"],
      ["GET", "/limits"],
      ["GET", "/favourites"],
      ["GET", "/store/files"],
      ["GET", "/sessions"],
    ] as const) {
      const res = await h.app.request(`http://admin.test${path}`, { method, headers: { authorization: `Bearer ${RESTORE}` }, ...(method === "POST" ? { body: "{}" } : {}) });
      expect({ path, method, status: res.status }).toEqual({ path, method, status: 401 });
    }
  });

  test("the admin token opens the restore routes", async () => {
    const h = build();
    await addSession(h.store, h.objects, ["a\n"]);
    expect((await h.get(`/sessions/v1/restore?${h.q("claude", "sess-1")}`, ADMIN)).status).toBe(200);
  });

  test("with no restore token set the routes answer 404 to the admin token and 401 to the rest", async () => {
    const h = build({ restore: false, ingest: true });
    expect((await h.get("/sessions/v1/restore?kind=claude&ref=x", ADMIN)).status).toBe(404);
    expect((await h.get("/sessions/v1/restore/part?kind=claude&ref=x&generation=0&start=0", ADMIN)).status).toBe(404);
    expect((await h.get("/sessions/v1/restore?kind=claude&ref=x", INGEST)).status).toBe(401);
    expect((await h.get("/sessions/v1/restore?kind=claude&ref=x", RESTORE)).status).toBe(401);
  });

  test("sessionsRestoreFromEnv: off while the token is unset", () => {
    expect(sessionsRestoreFromEnv({})).toBeUndefined();
    expect(sessionsRestoreFromEnv({ AIS_GATEWAY_SESSIONS_RESTORE_TOKEN: "  " })).toBeUndefined();
    expect(sessionsRestoreFromEnv({ AIS_GATEWAY_SESSIONS_RESTORE_TOKEN: ` ${RESTORE} ` })).toEqual({ token: RESTORE });
  });

  test("the gateway refuses to start with a short restore token, or one equal to the admin or ingest token", async () => {
    const start = (token: string) => startGateway({ port: 0, adminPort: 0, databaseUrl: "postgres://unused", adminToken: ADMIN, sessions: { token: INGEST }, sessionsRestore: { token } }, {});
    expect(await start("short").then(() => undefined, (e: Error) => e.message)).toContain("AIS_GATEWAY_SESSIONS_RESTORE_TOKEN");
    expect(await start(ADMIN).then(() => undefined, (e: Error) => e.message)).toContain("must differ from the admin token");
    expect(await start(INGEST).then(() => undefined, (e: Error) => e.message)).toContain("must differ from the ingest token");
  });
});

describe("session restore: manifest", () => {
  test("answers the current generation with contiguous parts and every path", async () => {
    const h = build();
    const paths = [
      { node: "node-a", root: "/data/pool", relPath: "projects/p/sess-1.jsonl" },
      { node: "node-b", root: "/home/agent", relPath: "projects/q/sess-1.jsonl" },
    ];
    const parts = await addSession(h.store, h.objects, ["one\ntwo\n", "three\n", "four\nfive\nsix\n"], { paths });
    const res = await h.get(`/sessions/v1/restore?${h.q("claude", "sess-1")}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toEqual({
      kind: "claude",
      sessionRef: "sess-1",
      generation: 0,
      totalBytes: 8 + 6 + 14,
      totalLines: 6,
      headSha256: sha("head"),
      updatedAt: NOW.toISOString(),
      parts: parts.map((p) => ({ startOffset: p.startOffset, endOffset: p.endOffset, plainBytes: p.plainBytes, plainSha256: p.plainSha256 })),
      paths,
    });
    const list = body.parts as Array<{ startOffset: number; endOffset: number }>;
    expect(list[0]!.startOffset).toBe(0);
    list.slice(1).forEach((p, i) => expect(p.startOffset).toBe(list[i]!.endOffset));
    expect(body.totalBytes).toBe(list[list.length - 1]!.endOffset);
    // The manifest holds no object key and no secret.
    expect(JSON.stringify(body)).not.toContain("objects/v1");
  });

  test("a sub-agent ref with a slash is a valid ref, and codex sessions work", async () => {
    const h = build();
    await addSession(h.store, h.objects, ["x\n"], { ref: "parent-1/agent-7" });
    await addSession(h.store, h.objects, ["y\n"], { kind: "codex", ref: "rollout-1" });
    const a = await h.get(`/sessions/v1/restore?${h.q("claude", "parent-1/agent-7")}`);
    expect(a.status).toBe(200);
    expect(((await a.json()) as { sessionRef: string }).sessionRef).toBe("parent-1/agent-7");
    expect((await h.get(`/sessions/v1/restore?${h.q("codex", "rollout-1")}`)).status).toBe(200);
  });

  test("a generation above 0 is the current one: the manifest names it and its parts", async () => {
    const h = build();
    await addSession(h.store, h.objects, ["old1\n", "old2\n"], { generation: 0 });
    const parts = await addSession(h.store, h.objects, ["new\n"], { generation: 3 });
    const body = (await (await h.get(`/sessions/v1/restore?${h.q("claude", "sess-1")}`)).json()) as { generation: number; totalBytes: number; parts: unknown[] };
    expect(body.generation).toBe(3);
    expect(body.totalBytes).toBe(4);
    expect(body.parts).toHaveLength(1);
    const res = await h.get(`/sessions/v1/restore/part?${h.q("claude", "sess-1")}&generation=3&start=${parts[0]!.startOffset}`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("new\n");
  });

  test("an unknown session is 404 unknown_session", async () => {
    const h = build();
    const res = await h.get(`/sessions/v1/restore?${h.q("claude", "nope")}`);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "unknown_session" });
    expect(h.metrics.render()).toMatch(/ais_sessions_restore_requests_total\{route="manifest",outcome="unknown"\} 1/);
  });

  test("bad parameters are 400", async () => {
    const h = build();
    for (const path of ["/sessions/v1/restore", "/sessions/v1/restore?kind=claude", "/sessions/v1/restore?kind=unknown-tool&ref=x", "/sessions/v1/restore?kind=claude&ref=a%00b", `/sessions/v1/restore?kind=claude&ref=${"x".repeat(513)}`]) {
      expect({ path: path.slice(0, 60), status: (await h.get(path)).status }).toEqual({ path: path.slice(0, 60), status: 400 });
    }
  });

  test("an index with a gap is refused with 502 and counted", async () => {
    const h = build();
    const parts = await addSession(h.store, h.objects, ["aa\n", "bb\n"]);
    h.store.sessions.get("claude/sess-1")!.file.parts = [parts[0]!, { ...parts[1]!, startOffset: 4, endOffset: 7 }];
    const res = await h.get(`/sessions/v1/restore?${h.q("claude", "sess-1")}`);
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: "index_inconsistent" });
    expect(h.metrics.render()).toMatch(/ais_sessions_restore_errors_total\{kind="store"\} 1/);
  });

  test("a database that is down is 503 with retry-after", async () => {
    const h = build();
    h.store.failWith = new Error("connection refused");
    const res = await h.get(`/sessions/v1/restore?${h.q("claude", "sess-1")}`);
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe("5");
    expect(JSON.stringify(await res.json())).not.toContain("refused");
  });
});

describe("session restore: part", () => {
  test("streams the decrypted plain bytes with the checksum header and the exact length", async () => {
    const h = build();
    const parts = await addSession(h.store, h.objects, ["héllo\nwörld\n", "second\n"]);
    for (const p of parts) {
      const res = await h.get(`/sessions/v1/restore/part?${h.q("claude", "sess-1")}&generation=0&start=${p.startOffset}`);
      expect(res.status).toBe(200);
      expect(res.headers.get("x-plain-sha256")).toBe(p.plainSha256);
      expect(res.headers.get("content-length")).toBe(String(p.plainBytes));
      const bytes = new Uint8Array(await res.arrayBuffer());
      expect(bytes.byteLength).toBe(p.plainBytes);
      expect(sha(bytes)).toBe(p.plainSha256);
    }
    const first = await (await h.get(`/sessions/v1/restore/part?${h.q("claude", "sess-1")}&generation=0&start=0`)).text();
    expect(first).toBe("héllo\nwörld\n");
    expect(h.metrics.render()).toMatch(/ais_sessions_restore_bytes_total 35/);
    expect(h.metrics.render()).toMatch(/ais_sessions_restore_requests_total\{route="part",outcome="ok"\} 3/);
    expect(h.metrics.render()).toContain("ais_sessions_restore_seconds_count 3");
  });

  test("a part whose bytes differ from the stored checksum is refused with 502 and no byte is sent", async () => {
    const h = build();
    const parts = await addSession(h.store, h.objects, ["good\n"]);
    // The index says another hash than the object holds.
    h.store.sessions.get("claude/sess-1")!.generations.set(0, [{ ...parts[0]!, plainSha256: sha("something else") }]);
    const res = await h.get(`/sessions/v1/restore/part?${h.q("claude", "sess-1")}&generation=0&start=0`);
    expect(res.status).toBe(502);
    expect(res.headers.get("x-plain-sha256")).toBeNull();
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ error: "part_unavailable", reason: "checksum" });
    expect(text).not.toContain("good");
    expect(h.metrics.render()).toMatch(/ais_sessions_restore_errors_total\{kind="checksum"\} 1/);
    expect(h.metrics.render()).toMatch(/ais_sessions_restore_requests_total\{route="part",outcome="error"\} 1/);
    expect(h.metrics.render()).not.toMatch(/ais_sessions_restore_bytes_total [1-9]/);
  });

  test("a wrong recorded length is refused the same way", async () => {
    const h = build();
    const parts = await addSession(h.store, h.objects, ["good\n"]);
    h.store.sessions.get("claude/sess-1")!.generations.set(0, [{ ...parts[0]!, plainBytes: parts[0]!.plainBytes + 1 }]);
    const res = await h.get(`/sessions/v1/restore/part?${h.q("claude", "sess-1")}&generation=0&start=0`);
    expect(res.status).toBe(502);
    expect(((await res.json()) as { reason: string }).reason).toBe("checksum");
  });

  test("a missing object is 502 (store) and counted", async () => {
    const h = build();
    const parts = await addSession(h.store, h.objects, ["good\n"]);
    h.objects.objects.delete(parts[0]!.objectKey);
    const res = await h.get(`/sessions/v1/restore/part?${h.q("claude", "sess-1")}&generation=0&start=0`);
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: "part_unavailable", reason: "store" });
    expect(h.metrics.render()).toMatch(/ais_sessions_restore_errors_total\{kind="store"\} 1/);
  });

  test("an object store failure is 502 (store)", async () => {
    const source: PartSource = { read: async () => { throw new PartReadError("fetch", "the part object could not be read"); } };
    const h = build({ source });
    await addSession(h.store, h.objects, ["good\n"]);
    const res = await h.get(`/sessions/v1/restore/part?${h.q("claude", "sess-1")}&generation=0&start=0`);
    expect(res.status).toBe(502);
    expect(((await res.json()) as { reason: string }).reason).toBe("store");
  });

  test("a wrong age identity is 502 (decrypt) and nothing is sent", async () => {
    const other = await makeKeys();
    const objects = new FakeObjects();
    const h2 = build({ identity: other.identity, source: objects });
    await addSession(h2.store, objects, ["good\n"]);
    const res = await h2.get(`/sessions/v1/restore/part?${h2.q("claude", "sess-1")}&generation=0&start=0`);
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: "part_unavailable", reason: "decrypt" });
    expect(h2.metrics.render()).toMatch(/ais_sessions_restore_errors_total\{kind="decrypt"\} 1/);
  });

  test("an unknown part is 404 unknown_part, and bad parameters are 400", async () => {
    const h = build();
    await addSession(h.store, h.objects, ["good\n"]);
    const res = await h.get(`/sessions/v1/restore/part?${h.q("claude", "sess-1")}&generation=0&start=3`);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "unknown_part" });
    expect((await h.get(`/sessions/v1/restore/part?${h.q("claude", "sess-1")}&generation=1&start=0`)).status).toBe(404);
    for (const tail of ["", "&generation=0", "&start=0", "&generation=-1&start=0", "&generation=x&start=0", "&generation=0&start=1.5", "&generation=2147483648&start=0"]) {
      expect({ tail, status: (await h.get(`/sessions/v1/restore/part?${h.q("claude", "sess-1")}${tail}`)).status }).toEqual({ tail, status: 400 });
    }
    expect((await h.get("/sessions/v1/restore/part?kind=unknown-tool&ref=x&generation=0&start=0")).status).toBe(400);
  });

  test("metrics hold no path, session id or token", async () => {
    const h = build();
    await addSession(h.store, h.objects, ["good\n"]);
    await h.get(`/sessions/v1/restore?${h.q("claude", "sess-1")}`);
    await h.get(`/sessions/v1/restore/part?${h.q("claude", "sess-1")}&generation=0&start=0`);
    await h.get(`/sessions/v1/restore?${h.q("claude", "sess-1")}`, "wrong");
    const text = h.metrics.render();
    const lines = text.split("\n").filter((l) => l.includes("ais_sessions_restore"));
    expect(lines.length).toBeGreaterThan(5);
    for (const l of lines) {
      expect(l).not.toContain("sess-1");
      expect(l).not.toContain("projects/");
      expect(l).not.toContain(RESTORE);
    }
  });
});
