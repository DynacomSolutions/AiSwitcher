import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runBrowserUpload } from "../../src/cli/browser/upload.ts";

let root: string;
let reg: string;
let cfg: string;
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "ais-upload-test-"));
  cfg = join(root, "ids", "work");
  mkdirSync(cfg, { recursive: true });
  writeFileSync(join(cfg, "ais-browser-token"), "SYNTHETIC_FIXTURE-tok\n");
  writeFileSync(join(root, "a.txt"), "hello");
  reg = join(root, "identities.json");
  writeFileSync(reg, JSON.stringify({ version: 1, identities: [{ name: "work", label: "w", configDir: cfg }] }));
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

interface Seen { url: string; auth: string | null; body: any }
function deps(seen: Seen[], reply: unknown = { id: "1", ok: true, content: [{ type: "text", text: "uploaded 1 file" }] }, status = 200) {
  const out: string[] = [];
  return {
    out,
    d: {
      env: { CLAUDE_CONFIG_DIR: cfg } as NodeJS.ProcessEnv,
      registryPath: () => reg,
      gatewayUrl: async () => "https://gw.example.test/gateway/",
      out: (l: string) => out.push(l),
      fetch: (async (url: string, init: RequestInit) => {
        seen.push({ url, auth: new Headers(init.headers).get("authorization"), body: JSON.parse(String(init.body)) });
        return new Response(JSON.stringify(reply), { status });
      }) as unknown as typeof fetch,
    },
  };
}

test("posts one upload_file call with file content and the session id", async () => {
  const seen: Seen[] = [];
  const { d, out } = deps(seen);
  const ok = await runBrowserUpload(["--session", "sess-1", "--tab", "4", "--ref", "ref_2", "--browser", "work-chrome", join(root, "a.txt")], d);
  expect(ok).toBe(true);
  expect(out).toEqual(["uploaded 1 file"]);
  expect(seen).toHaveLength(1);
  expect(seen[0]!.url).toBe("https://gw.example.test/gateway/browser/call");
  expect(seen[0]!.auth).toBe("Bearer SYNTHETIC_FIXTURE-tok");
  expect(seen[0]!.body).toMatchObject({ browser: "work-chrome", session: { id: "sess-1", identity: "work" }, tool: "upload_file", args: { tabId: 4, ref: "ref_2" } });
  expect(seen[0]!.body.args.files).toEqual([{ name: "a.txt", mimeType: "text/plain", data: Buffer.from("hello").toString("base64") }]);
  expect(seen[0]!.body.args.paths).toBeUndefined();
});

test("--label is sent as the session label, and without it the label is empty", async () => {
  const seen: Seen[] = [];
  const { d } = deps(seen);
  await runBrowserUpload(["--session", "s", "--label", "My chat", "--tab", "1", "--ref", "r", join(root, "a.txt")], d);
  await runBrowserUpload(["--session", "s", "--tab", "1", "--ref", "r", join(root, "a.txt")], d);
  expect(seen[0]!.body.session.label).toBe("My chat");
  expect(seen[1]!.body.session.label).toBe("");
});

test("coordinate form, and a tool failure returns false", async () => {
  const seen: Seen[] = [];
  const { d, out } = deps(seen, { id: "1", ok: false, error: "forbidden_tab", message: "not yours" });
  expect(await runBrowserUpload(["--session=s", "--tab=1", "--coordinate=10,20", join(root, "a.txt")], d)).toBe(false);
  expect(seen[0]!.body.args.coordinate).toEqual([10, 20]);
  expect(out).toEqual(["forbidden_tab: not yours"]);
});

