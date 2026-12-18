import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { existsSync } from "node:fs";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import {
  LoginFlowManager,
  extractFlowSignals,
  extractPasteValue,
  firstAuthUrl,
  firstDeviceCode,
  localCodexRedirect,
  type SpawnedChild,
} from "../../src/server/login-flows.ts";
import { createApp } from "../../src/server/app.ts";
import { HttpError } from "../../src/server/types.ts";
import type { ToolConfig } from "../../src/identities/types.ts";

/** A controllable fake child: test code pushes output chunks and resolves
 * the exit; kill() records the signal and (by default) resolves the exit
 * like a terminated process would. */
class FakeChild {
  readonly writes: string[] = [];
  readonly kills: (string | number | undefined)[] = [];
  exited: Promise<number | null | undefined>;
  private resolveExitPublic: (code: number | null | undefined) => void = () => {};
  private controller!: ReadableStreamDefaultController<Uint8Array>;
  private readonly stream: ReadableStream<Uint8Array>;
  private readonly encoder = new TextEncoder();
  pid = 4242;

  constructor(private readonly autoResolveOnKill = true) {
    this.exited = new Promise((resolve) => {
      this.resolveExitPublic = resolve;
    });
    this.stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        this.controller = controller;
      },
    });
  }

  private get iterable(): AsyncIterable<Uint8Array> {
    return this.stream as unknown as AsyncIterable<Uint8Array>;
  }

  get stdout(): AsyncIterable<Uint8Array> {
    return this.iterable;
  }

  get stderr(): AsyncIterable<Uint8Array> {
    return this.iterable;
  }

  get stdin() {
    return {
      write: (data: string | Uint8Array): number => {
        this.writes.push(typeof data === "string" ? data : new TextDecoder().decode(data));
        return data.length;
      },
      end: () => {},
    };
  }

  push(text: string): void {
    this.controller.enqueue(this.encoder.encode(text));
  }

  close(): void {
    this.controller.close();
  }

  resolveExit(code: number | null | undefined): void {
    this.close();
    this.resolveExitPublic(code);
  }

  kill(signal?: number | string): void {
    this.kills.push(signal);
    if (this.autoResolveOnKill) this.resolveExit(null);
  }
}

interface Harness {
  manager: LoginFlowManager;
  children: FakeChild[];
  commands: string[][];
  fingerprint: { value: string | undefined };
}

function harness(overrides: Record<string, unknown> = {}): Harness {
  const children: FakeChild[] = [];
  const commands: string[][] = [];
  const fingerprint: { value: string | undefined } = { value: undefined };
  const manager = new LoginFlowManager({
    scriptBin: "/usr/bin/script",
    pollIntervalMs: 5,
    flowTimeoutMs: 60_000,
    spawn: (cmd) => {
      commands.push(cmd);
      const child = new FakeChild();
      children.push(child);
      return child as unknown as SpawnedChild;
    },
    resolveBin: () => "/usr/bin/env-test-binary",
    resolveIdentity: async (toolName: ToolConfig["toolName"]) => {
      const cfg: ToolConfig = {
        toolName,
        realBinaryName: toolName === "zai" ? "crush" : (toolName as ToolConfig["realBinaryName"]),
        envVarName: toolName === "claude" ? "CLAUDE_CONFIG_DIR" : "CODEX_HOME",
        globalMemoryProjection: toolName === "claude" ? "claude-append-file" : "codex-developer-instructions",
        identitiesJsonPath: "/tmp/does-not-matter.json",
        identitiesRootDir: "/tmp/does-not-matter",
      };
      return { cfg, configDir: "/tmp/identity-config", identityName: "work" };
    },
    fingerprint: async () => fingerprint.value,
    ...overrides,
  });
  return { manager, children, commands, fingerprint };
}

const CODEX_ENV = { CODEX_HOME: "/tmp/identity-config" };

