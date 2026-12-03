import { describe, expect, test } from "bun:test";
import { createApp } from "../../src/server/app.ts";

/** The owner removed these two routes on 3 Dec 2026. `ais tui` reads the series and tree routes instead. */
describe("removed host-file routes", () => {
  const base = { token: "t", port: 47129, startedAt: Date.now(), peerAddress: "127.0.0.1", peerPort: 50000, peerUid: () => process.getuid?.(), gatewayToolsRevision: async () => ({ configured: false }) };
  const headers = { Host: "127.0.0.1:47129" };

  test.each(["/api/usage/breakdown", "/api/usage/breakdown?days=30&tool=claude", "/api/sessions", "/api/sessions?cwd=%2Fsynthetic"])("GET %s answers 404", async (path) => {
    const res = await createApp(base).request(path, { headers });
    expect(res.status).toBe(404);
  });

  test("the series and tree routes stay registered (not 404)", async () => {
    const app = createApp(base);
    expect((await app.request("/api/usage/breakdown/series?from=nope", { headers })).status).toBe(400);
    expect((await app.request("/api/sessions/gateway", { headers })).status).not.toBe(404);
  });
});