test("usage errors: missing session, tab, target, paths; both ref and coordinate", async () => {
  const f = join(root, "a.txt");
  const run = (argv: string[]) => runBrowserUpload(argv, deps([]).d);
  await expect(run(["--tab", "1", "--ref", "r", f])).rejects.toThrow("--session");
  await expect(run(["--session", "s", "--ref", "r", f])).rejects.toThrow("--tab");
  await expect(run(["--session", "s", "--tab", "1", f])).rejects.toThrow("exactly one");
  await expect(run(["--session", "s", "--tab", "1", "--ref", "r", "--coordinate", "1,2", f])).rejects.toThrow("exactly one");
  await expect(run(["--session", "s", "--tab", "1", "--ref", "r"])).rejects.toThrow("file path");
});

test("file limits are the existing ones: a missing file posts nothing", async () => {
  const seen: Seen[] = [];
  await expect(runBrowserUpload(["--session", "s", "--tab", "1", "--ref", "r", join(root, "missing.txt")], deps(seen).d)).rejects.toThrow("not a file");
  expect(seen).toHaveLength(0);
});

test("a gateway error status is reported", async () => {
  const seen: Seen[] = [];
  await expect(runBrowserUpload(["--session", "s", "--tab", "1", "--ref", "r", join(root, "a.txt")], deps(seen, { error: "unauthorised" }, 401).d)).rejects.toThrow("401 (unauthorised)");
});

test("no identity for the env folder is a usage error", async () => {
  const seen: Seen[] = [];
  const { d } = deps(seen);
  await expect(runBrowserUpload(["--session", "s", "--tab", "1", "--ref", "r", join(root, "a.txt")], { ...d, env: {} })).rejects.toThrow("cannot tell which identity");
  expect(seen).toHaveLength(0);
});

test("pod mode: uses AIS_BROWSER_AGENT_TOKEN_FILE with empty or missing identities.json (AGENT_IDENTITY set)", async () => {
  const seen: Seen[] = [];
  const podTokenFile = join(root, "gemini-pool");
  writeFileSync(podTokenFile, "SYNTHETIC_FIXTURE-pod-tok\n");
  const emptyReg = join(root, "empty-identities.json");
  writeFileSync(emptyReg, JSON.stringify({ version: 1, identities: [] }));
  const { d } = deps(seen);
  const ok = await runBrowserUpload(["--session", "s-pod", "--label", "Pod chat", "--tab", "2", "--ref", "ref_1", join(root, "a.txt")], {
    ...d,
    registryPath: () => emptyReg,
    env: { AIS_BROWSER_AGENT_TOKEN_FILE: podTokenFile, AGENT_IDENTITY: "pool" },
  });
  expect(ok).toBe(true);
  expect(seen).toHaveLength(1);
  expect(seen[0]!.auth).toBe("Bearer SYNTHETIC_FIXTURE-pod-tok");
  expect(seen[0]!.body.session).toEqual({ id: "s-pod", identity: "pool", label: "Pod chat" });
});

test("pod mode: falls back to basename of AIS_BROWSER_AGENT_TOKEN_FILE when identity env vars are unset", async () => {
  const seen: Seen[] = [];
  const podTokenFile = join(root, "gemini-pool");
  writeFileSync(podTokenFile, "SYNTHETIC_FIXTURE-pod-tok-2\n");
  const missingReg = join(root, "does-not-exist-identities.json");
  const { d } = deps(seen);
  const ok = await runBrowserUpload(["--session", "s-pod-2", "--tab", "3", "--ref", "ref_9", join(root, "a.txt")], {
    ...d,
    registryPath: () => missingReg,
    env: { AIS_BROWSER_AGENT_TOKEN_FILE: podTokenFile, CLAUDE_CONFIG_DIR: join(root, "unregistered") },
  });
  expect(ok).toBe(true);
  expect(seen).toHaveLength(1);
  expect(seen[0]!.auth).toBe("Bearer SYNTHETIC_FIXTURE-pod-tok-2");
  expect(seen[0]!.body.session.identity).toBe("gemini-pool");
});

