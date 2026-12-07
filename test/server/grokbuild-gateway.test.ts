import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import type { HomeFileKind, HomeFileMeta, HomeFileRow, PutResult } from "../../src/gateway/home-store.ts";
import { GROKBUILD_KEY_FILE, grokbuildFingerprint } from "../../src/identities/grokbuild-key.ts";
import { createApp } from "../../src/server/app.ts";
import { addGatewayIdentity } from "../../src/server/gateway-identities.ts";
import {
  GATEWAY_EDITABLE_TOOLS,
  gatewayGrokbuildAuthEntries,
  gatewayRetireIdentity,
  gatewayWriteGrokbuildKey,
  listGatewayRegistries,
  type GatewayRegistryDeps,
} from "../../src/server/gateway-registry.ts";

interface Row {
  content: Buffer;
  account: string | null;
  kind: HomeFileKind;
  version: number;
}

/** In-memory gateway HomeStore double implementing versioned compare-and-swap (no host disk writes). */
function memStore() {
  const rows = new Map<string, Row>();
  let counter = 0;
  const meta = (path: string, r: Row): HomeFileMeta => ({
    path,
    account: r.account,
    kind: r.kind,
    sha256: createHash("sha256").update(r.content).digest("hex"),
    version: r.version,
  });
  const store: NonNullable<GatewayRegistryDeps["store"]> = {
    list: async () => [...rows].map(([p, r]) => meta(p, r)),
    get: async (paths) => paths.flatMap((p): HomeFileRow[] => (rows.has(p) ? [{ ...meta(p, rows.get(p)!), content: rows.get(p)!.content }] : [])),
    put: async (path, content, opts): Promise<PutResult> => {
      const cur = rows.get(path);
      const exp = opts.expectedVersion;
      const ok = exp === undefined || (exp === null ? cur === undefined : cur?.version === exp);
      if (!ok) return { ok: false, ...(cur ? { current: meta(path, cur) } : {}) };
      rows.set(path, { content, account: opts.account, kind: opts.kind, version: ++counter });
      return { ok: true, version: counter };
    },
    close: async () => undefined,
  };
  return { store, rows, text: (path: string) => rows.get(path)?.content.toString("utf8") };
}

describe("grokbuild console DB-first operator login ingestion", () => {
  const KEY = "SYNTHETIC_FIXTURE-grokbuild-console-key-0001";

  test("adds grokbuild identity, ingests write-only API key into gateway DB store, reports fingerprint, and purges on retire", async () => {
    const mem = memStore();
    const deps: GatewayRegistryDeps = { store: mem.store };

    expect((GATEWAY_EDITABLE_TOOLS as readonly string[]).includes("grokbuild")).toBe(true);

    // 1. Add account in gateway registry (derived row `.ais/grokbuild/identities.json`).
    const added = await addGatewayIdentity("grokbuild", { name: "dynacom", label: "Dynacom" }, deps);
    expect(added.tool).toBe("grokbuild");
    expect(added.identity.name).toBe("dynacom");
    expect(mem.text(".ais/grokbuild/identities.json")).toContain('"dynacom"');

    // Pool membership is refused (grokbuild has no swap pools).
    await expect(addGatewayIdentity("grokbuild", { name: "other", label: "Other", pool: "p" }, deps)).rejects.toThrow(/no swap pools/);

    // Listed in gateway registries as readOnly.
    const listed = await listGatewayRegistries(deps);
    const gbReg = listed.registries.find((r) => r.toolName === "grokbuild");
    expect(gbReg?.readOnly).toBe(true);
    expect(gbReg?.identities.map((i) => i.name)).toEqual(["dynacom"]);

    // 2. Before key ingestion: Auth page entry reports missing.
    expect(await gatewayGrokbuildAuthEntries(deps)).toMatchObject([
      { toolName: "grokbuild", identity: "dynacom", kind: "apikey", state: "missing", fixable: ["grokbuild-key"] },
    ]);

    // 3. Operator ingests key through Console POST /api/auth/grokbuild-key (write-only, returns fingerprint only).
    const app = createApp({
      token: "t",
      port: 47129,
      startedAt: Date.now(),
      peerAddress: "127.0.0.1",
      peerPort: 50000,
      peerUid: () => process.getuid?.(),
      gatewayRegistry: deps,
    });
    const res = await app.request("/api/auth/grokbuild-key", {
      method: "POST",
      headers: { Host: "127.0.0.1:47129", "X-AIS-Console": "1", "content-type": "application/json" },
      body: JSON.stringify({ identity: "dynacom", apiKey: KEY, email: "ops@example.test" }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toEqual({ ok: true, fingerprint: grokbuildFingerprint(KEY) });
    expect(JSON.stringify(body)).not.toContain(KEY);

    // Verify stored row exists in DB store under `.ais/gateway-members/grokbuild/dynacom/api-key.json`.
    const rows = await mem.store.list(0);
    const keyMeta = rows.find((m) => m.account === "grokbuild/dynacom" && m.path.endsWith(`/${GROKBUILD_KEY_FILE}`));
    expect(keyMeta?.kind).toBe("login");

    // 4. Auth page entry now reports ok with fingerprint only.
    const okEntries = await gatewayGrokbuildAuthEntries(deps);
    expect(okEntries).toMatchObject([
      { toolName: "grokbuild", identity: "dynacom", kind: "apikey", state: "ok", fixable: ["grokbuild-key"] },
    ]);
    expect(okEntries[0]!.detail).toContain(grokbuildFingerprint(KEY));
    expect(okEntries[0]!.detail).not.toContain(KEY);

    // 5. Expired key reports state "expired".
    await gatewayWriteGrokbuildKey("dynacom", KEY, { apiKeyExpiresAtMs: 1_000 }, deps);
    expect(await gatewayGrokbuildAuthEntries(deps)).toMatchObject([
      { toolName: "grokbuild", identity: "dynacom", state: "expired" },
    ]);

    // 6. Retiring purges/tombstones the stored key row.
    const retired = await gatewayRetireIdentity("grokbuild", "dynacom", deps);
    expect(retired.identities[0]!.retired).toBe(true);
    expect(await gatewayGrokbuildAuthEntries(deps)).toEqual([]);
  });

  test("POST /api/auth/grokbuild-key refuses when console is not in gateway mode", async () => {
    const app = createApp({
      token: "t",
      port: 47129,
      startedAt: Date.now(),
      peerAddress: "127.0.0.1",
      peerPort: 50000,
      peerUid: () => process.getuid?.(),
      gatewayRegistry: { enabled: false },
    });
    const res = await app.request("/api/auth/grokbuild-key", {
      method: "POST",
      headers: { Host: "127.0.0.1:47129", "X-AIS-Console": "1", "content-type": "application/json" },
      body: JSON.stringify({ identity: "dynacom", apiKey: KEY }),
    });
    expect(res.status).toBe(503);
  });
});
