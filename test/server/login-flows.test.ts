import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { existsSync } from "node:fs";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import {
  LoginFlowManager,
  buildCodexAuthPayload,
  buildCodexAuthorizeUrl,
  extractFlowSignals,
  extractPasteValue,
  firstAuthUrl,
  firstDeviceCode,
  localCodexRedirect,
  parseCodexOAuthCallback,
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
  test("start builds a piped device-auth command for grok with identity env", async () => {
    const h = harness();
    const flow = await h.manager.start("grok", "work");
    expect(flow.status).toBe("starting");
    expect(flow.mode).toBe("pipes");
    expect(flow.acceptsPaste).toBe(false);
    expect(h.commands[0]).toEqual(["/usr/bin/env-test-binary", "login", "--device-auth"]);
    expect(flow.flowId.length).toBeGreaterThan(0);
    h.children[0].resolveExit(0);
  });

  test("start creates a missing configDir before spawning grok login", async () => {
    const root = await mkdtemp(join(tmpdir(), "ais-login-mkdir-"));
    const missingDir = join(root, ".grok", "identities", "new-gateway-id");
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
            toolName: "grok",
            realBinaryName: "grok",
            envVarName: "GROK_HOME",
            globalMemoryProjection: "grok-rules",
            identitiesJsonPath: join(root, ".grok", "identities.json"),
            identitiesRootDir: join(root, ".grok", "identities"),
          },
          configDir: missingDir,
          identityName: "new-gateway-id",
        }),
        fingerprint: async () => undefined,
        spawn: (_cmd, opts) => {
          expect(opts.env.GROK_HOME).toBe(missingDir);
          existedAtSpawn = existsSync(missingDir);
          const child = new FakeChild();
          children.push(child);
          return child as unknown as SpawnedChild;
        },
      });
      const origStart = await manager.start("grok", "new-gateway-id");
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
    const flow = await h.manager.start("grok", "work");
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

  test("grok piped flow surfaces the device URL and one-time code", async () => {
    const h = harness();
    const flow = await h.manager.start("grok", "work");
    h.children[0].push("1. Open this link in your browser\n   https://accounts.x.ai/oauth2/device\n2. Enter this one-time code VJ4X-PRA4\n");
    await waitFor(() => h.manager.get(flow.flowId).deviceCode === "VJ4X-PRA4");
    const dto = h.manager.get(flow.flowId);
    expect(dto.authUrl).toBe("https://accounts.x.ai/oauth2/device");
    expect(dto.status).toBe("waiting");
    h.children[0].resolveExit(0);
  });

  test("submit rejects flows that do not accept paste", async () => {
    const h = harness();
    const flow = await h.manager.start("grok", "work");
    expect(() => h.manager.submit(flow.flowId, "VJ4X-PRA4")).toThrow(HttpError);
    h.children[0].resolveExit(0);
  });

  test("clean exit completes the flow", async () => {
    const h = harness();
    const flow = await h.manager.start("grok", "work");
    h.children[0].resolveExit(0);
    await waitFor(() => h.manager.get(flow.flowId).status === "completed");
    expect(h.manager.get(flow.flowId).endedAt).toBeDefined();
  });

  test("a credential fingerprint change moves waiting to callback", async () => {
    const h = harness();
    const flow = await h.manager.start("grok", "work");
    h.children[0].push("https://accounts.x.ai/oauth2/device VJ4X-PRA4");
    await waitFor(() => h.manager.get(flow.flowId).status === "waiting");
    h.fingerprint.value = "/tmp/identity-config/auth.json:123:456";
    await waitFor(() => h.manager.get(flow.flowId).status === "callback");
    h.children[0].resolveExit(0);
    await waitFor(() => h.manager.get(flow.flowId).status === "completed");
  });

  test("non-zero exit fails the flow with a redacted message", async () => {
    const h = harness();
    const flow = await h.manager.start("grok", "work");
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
    const flow = await h.manager.start("grok", "work");
    h.fingerprint.value = "/tmp/identity-config/auth.json:123:456";
    await waitFor(() => h.manager.get(flow.flowId).status === "callback");
    h.children[0].resolveExit(2);
    await waitFor(() => h.manager.get(flow.flowId).status === "completed");
  });

  test("cancel kills the child and marks the flow cancelled", async () => {
    const h = harness();
    const flow = await h.manager.start("grok", "work");
    const dto = h.manager.cancel(flow.flowId);
    expect(dto.status).toBe("cancelled");
    expect(h.children[0].kills.length).toBeGreaterThan(0);
    expect(h.manager.get(flow.flowId).endedAt).toBeDefined();
  });

  test("starting a second flow for the same tool/identity conflicts", async () => {
    const h = harness();
    const first = await h.manager.start("grok", "work");
    try {
      await h.manager.start("grok", "work");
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
    const post = () => app.request("/api/auth/login", { method: "POST", headers, body: JSON.stringify({ tool: "grok", identity: "work" }) });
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
    const flow = await h.manager.start("grok", "work");
    await waitFor(() => h.manager.get(flow.flowId).status === "failed");
    expect(h.manager.get(flow.flowId).error).toContain("timed out");
    expect(h.children[0].kills.length).toBeGreaterThan(0);
  });

  test("stop() cancels every active flow", async () => {
    const h = harness();
    const a = await h.manager.start("grok", "work");
    const b = await h.manager.start("kimi", "work");
    h.manager.stop();
    expect(h.manager.get(a.flowId).status).toBe("cancelled");
    expect(h.manager.get(b.flowId).status).toBe("cancelled");
  });

  test("ended flows are pruned down to the retention cap", async () => {
    const h = harness({ maxEndedFlows: 1, keepEndedMs: 0 });
    const a = await h.manager.start("grok", "work");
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

describe("codex pure HTTP OAuth sign-in", () => {
  const makeJwt = (claims: Record<string, unknown>) =>
    `${Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url")}.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`;

  function codexHarness(
    extra: Record<string, unknown> = {},
    method: "browser" | "device" = "device",
    configDir = "/tmp/identity-config",
  ) {
    const commands: string[][] = [];
    const manager = new LoginFlowManager({
      pollIntervalMs: 5,
      devicePollIntervalMs: 5,
      flowTimeoutMs: 60_000,
      resolveBin: () => undefined,
      scriptBin: undefined,
      spawn: (cmd) => {
        commands.push(cmd);
        return new FakeChild() as unknown as SpawnedChild;
      },
      resolveIdentity: async (toolName: ToolConfig["toolName"], name: string) => ({
        cfg: {
          toolName,
          realBinaryName: "codex",
          envVarName: "CODEX_HOME",
          globalMemoryProjection: "codex-developer-instructions",
          identitiesJsonPath: "/tmp/does-not-matter.json",
          identitiesRootDir: "/tmp/does-not-matter",
        } as ToolConfig,
        configDir,
        identityName: name,
        codexLoginMethod: method,
      }),
      fingerprint: async () => undefined,
      ...extra,
    });
    return { manager, commands };
  }

  test("buildCodexAuthPayload extracts account_id from access_token JWT, falling back to id_token", () => {
    const at = makeJwt({ exp: 1_900_000_000, "https://api.openai.com/auth": { chatgpt_account_id: "acct-from-at" } });
    const idt = makeJwt({ exp: 1_900_000_000, "https://api.openai.com/auth": { chatgpt_account_id: "acct-from-id" } });
    const plain = makeJwt({ exp: 1_900_000_000 });

    const fromAt = JSON.parse(
      buildCodexAuthPayload({ id_token: idt, access_token: at, refresh_token: "rt-SYNTHETIC_FIXTURE" }, Date.parse("2030-01-01T00:00:00.000Z")),
    ) as { auth_mode: string; OPENAI_API_KEY: null; tokens: Record<string, string>; last_refresh: string };
    expect(fromAt.auth_mode).toBe("chatgpt");
    expect(fromAt.OPENAI_API_KEY).toBeNull();
    expect(fromAt.tokens.account_id).toBe("acct-from-at");
    expect(fromAt.last_refresh).toBe("2030-01-01T00:00:00.000Z");

    const fromId = JSON.parse(
      buildCodexAuthPayload({ id_token: idt, access_token: plain, refresh_token: "rt-SYNTHETIC_FIXTURE" }, Date.parse("2030-01-01T00:00:00.000Z")),
    ) as { tokens: Record<string, string> };
    expect(fromId.tokens.account_id).toBe("acct-from-id");

    const none = JSON.parse(
      buildCodexAuthPayload({ id_token: plain, access_token: plain, refresh_token: "rt-SYNTHETIC_FIXTURE" }, Date.parse("2030-01-01T00:00:00.000Z")),
    ) as { tokens: Record<string, string> };
    expect(none.tokens.account_id).toBeUndefined();
  });

  test("device-code flow requests usercode, polls past 403/404, exchanges tokens, writes 0600 auth.json, and calls adoptLogin without spawning codex", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ais-codex-device-"));
    try {
      const requests: Array<{ url: string; body: string }> = [];
      let pollCount = 0;
      const adopted: Array<{ tool: string; identity: string; configDir: string }> = [];
      const at = makeJwt({ exp: 1_900_000_000, "https://api.openai.com/auth": { chatgpt_account_id: "acct-dev-1" } });

      const h = codexHarness(
        {
          now: () => Date.parse("2030-02-01T00:00:00.000Z"),
          oauthFetch: (async (url: string, init?: RequestInit) => {
            requests.push({ url, body: String(init?.body ?? "") });
            if (url === "https://auth.openai.com/api/accounts/deviceauth/usercode") {
              return Response.json({ device_auth_id: "da-SYNTHETIC_FIXTURE", user_code: "4L6A-6ISQH", interval: 5 });
            }
            if (url === "https://auth.openai.com/api/accounts/deviceauth/token") {
              pollCount += 1;
              if (pollCount === 1) return new Response(null, { status: 403 });
              if (pollCount === 2) return new Response(null, { status: 404 });
              return Response.json({
                authorization_code: "ac-SYNTHETIC_FIXTURE",
                code_challenge: "cc-SYNTHETIC_FIXTURE",
                code_verifier: "cv-SYNTHETIC_FIXTURE",
              });
            }
            if (url === "https://auth.openai.com/oauth/token") {
              return Response.json({
                id_token: "id-SYNTHETIC_FIXTURE",
                access_token: at,
                refresh_token: "rt-SYNTHETIC_FIXTURE-device",
              });
            }
            throw new Error(`unexpected url ${url}`);
          }) as unknown as typeof fetch,
          adoptLogin: async (tool: string, identity: string, configDir: string) => {
            adopted.push({ tool, identity, configDir });
            return { outcome: "adopted", message: "adopted" };
          },
        },
        "device",
        dir,
      );

      const flow = await h.manager.start("codex", "work");
      expect(h.commands).toEqual([]);
      expect(flow.mode).toBe("oauth");
      expect(flow.status).toBe("waiting");
      expect(flow.authUrl).toBe("https://auth.openai.com/codex/device");
      expect(flow.deviceCode).toBe("4L6A-6ISQH");
      expect(flow.acceptsPaste).toBe(false);
      expect(() => h.manager.submit(flow.flowId, "4L6A-6ISQH")).toThrow(HttpError);

      await waitFor(() => h.manager.get(flow.flowId).status === "completed");
      expect(pollCount).toBe(3);

      const tokenReq = requests.find((r) => r.url === "https://auth.openai.com/oauth/token")!;
      const tokenParams = new URLSearchParams(tokenReq.body);
      expect(tokenParams.get("grant_type")).toBe("authorization_code");
      expect(tokenParams.get("code")).toBe("ac-SYNTHETIC_FIXTURE");
      expect(tokenParams.get("redirect_uri")).toBe("https://auth.openai.com/deviceauth/callback");
      expect(tokenParams.get("code_verifier")).toBe("cv-SYNTHETIC_FIXTURE");

      const authPath = join(dir, "auth.json");
      const info = await stat(authPath);
      expect(info.mode & 0o777).toBe(0o600);
      const written = JSON.parse(await Bun.file(authPath).text()) as { auth_mode: string; tokens: Record<string, string>; last_refresh: string };
      expect(written.auth_mode).toBe("chatgpt");
      expect(written.tokens.account_id).toBe("acct-dev-1");
      expect(written.tokens.refresh_token).toBe("rt-SYNTHETIC_FIXTURE-device");
      expect(written.last_refresh).toBe("2030-02-01T00:00:00.000Z");
      expect(adopted).toEqual([{ tool: "codex", identity: "work", configDir: dir }]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("device-code flow handles usercode rejection, polling expiry error, timeout, and cancellation", async () => {
    const hReject = codexHarness({
      oauthFetch: (async () =>
        Response.json({ error: "device_auth_disabled", error_description: "disabled for workspace" }, { status: 403 })) as unknown as typeof fetch,
    });
    const failedStart = await hReject.manager.start("codex", "work");
    expect(failedStart.status).toBe("failed");
    expect(failedStart.errorCode).toBe("device_auth_disabled");
    expect(failedStart.error).toContain("HTTP 403");

    const hExpired = codexHarness({
      oauthFetch: (async (url: string) => {
        if (url.endsWith("/deviceauth/usercode")) {
          return Response.json({ device_auth_id: "da-SYNTHETIC_FIXTURE", usercode: "EXPI-CODE", interval: 1 });
        }
        return Response.json({ error: "expired_token", error_description: "device code expired" }, { status: 400 });
      }) as unknown as typeof fetch,
    });
    const expFlow = await hExpired.manager.start("codex", "work");
    expect(expFlow.deviceCode).toBe("EXPI-CODE");
    await waitFor(() => hExpired.manager.get(expFlow.flowId).status === "failed");
    expect(hExpired.manager.get(expFlow.flowId).errorCode).toBe("expired_token");
    expect(hExpired.manager.get(expFlow.flowId).error).toContain("expired_token");

    let pollsAfterCancel = 0;
    const hCancel = codexHarness({
      oauthFetch: (async (url: string) => {
        if (url.endsWith("/deviceauth/usercode")) {
          return Response.json({ device_auth_id: "da-SYNTHETIC_FIXTURE", user_code: "CANC-CODE", interval: 1 });
        }
        pollsAfterCancel += 1;
        return new Response(null, { status: 404 });
      }) as unknown as typeof fetch,
    });
    const cancelFlow = await hCancel.manager.start("codex", "work");
    const cancelled = hCancel.manager.cancel(cancelFlow.flowId);
    expect(cancelled.status).toBe("cancelled");
    const snap = pollsAfterCancel;
    await Bun.sleep(30);
    expect(pollsAfterCancel).toBe(snap);

    const hTimeout = codexHarness({
      flowTimeoutMs: 25,
      oauthFetch: (async (url: string) => {
        if (url.endsWith("/deviceauth/usercode")) {
          return Response.json({ device_auth_id: "da-SYNTHETIC_FIXTURE", user_code: "TIME-CODE", interval: 1 });
        }
        return new Response(null, { status: 404 });
      }) as unknown as typeof fetch,
    });
    const timedFlow = await hTimeout.manager.start("codex", "work");
    await waitFor(() => hTimeout.manager.get(timedFlow.flowId).status === "failed");
    expect(hTimeout.manager.get(timedFlow.flowId).error).toContain("timed out");
  });

  test("browser PKCE flow builds OpenAI authorize URL, validates pasted callback, exchanges tokens, and writes 0600 auth.json without spawning codex", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ais-codex-browser-"));
    try {
      const exchanges: Array<{ url: string; body: string }> = [];
      const at = makeJwt({ exp: 1_900_000_000, "https://api.openai.com/auth": { chatgpt_account_id: "acct-browser-1" } });
      const h = codexHarness(
        {
          now: () => Date.parse("2030-03-01T00:00:00.000Z"),
          oauthFetch: (async (url: string, init?: RequestInit) => {
            exchanges.push({ url, body: String(init?.body ?? "") });
            return Response.json({
              id_token: "id-SYNTHETIC_FIXTURE",
              access_token: at,
              refresh_token: "rt-SYNTHETIC_FIXTURE-browser",
            });
          }) as unknown as typeof fetch,
          adoptLogin: async () => ({ outcome: "adopted", message: "adopted" }),
        },
        "browser",
        dir,
      );

      const flow = await h.manager.start("codex", "work");
      expect(h.commands).toEqual([]);
      expect(flow.mode).toBe("oauth");
      expect(flow.status).toBe("waiting");
      expect(flow.acceptsPaste).toBe(true);
      expect(flow.deviceCode).toBeUndefined();
      const url = new URL(flow.authUrl!);
      expect(`${url.origin}${url.pathname}`).toBe("https://auth.openai.com/oauth/authorize");
      expect(url.searchParams.get("response_type")).toBe("code");
      expect(url.searchParams.get("redirect_uri")).toBe("http://localhost:1455/auth/callback");
      expect(url.searchParams.get("scope")).toBe("openid profile email offline_access");
      expect(url.searchParams.get("code_challenge_method")).toBe("S256");
      expect(url.searchParams.get("code_challenge")).toBeTruthy();
      expect(url.searchParams.get("id_token_add_organizations")).toBe("true");
      expect(url.searchParams.get("codex_cli_simplified_flow")).toBe("true");
      expect(url.searchParams.get("originator")).toBe("codex_cli_rs");
      const state = url.searchParams.get("state")!;
      expect(state).toBeTruthy();

      const bad = [
        `http://evil.example.com:1455/auth/callback?code=SYNTHETIC_FIXTURE_c&state=${state}`,
        `http://localhost:1455/other?code=SYNTHETIC_FIXTURE_c&state=${state}`,
        `http://localhost:1455/auth/callback?code=SYNTHETIC_FIXTURE_c&state=wrong`,
        `http://localhost:1456/auth/callback?code=SYNTHETIC_FIXTURE_c&state=${state}`,
        `http://localhost:1455/auth/callback?state=${state}`,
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
      expect(exchanges).toEqual([]);

      const done = await h.manager.submit(
        flow.flowId,
        `http://localhost:1455/auth/callback?code=cb-SYNTHETIC_FIXTURE&state=${encodeURIComponent(state)}`,
      );
      expect(done.status).toBe("completed");
      expect(done.gateway?.outcome).toBe("adopted");
      expect(exchanges).toHaveLength(1);
      expect(exchanges[0]!.url).toBe("https://auth.openai.com/oauth/token");
      const params = new URLSearchParams(exchanges[0]!.body);
      expect(params.get("grant_type")).toBe("authorization_code");
      expect(params.get("code")).toBe("cb-SYNTHETIC_FIXTURE");
      expect(params.get("redirect_uri")).toBe("http://localhost:1455/auth/callback");
      expect(params.get("code_verifier")).toBeTruthy();

      const written = JSON.parse(await Bun.file(join(dir, "auth.json")).text()) as { tokens: Record<string, string> };
      expect(written.tokens.account_id).toBe("acct-browser-1");
      expect(written.tokens.refresh_token).toBe("rt-SYNTHETIC_FIXTURE-browser");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("browser PKCE allows concurrent sign-ins for different identities (no local port lock)", async () => {
    const h = codexHarness({}, "browser");
    const first = await h.manager.start("codex", "first");
    const second = await h.manager.start("codex", "second");
    expect(first.flowId).not.toBe(second.flowId);
    expect(first.status).toBe("waiting");
    expect(second.status).toBe("waiting");
    h.manager.stop();
  });

  test("parseCodexOAuthCallback and buildCodexAuthorizeUrl round-trip", () => {
    const url = buildCodexAuthorizeUrl({ codeChallenge: "chall-SYNTHETIC_FIXTURE", state: "st-SYNTHETIC_FIXTURE" });
    expect(new URL(url).searchParams.get("state")).toBe("st-SYNTHETIC_FIXTURE");
    expect(
      parseCodexOAuthCallback("http://127.0.0.1:1455/auth/callback?code=c-1&state=st-SYNTHETIC_FIXTURE", "st-SYNTHETIC_FIXTURE"),
    ).toEqual({ code: "c-1", state: "st-SYNTHETIC_FIXTURE" });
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
});