async function waitFor(predicate: () => boolean, ms = 2_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe("output parsing", () => {
  test("extracts an auth URL from claude-style OSC-8 wrapped PTY output", () => {
    const line = "If the browser didn't open, visit: \x1b]8;;https://claude.com/cai/oauth/authorize?code=true&client_id=abc\x1b\\";
    expect(firstAuthUrl(line)).toBe("https://claude.com/cai/oauth/authorize?code=true&client_id=abc");
  });

  test("prefers auth-relevant URLs over unrelated ones", () => {
    const text = "see https://example.com/docs and https://accounts.x.ai/oauth2/device?user_code=VJ4X-PRA4";
    expect(firstAuthUrl(text)).toBe("https://accounts.x.ai/oauth2/device?user_code=VJ4X-PRA4");
  });

  test("extracts device codes", () => {
    expect(firstDeviceCode("Enter this one-time code (expires in 15 minutes)\n   4L6A-6ISQH")).toBe("4L6A-6ISQH");
    expect(firstDeviceCode("Confirm this code in your browser:\n\n  VJ4X-PRA4")).toBe("VJ4X-PRA4");
    expect(firstDeviceCode("no code here")).toBeUndefined();
  });

  test("extracts a colour-coded device code whose ANSI escapes merge with the text", () => {
    // codex renders the code as ESC[94m4L6A-6ISQH ESC[0m: the trailing "m"
    // byte merges with the code unless escapes are reduced first.
    const raw = "2. Enter this one-time code \x1b[90m(expires in 15 minutes)\x1b[0m\n   \x1b[94m4L6A-6ISQH\x1b[0m\n";
    expect(extractFlowSignals(raw).deviceCode).toBe("4L6A-6ISQH");
  });

  test("OSC-8 hyperlink wrappers are unwrapped, keeping the URL itself", () => {
    const raw = "visit: \x1b]8;;https://claude.com/cai/oauth/authorize?code=true&client_id=abc\x1b\\\n";
    expect(extractFlowSignals(raw).url).toBe("https://claude.com/cai/oauth/authorize?code=true&client_id=abc");
  });

  test("extractPasteValue pulls the code out of a pasted redirect URL", () => {
    expect(extractPasteValue("https://platform.claude.com/oauth/code/callback?code=abc123&state=xyz")).toBe("abc123");
    expect(extractPasteValue("  plain-code-42 ")).toBe("plain-code-42");
  });
});

describe("LoginFlowManager", () => {
  test("start builds a piped device-auth command for codex with identity env", async () => {
    const h = harness();
    const flow = await h.manager.start("codex", "work");
    expect(flow.status).toBe("starting");
    expect(flow.mode).toBe("pipes");
    expect(flow.acceptsPaste).toBe(false);
    expect(h.commands[0]).toEqual(["/usr/bin/env-test-binary", "login", "--device-auth"]);
    expect(flow.flowId.length).toBeGreaterThan(0);
    h.children[0].resolveExit(0);
  });

  test("start creates a missing configDir before spawning codex login", async () => {
    const root = await mkdtemp(join(tmpdir(), "ais-login-mkdir-"));
    const missingDir = join(root, ".codex", "identities", "new-gateway-id");
    try {
      let existedAtSpawn = false;
      let dirModeAtSpawn = 0;
      const children: FakeChild[] = [];
      const manager = new LoginFlowManager({
        pollIntervalMs: 5,
        flowTimeoutMs: 60_000,
        resolveBin: () => "/usr/bin/env-test-binary",
        resolveIdentity: async () => ({
          cfg: {
            toolName: "codex",
            realBinaryName: "codex",
            envVarName: "CODEX_HOME",
            globalMemoryProjection: "codex-developer-instructions",
            identitiesJsonPath: join(root, ".codex", "identities.json"),
            identitiesRootDir: join(root, ".codex", "identities"),
          },
          configDir: missingDir,
          identityName: "new-gateway-id",
        }),
        fingerprint: async () => undefined,
        spawn: (_cmd, opts) => {
          expect(opts.env.CODEX_HOME).toBe(missingDir);
          existedAtSpawn = existsSync(missingDir);
          const child = new FakeChild();
          children.push(child);
          return child as unknown as SpawnedChild;
        },
      });
      const origStart = await manager.start("codex", "new-gateway-id");
      const info = await stat(missingDir);
      dirModeAtSpawn = info.mode & 0o777;
      expect(origStart.status).toBe("starting");
      expect(existedAtSpawn).toBe(true);
      expect(info.isDirectory()).toBe(true);
      expect(dirModeAtSpawn).toBe(0o700);
      expect(children).toHaveLength(1);
      children[0]!.resolveExit(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("start fails the flow without spawning when ensureDir fails", async () => {
    const h = harness({
      ensureDir: async () => {
        throw new Error("EACCES: permission denied");
      },
    });
    const flow = await h.manager.start("codex", "work");
    expect(flow.status).toBe("failed");
    expect(flow.error).toContain("permission denied");
    expect(h.commands).toEqual([]);
  });

  test("start builds a direct PKCE OAuth authorize URL for claude with user:voice and no PTY", async () => {
    const h = harness({ scriptBin: undefined, resolveBin: () => undefined });
    const flow = await h.manager.start("claude", "work");
    expect(h.commands).toEqual([]);
    expect(flow.status).toBe("waiting");
    expect(flow.mode).toBe("oauth");
    expect(flow.acceptsPaste).toBe(true);
    expect(flow.authUrl).toBeDefined();
    const url = new URL(flow.authUrl!);
    expect(`${url.origin}${url.pathname}`).toBe("https://claude.com/cai/oauth/authorize");
    expect(url.searchParams.get("code")).toBe("true");
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("redirect_uri")).toBe("https://platform.claude.com/oauth/code/callback");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("code_challenge")).toBeTruthy();
    expect(url.searchParams.get("state")).toBeTruthy();
    const scopes = (url.searchParams.get("scope") ?? "").split(" ");
    expect(scopes).toContain("user:voice");
    expect(scopes).toContain("user:inference");
    expect(scopes).toContain("user:profile");
    h.manager.cancel(flow.flowId);
  });

  test("claude PKCE submit parses code#state, exchanges token, writes .credentials.json with scopes, and calls adoptLogin", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ais-claude-pkce-"));
    await Bun.write(join(dir, ".credentials.json"), JSON.stringify({ customKey: "keep-me" }));
    const exchanges: Array<{ url: string; body: Record<string, unknown> }> = [];
    const adopted: Array<{ tool: string; identity: string; configDir: string }> = [];
    const h = harness({
      now: () => 1_700_000_000_000,
      resolveIdentity: async () => ({
        cfg: {
          toolName: "claude",
          realBinaryName: "claude",
          envVarName: "CLAUDE_CONFIG_DIR",
          globalMemoryProjection: "claude-append-file",
          identitiesJsonPath: "/tmp/does-not-matter.json",
          identitiesRootDir: "/tmp/does-not-matter",
        },
        configDir: dir,
        identityName: "work",
      }),
      oauthFetch: (async (url: string, init?: RequestInit) => {
        exchanges.push({ url, body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> });
        return Response.json({
          access_token: "sk-ant-oat01-SYNTHETIC_FIXTURE_ACCESS",
          refresh_token: "sk-ant-ort01-SYNTHETIC_FIXTURE_REFRESH",
          expires_in: 28800,
          scope: "org:create_api_key user:profile user:inference user:voice",
          account: { uuid: "acct-SYNTHETIC_FIXTURE", email_address: "work@example.com" },
        });
      }) as unknown as typeof fetch,
      adoptLogin: async (tool: string, identity: string, configDir: string) => {
        adopted.push({ tool, identity, configDir });
        return { outcome: "adopted", message: "adopted into gateway" };
      },
    });
    const flow = await h.manager.start("claude", "work");
    const state = new URL(flow.authUrl!).searchParams.get("state")!;

    // Mismatched state is rejected with 400 and leaves the flow open.
    await expect(h.manager.submit(flow.flowId, "code-123#wrong-state")).rejects.toThrow(HttpError);
    expect(h.manager.get(flow.flowId).status).toBe("waiting");

    const done = await h.manager.submit(flow.flowId, `auth-code-SYNTHETIC_FIXTURE#${state}`);
    expect(done.status).toBe("completed");
    expect(done.gateway?.outcome).toBe("adopted");
    expect(exchanges).toHaveLength(1);
    expect(exchanges[0]!.url).toBe("https://platform.claude.com/v1/oauth/token");
    expect(exchanges[0]!.body.grant_type).toBe("authorization_code");
    expect(exchanges[0]!.body.code).toBe("auth-code-SYNTHETIC_FIXTURE");
    expect(exchanges[0]!.body.state).toBe(state);
    expect(exchanges[0]!.body.code_verifier).toBeTruthy();

    const creds = JSON.parse(await Bun.file(join(dir, ".credentials.json")).text()) as Record<string, unknown>;
    expect(creds.customKey).toBe("keep-me");
    const oauth = creds.claudeAiOauth as Record<string, unknown>;
    expect(oauth.accessToken).toBe("sk-ant-oat01-SYNTHETIC_FIXTURE_ACCESS");
    expect(oauth.refreshToken).toBe("sk-ant-ort01-SYNTHETIC_FIXTURE_REFRESH");
    expect(oauth.expiresAt).toBe(1_700_000_000_000 + 28800 * 1000);
    expect(oauth.scopes).toEqual(["org:create_api_key", "user:profile", "user:inference", "user:voice"]);

    const claudeJson = JSON.parse(await Bun.file(join(dir, ".claude.json")).text()) as { oauthAccount?: Record<string, unknown> };
    expect(claudeJson.oauthAccount?.emailAddress).toBe("work@example.com");
    expect(adopted).toEqual([{ tool: "claude", identity: "work", configDir: dir }]);
  });

  test("claude PKCE submit marks the flow failed with honest provider error on token rejection", async () => {
    const h = harness({
      oauthFetch: (async () =>
        Response.json({ error: "invalid_scope", error_description: "scope user:voice not allowed" }, { status: 400 })) as unknown as typeof fetch,
    });
    const flow = await h.manager.start("claude", "work");
    const state = new URL(flow.authUrl!).searchParams.get("state")!;
    const done = await h.manager.submit(flow.flowId, `bad-code#${state}`);
    expect(done.status).toBe("failed");
    expect(done.errorCode).toBe("invalid_scope");
    expect(done.error).toContain("invalid_scope");
    expect(done.error).toContain("HTTP 400");
  });

  test("codex flow surfaces the device URL and one-time code", async () => {
    const h = harness();
    const flow = await h.manager.start("codex", "work");
    h.children[0].push("1. Open this link in your browser\n   https://auth.openai.com/codex/device\n2. Enter this one-time code 4L6A-6ISQH\n");
    await waitFor(() => h.manager.get(flow.flowId).deviceCode === "4L6A-6ISQH");
    const dto = h.manager.get(flow.flowId);
    expect(dto.authUrl).toBe("https://auth.openai.com/codex/device");
    expect(dto.status).toBe("waiting");
    h.children[0].resolveExit(0);
  });

  test("submit rejects flows that do not accept paste", async () => {
    const h = harness();
    const flow = await h.manager.start("codex", "work");
    expect(() => h.manager.submit(flow.flowId, "4L6A-6ISQH")).toThrow(HttpError);
    h.children[0].resolveExit(0);
  });

  test("clean exit completes the flow", async () => {
    const h = harness();
    const flow = await h.manager.start("codex", "work");
    h.children[0].resolveExit(0);
    await waitFor(() => h.manager.get(flow.flowId).status === "completed");
    expect(h.manager.get(flow.flowId).endedAt).toBeDefined();
  });

  test("a credential fingerprint change moves waiting to callback", async () => {
    const h = harness();
    const flow = await h.manager.start("codex", "work");
    h.children[0].push("https://auth.openai.com/codex/device 4L6A-6ISQH");
    await waitFor(() => h.manager.get(flow.flowId).status === "waiting");
    h.fingerprint.value = "/tmp/identity-config/auth.json:123:456";
    await waitFor(() => h.manager.get(flow.flowId).status === "callback");
    h.children[0].resolveExit(0);
    await waitFor(() => h.manager.get(flow.flowId).status === "completed");
  });

  test("non-zero exit fails the flow with a redacted message", async () => {
    const h = harness();
    const flow = await h.manager.start("codex", "work");
    h.children[0].push("error: token AAAAAA11111AAAAA22222AAAAA3333 rejected\n");
    await new Promise((resolve) => setTimeout(resolve, 20));
    h.children[0].resolveExit(1);
    await waitFor(() => h.manager.get(flow.flowId).status === "failed");
    const dto = h.manager.get(flow.flowId);
    expect(dto.error).toContain("rejected");
    expect(dto.error).not.toContain("AAAAAA11111");
    expect(dto.error).toContain("<redacted>");
  });

  test("a non-zero exit after observed credentials still completes", async () => {
    const h = harness();
    const flow = await h.manager.start("codex", "work");
    h.fingerprint.value = "/tmp/identity-config/auth.json:123:456";
    await waitFor(() => h.manager.get(flow.flowId).status === "callback");
    h.children[0].resolveExit(2);
    await waitFor(() => h.manager.get(flow.flowId).status === "completed");
  });

  test("cancel kills the child and marks the flow cancelled", async () => {
    const h = harness();
    const flow = await h.manager.start("codex", "work");
    const dto = h.manager.cancel(flow.flowId);
    expect(dto.status).toBe("cancelled");
    expect(h.children[0].kills.length).toBeGreaterThan(0);
    expect(h.manager.get(flow.flowId).endedAt).toBeDefined();
  });

  test("starting a second flow for the same tool/identity conflicts", async () => {
    const h = harness();
    const first = await h.manager.start("codex", "work");
    try {
      await h.manager.start("codex", "work");
      throw new Error("expected 409");
    } catch (err) {
      expect((err as HttpError).status).toBe(409);
      expect((err as HttpError).extra).toEqual({ flowId: first.flowId });
    }
    h.manager.cancel(first.flowId);
  });

  test("the 409 of POST /api/auth/login carries the flowId of the running flow", async () => {
    const h = harness();
    const app = createApp({
      token: "t",
      port: 47129,
      startedAt: Date.now(),
      peerAddress: "127.0.0.1",
      peerPort: 50000,
      peerUid: () => process.getuid?.(),
      loginFlows: h.manager,
    });
    const headers = { Host: "127.0.0.1:47129", "X-AIS-Console": "1", "content-type": "application/json" };
    const post = () => app.request("/api/auth/login", { method: "POST", headers, body: JSON.stringify({ tool: "codex", identity: "work" }) });
    const first = await post();
    expect(first.status).toBe(200);
    const { flow } = (await first.json()) as { flow: { flowId: string } };
    const second = await post();
    expect(second.status).toBe(409);
    const body = (await second.json()) as { error: string; flowId: string };
    expect(body.flowId).toBe(flow.flowId);
    expect(body.error).toContain("already running");
    // The listed flow is the one to resume, and it can be cancelled.
    const list = (await (await app.request("/api/auth/flows", { headers })).json()) as { flows: { flowId: string; endedAt?: string }[] };
    expect(list.flows.some((f) => f.flowId === flow.flowId && f.endedAt === undefined)).toBe(true);
    h.manager.cancel(flow.flowId);
  });

  test("unknown tool names have no managed flow", async () => {
    const h = harness();
    try {
      await h.manager.start("opencode", "work");
      throw new Error("expected 400");
    } catch (err) {
      expect((err as HttpError).status).toBe(400);
    }
  });

  test("unknown flow ids 404", () => {
    const h = harness();
    try {
      h.manager.get("nope");
      throw new Error("expected 404");
    } catch (err) {
      expect((err as HttpError).status).toBe(404);
    }
  });

  test("flows time out and are killed", async () => {
    const h = harness({ flowTimeoutMs: 30 });
    const flow = await h.manager.start("codex", "work");
    await waitFor(() => h.manager.get(flow.flowId).status === "failed");
    expect(h.manager.get(flow.flowId).error).toContain("timed out");
    expect(h.children[0].kills.length).toBeGreaterThan(0);
  });

  test("stop() cancels every active flow", async () => {
    const h = harness();
    const a = await h.manager.start("codex", "work");
    const b = await h.manager.start("kimi", "work");
    h.manager.stop();
    expect(h.manager.get(a.flowId).status).toBe("cancelled");
    expect(h.manager.get(b.flowId).status).toBe("cancelled");
  });

  test("ended flows are pruned down to the retention cap", async () => {
    const h = harness({ maxEndedFlows: 1, keepEndedMs: 0 });
    const a = await h.manager.start("codex", "work");
    h.children[0].resolveExit(0);
    await waitFor(() => h.manager.get(a.flowId).status === "completed");
    const b = await h.manager.start("kimi", "work");
    h.children[1].resolveExit(0);
    await waitFor(() => h.manager.get(b.flowId).status === "completed");
    h.manager.list(); // triggers prune
    const flows = h.manager.list();
    expect(flows.filter((f) => f.status === "completed").length).toBeLessThanOrEqual(1);
  });
});

describe("default fingerprint probe", () => {
  test("reflects file presence, mtime and size without reading contents", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ais-flows-"));
    const path = join(dir, "auth.json");
    const manager = new LoginFlowManager({ spawn: () => new FakeChild() as unknown as SpawnedChild });
    const before = await (manager as unknown as { fingerprint: (paths: string[]) => Promise<string | undefined> }).fingerprint([path]);
    expect(before).toBeUndefined();
    await Bun.write(path, "{}\n");
    const after = await (manager as unknown as { fingerprint: (paths: string[]) => Promise<string | undefined> }).fingerprint([path]);
    expect(after).toContain(path);
    expect(after).not.toContain("{}");
  });
});

describe("codex browser sign-in", () => {
  const STATE = "SYNTHETIC_FIXTURE_state";
  const authUrl = (port: number) =>
    `https://auth.example.com/oauth/authorize?response_type=code&redirect_uri=${encodeURIComponent(
      `http://localhost:${port}/auth/callback`,
    )}&state=${STATE}`;

  function browserHarness(extra: Record<string, unknown> = {}, method: "browser" | "device" = "browser") {
    const children: FakeChild[] = [];
    const commands: string[][] = [];
    const envs: Record<string, string>[] = [];
    const manager = new LoginFlowManager({
      pollIntervalMs: 5,
      flowTimeoutMs: 60_000,
      spawn: (cmd, opts) => {
        commands.push(cmd);
        envs.push(opts.env);
        const child = new FakeChild();
        children.push(child);
        return child as unknown as SpawnedChild;
      },
      resolveBin: () => "/usr/bin/env-test-binary",
      resolveIdentity: async (toolName: ToolConfig["toolName"], name: string) => {
        return {
          cfg: {
            toolName,
            realBinaryName: "codex",
            envVarName: "CODEX_HOME",
            globalMemoryProjection: "codex-developer-instructions",
            identitiesJsonPath: "/tmp/does-not-matter.json",
            identitiesRootDir: "/tmp/does-not-matter",
          } as ToolConfig,
          configDir: "/tmp/identity-config",
          identityName: name,
          codexLoginMethod: method,
        };
      },
      fingerprint: async () => undefined,
      ...extra,
    });
    return { manager, children, commands, envs };
  }

  test("runs plain codex login with no browser and surfaces the URL without a device code", async () => {
    const h = browserHarness();
    const flow = await h.manager.start("codex", "work");
    expect(h.commands[0]).toEqual(["/usr/bin/env-test-binary", "login"]);
    expect(h.envs[0]?.BROWSER).toBe("true");
    expect(flow.acceptsPaste).toBe(true);
    h.children[0]?.push(`Starting local login server on http://localhost:1455.\nOpen:\n${authUrl(1455)}\n`);
    await Bun.sleep(10);
    const got = h.manager.get(flow.flowId);
    expect(got.authUrl).toBe(authUrl(1455));
    expect(got.deviceCode).toBeUndefined();
    expect(got.status).toBe("waiting");
  });

  test("rejects wrong host, path, state, port and missing code; never echoes the paste", async () => {
    const h = browserHarness({ fetch: async () => ({ status: 200 }) });
    const flow = await h.manager.start("codex", "work");
    h.children[0]?.push(`${authUrl(1455)}\n`);
    await Bun.sleep(10);
    const bad = [
      `http://evil.example.com:1455/auth/callback?code=SYNTHETIC_FIXTURE_c&state=${STATE}`,
      `http://localhost:1455/other?code=SYNTHETIC_FIXTURE_c&state=${STATE}`,
      `http://localhost:1455/auth/callback?code=SYNTHETIC_FIXTURE_c&state=wrong`,
      `http://localhost:1456/auth/callback?code=SYNTHETIC_FIXTURE_c&state=${STATE}`,
      `http://localhost:1455/auth/callback?state=${STATE}`,
      "not a url",
    ];
    for (const value of bad) {
      let err: unknown;
      try {
        await h.manager.submit(flow.flowId, value);
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(HttpError);
      expect((err as HttpError).status).toBe(400);
      expect((err as HttpError).message).not.toContain("SYNTHETIC_FIXTURE_c");
    }
    expect(h.children[0]?.writes).toEqual([]);
  });

  test("replays a valid callback to the fake listener on 127.0.0.1", async () => {
    const hits: string[] = [];
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        hits.push(new URL(req.url).pathname + new URL(req.url).search);
        return new Response("ok");
      },
    });
    try {
      const port = server.port as number;
      const h = browserHarness();
      const flow = await h.manager.start("codex", "work");
      h.children[0]?.push(`${authUrl(port)}\n`);
      await Bun.sleep(10);
      await h.manager.submit(
        flow.flowId,
        `http://localhost:${port}/auth/callback?code=SYNTHETIC_FIXTURE_c&state=${STATE}`,
      );
      expect(hits).toEqual([`/auth/callback?code=SYNTHETIC_FIXTURE_c&state=${STATE}`]);
    } finally {
      server.stop(true);
    }
  });

  test("follows codex's local /success redirect so a single paste completes without stalling on callback", async () => {
    const hits: string[] = [];
    let credentialsWritten = false;
    let adopted = false;
    let onSuccessHit: (() => void) | undefined;
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const u = new URL(req.url);
        hits.push(u.pathname + u.search);
        if (u.pathname === "/auth/callback") {
          // Codex writes auth.json and redirects to localhost:<port>/success,
          // staying alive until /success is requested.
          credentialsWritten = true;
          return new Response(null, {
            status: 302,
            headers: { Location: `http://localhost:${u.port}/success?codex_streamlined_login=true` },
          });
        }
        if (u.pathname === "/success") {
          onSuccessHit?.();
          return new Response("<html>ok</html>", { status: 200 });
        }
        return new Response("not found", { status: 404 });
      },
    });
    try {
      const port = server.port as number;
      const h = browserHarness({
        fingerprint: async () => (credentialsWritten ? "auth.json:2:100" : undefined),
        adoptLogin: async () => {
          adopted = true;
          return { outcome: "adopted", message: "adopted into gateway" };
        },
      });
      const flow = await h.manager.start("codex", "work");
      onSuccessHit = () => h.children[0]?.resolveExit(0);
      h.children[0]?.push(`${authUrl(port)}\n`);
      await Bun.sleep(10);

      await h.manager.submit(
        flow.flowId,
        `http://localhost:${port}/auth/callback?code=SYNTHETIC_FIXTURE_c&state=${STATE}`,
      );
      await waitFor(() => h.manager.get(flow.flowId).status === "completed");

      expect(hits).toEqual([
        `/auth/callback?code=SYNTHETIC_FIXTURE_c&state=${STATE}`,
        "/success?codex_streamlined_login=true",
      ]);
      expect(adopted).toBe(true);
      expect(h.manager.get(flow.flowId).gateway?.outcome).toBe("adopted");
    } finally {
      server.stop(true);
    }
  });

  test("localCodexRedirect only allows same-port http loopback non-callback paths", () => {
    expect(localCodexRedirect("http://localhost:1455/success?ok=1", 1455)).toBe("http://127.0.0.1:1455/success?ok=1");
    expect(localCodexRedirect("/success?ok=1", 1455)).toBe("http://127.0.0.1:1455/success?ok=1");
    expect(localCodexRedirect("https://auth.example.com/success", 1455)).toBeUndefined();
    expect(localCodexRedirect("http://localhost:1456/success", 1455)).toBeUndefined();
    expect(localCodexRedirect("https://localhost:1455/success", 1455)).toBeUndefined();
    expect(localCodexRedirect("http://localhost:1455/auth/callback?code=SYNTHETIC_FIXTURE_c", 1455)).toBeUndefined();
    expect(localCodexRedirect(null, 1455)).toBeUndefined();
  });

  test("does not follow an external hosted redirect and tolerates a listener that exits before /success", async () => {
    const requested: string[] = [];
    const hExternal = browserHarness({
      fetch: async (url: string) => {
        requested.push(url);
        return { status: 302, headers: new Headers({ Location: "https://auth.example.com/success" }) };
      },
    });
    const f1 = await hExternal.manager.start("codex", "work");
    hExternal.children[0]?.push(`${authUrl(1455)}\n`);
    await Bun.sleep(10);
    await hExternal.manager.submit(
      f1.flowId,
      `http://localhost:1455/auth/callback?code=SYNTHETIC_FIXTURE_c&state=${STATE}`,
    );
    expect(requested).toEqual([`http://127.0.0.1:1455/auth/callback?code=SYNTHETIC_FIXTURE_c&state=${STATE}`]);

    const hClosed: string[] = [];
    const hEarlyExit = browserHarness({
      fetch: async (url: string) => {
        hClosed.push(url);
        if (hClosed.length === 1) {
          return { status: 302, headers: new Headers({ Location: "http://localhost:1455/success" }) };
        }
        throw new Error("ECONNREFUSED");
      },
    });
    const f2 = await hEarlyExit.manager.start("codex", "work");
    hEarlyExit.children[0]?.push(`${authUrl(1455)}\n`);
    await Bun.sleep(10);
    await hEarlyExit.manager.submit(
      f2.flowId,
      `http://localhost:1455/auth/callback?code=SYNTHETIC_FIXTURE_c&state=${STATE}`,
    );
    expect(hClosed).toEqual([
      `http://127.0.0.1:1455/auth/callback?code=SYNTHETIC_FIXTURE_c&state=${STATE}`,
      "http://127.0.0.1:1455/success",
    ]);
  });

  test("a second concurrent browser login names the identity already signing in", async () => {
    const h = browserHarness();
    await h.manager.start("codex", "first");
    let err: unknown;
    try {
      await h.manager.start("codex", "second");
    } catch (e) {
      err = e;
    }
    expect((err as HttpError).status).toBe(409);
    expect((err as HttpError).message).toContain('"first"');
  });

  test("cancel frees the port and kills the process", async () => {
    const h = browserHarness();
    const flow = await h.manager.start("codex", "first");
    h.manager.cancel(flow.flowId);
    expect(h.children[0]?.kills[0]).toBe("SIGTERM");
    await h.manager.start("codex", "second");
    expect(h.commands.length).toBe(2);
  });

  test("device identities stay on device-auth and reject paste", async () => {
    const h = browserHarness({}, "device");
    const flow = await h.manager.start("codex", "work");
    expect(h.commands[0]).toEqual(["/usr/bin/env-test-binary", "login", "--device-auth"]);
    expect(flow.acceptsPaste).toBe(false);
    expect(h.envs[0]?.BROWSER).toBeUndefined();
  });
});