test("pod mode: prefers AI_PROFILE_SWITCHER_IDENTITY over AGENT_IDENTITY", async () => {
  const seen: Seen[] = [];
  const podTokenFile = join(root, "gemini-pool");
  writeFileSync(podTokenFile, "SYNTHETIC_FIXTURE-pod-tok-3\n");
  const { d } = deps(seen);
  await runBrowserUpload(["--session", "s-pod-3", "--tab", "1", "--ref", "r", join(root, "a.txt")], {
    ...d,
    registryPath: () => join(root, "missing-reg.json"),
    env: { AIS_BROWSER_AGENT_TOKEN_FILE: podTokenFile, AI_PROFILE_SWITCHER_IDENTITY: "alice", AGENT_IDENTITY: "pool" },
  });
  expect(seen[0]!.body.session.identity).toBe("alice");
});

test("pod mode: unreadable or empty AIS_BROWSER_AGENT_TOKEN_FILE fails with a clear error", async () => {
  const seen: Seen[] = [];
  const { d } = deps(seen);
  const missingTokenFile = join(root, "no-such-token");
  await expect(
    runBrowserUpload(["--session", "s", "--tab", "1", "--ref", "r", join(root, "a.txt")], {
      ...d,
      env: { AIS_BROWSER_AGENT_TOKEN_FILE: missingTokenFile },
    }),
  ).rejects.toThrow("AIS_BROWSER_AGENT_TOKEN_FILE");

  const emptyTokenFile = join(root, "empty-token");
  writeFileSync(emptyTokenFile, "   \n");
  await expect(
    runBrowserUpload(["--session", "s", "--tab", "1", "--ref", "r", join(root, "a.txt")], {
      ...d,
      env: { AIS_BROWSER_AGENT_TOKEN_FILE: emptyTokenFile },
    }),
  ).rejects.toThrow("is empty");
  expect(seen).toHaveLength(0);
});

test("explicit --identity takes precedence over AIS_BROWSER_AGENT_TOKEN_FILE", async () => {
  const seen: Seen[] = [];
  const podTokenFile = join(root, "gemini-pool");
  writeFileSync(podTokenFile, "SYNTHETIC_FIXTURE-pod-tok\n");
  const { d } = deps(seen);
  const ok = await runBrowserUpload(["--session", "s", "--identity", "work", "--tab", "1", "--ref", "r", join(root, "a.txt")], {
    ...d,
    env: { AIS_BROWSER_AGENT_TOKEN_FILE: podTokenFile },
  });
  expect(ok).toBe(true);
  expect(seen[0]!.auth).toBe("Bearer SYNTHETIC_FIXTURE-tok");
  expect(seen[0]!.body.session.identity).toBe("work");
});

test("gateway URL falls back to AIS_GATEWAY_URL when AIS_GATEWAY_PROXY_URL is unset", async () => {
  const seen: Seen[] = [];
  const prevProxy = process.env.AIS_GATEWAY_PROXY_URL;
  const prevUrl = process.env.AIS_GATEWAY_URL;
  delete process.env.AIS_GATEWAY_PROXY_URL;
  process.env.AIS_GATEWAY_URL = "https://gw-fallback.example.test/gateway";
  try {
    const { d } = deps(seen);
    const { gatewayUrl: _omit, ...withoutGatewayOverride } = d;
    const ok = await runBrowserUpload(["--session", "s", "--tab", "1", "--ref", "r", join(root, "a.txt")], withoutGatewayOverride);
    expect(ok).toBe(true);
    expect(seen[0]!.url).toBe("https://gw-fallback.example.test/gateway/browser/call");
  } finally {
    if (prevProxy === undefined) delete process.env.AIS_GATEWAY_PROXY_URL;
    else process.env.AIS_GATEWAY_PROXY_URL = prevProxy;
    if (prevUrl === undefined) delete process.env.AIS_GATEWAY_URL;
    else process.env.AIS_GATEWAY_URL = prevUrl;
  }
});
