import { describe, expect, test } from "bun:test";
import { parseIdentityEnviron } from "../../src/server/processes.ts";

describe("parseIdentityEnviron (shared /proc scanner rules)", () => {
  test("marker sets identity + wrapped; config-dir vars are captured; empty marker stays wrapped", () => {
    const env = `PATH=/usr/bin\0AI_PROFILE_SWITCHER_SESSION=workco\0OPENCODE_CONFIG_DIR=/home/user/.ais/npm/identities/workco\0SECRET_KEY=never-read-here\0`;
    expect(parseIdentityEnviron(env)).toEqual({
      identity: "workco",
      wrapped: true,
      identityEnv: { OPENCODE_CONFIG_DIR: "/home/user/.ais/npm/identities/workco" },
    });
    expect(parseIdentityEnviron("AI_PROFILE_SWITCHER_SESSION=")).toEqual({ identity: null, wrapped: true, identityEnv: {} });
    expect(parseIdentityEnviron("PATH=/usr/bin")).toEqual({ identity: null, wrapped: false, identityEnv: {} });
  });
});
