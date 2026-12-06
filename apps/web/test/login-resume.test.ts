import { describe, expect, test } from "bun:test";
import { ApiError } from "../src/lib/api.ts";
import { findActiveFlow, startOrResumeLogin, type LoginStarter } from "../src/lib/login-resume.ts";
import type { LoginFlow } from "../src/types/api.ts";

const flow = (over: Partial<LoginFlow>): LoginFlow => ({
  flowId: "flow-1", toolName: "claude", identity: "SYNTHETIC_FIXTURE-work", mode: "pty", status: "waiting",
  authUrl: "https://example.invalid/sign-in", acceptsPaste: true, startedAt: "2026-12-06T00:00:00.000Z", updatedAt: "2026-12-06T00:00:01.000Z",
  ...over,
}) as LoginFlow;

describe("login resume", () => {
  test("a 409 with a flowId resumes the running flow", async () => {
    const running = flow({});
    const client: LoginStarter = {
      startLogin: async () => { throw new ApiError(409, "a login flow for claude/SYNTHETIC_FIXTURE-work is already running", "flow-1"); },
      getLoginFlows: async () => ({ flows: [flow({ flowId: "old", endedAt: "2026-12-06T00:00:02.000Z" }), running] }),
    };
    expect(await startOrResumeLogin(client, "claude", "SYNTHETIC_FIXTURE-work")).toEqual({ kind: "managed", flow: running });
  });

  test("a 409 whose flow is gone, and other errors, still throw", async () => {
    const conflict: LoginStarter = {
      startLogin: async () => { throw new ApiError(409, "already running", "flow-1"); },
      getLoginFlows: async () => ({ flows: [] }),
    };
    await expect(startOrResumeLogin(conflict, "claude", "x")).rejects.toThrow("already running");
    const other: LoginStarter = {
      startLogin: async () => { throw new ApiError(500, "boom"); },
      getLoginFlows: async () => ({ flows: [flow({})] }),
    };
    await expect(startOrResumeLogin(other, "claude", "x")).rejects.toThrow("boom");
  });

  test("findActiveFlow ignores ended flows and other identities", () => {
    const flows = [flow({ flowId: "a", endedAt: "2026-12-06T00:00:02.000Z" }), flow({ flowId: "b", identity: "other" }), flow({ flowId: "c" })];
    expect(findActiveFlow(flows, "claude", "SYNTHETIC_FIXTURE-work")?.flowId).toBe("c");
    expect(findActiveFlow(flows, "codex", "SYNTHETIC_FIXTURE-work")).toBeUndefined();
    expect(findActiveFlow(undefined, "claude", "x")).toBeUndefined();
  });
});
