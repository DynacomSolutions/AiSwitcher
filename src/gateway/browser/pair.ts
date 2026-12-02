import { Hono } from "hono";
import type { BrowserBinding, BrowserPairing } from "../../browser/types.ts";
import { clientIp, generatePairingCode, PairRateLimiter, readJson } from "../pair-common.ts";
import { generateToken, hashSecret, sameHash } from "../tokens.ts";
import type { BrowserDeps } from "./deps.ts";

export { generatePairingCode, PairRateLimiter };
export const PAIRING_TTL_MS = 10 * 60_000;
export { PAIR_LIMIT, PAIR_WINDOW_MS } from "../pair-common.ts";
const MAX_LABEL = 80;

/** Public pairing routes, mounted at /browser. */
export function createPairRoutes(deps: BrowserDeps): Hono {
  const hono = new Hono();
  const limiter = new PairRateLimiter(() => deps.now().getTime());
  // Polls are frequent (the extension waits for approval), so they get a roomier bucket: 60 per minute per client.
  const pollLimiter = new PairRateLimiter(() => deps.now().getTime(), 60);
  const tooLarge = (c: { json: (b: unknown, s: 413) => Response }): Response => c.json({ error: "request body too large" }, 413);

  hono.post("/pair", async (c) => {
    if (!limiter.allow(clientIp(c.req.raw, c.env))) return c.json({ error: "too many pairing requests" }, 429);
    let body: Record<string, unknown> | undefined;
    try {
      body = await readJson(c.req.raw);
    } catch {
      return tooLarge(c);
    }
    const label = body?.profileLabel;
    if (typeof label !== "string" || label.trim() === "" || label.length > MAX_LABEL) return c.json({ error: `profileLabel is required (1 to ${MAX_LABEL} characters)` }, 400);
    await deps.store.deleteExpiredPairings(deps.now());
    let code = generatePairingCode();
    for (let i = 0; i < 5 && (await deps.store.getPairing(code)); i++) code = generatePairingCode();
    const pollSecret = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
    const now = deps.now();
    const pairing: BrowserPairing = {
      code,
      profileLabel: label.trim(),
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + PAIRING_TTL_MS).toISOString(),
      pollSecretHash: hashSecret(pollSecret),
    };
    await deps.store.putPairing(pairing);
    return c.json({ code, pollSecret, expiresAt: pairing.expiresAt });
  });

  hono.post("/pair/poll", async (c) => {
    if (!pollLimiter.allow(clientIp(c.req.raw, c.env))) return c.json({ error: "too many poll requests" }, 429);
    let body: Record<string, unknown> | undefined;
    try {
      body = await readJson(c.req.raw);
    } catch {
      return tooLarge(c);
    }
    const code = body?.code;
    const secret = body?.pollSecret;
    if (typeof code !== "string" || typeof secret !== "string") return c.json({ error: "code and pollSecret are required" }, 400);
    const pairing = await deps.store.getPairing(code);
    // A wrong secret looks the same as an unknown code.
    if (!pairing || !sameHash(pairing.pollSecretHash, secret)) return c.json({ error: "no such pairing" }, 404);
    if (Date.parse(pairing.expiresAt) <= deps.now().getTime()) {
      await deps.store.deletePairing(code);
      return c.json({ error: "pairing expired" }, 410);
    }
    if (pairing.approvedBinding === undefined) return c.json({ pending: true }, 202);
    const binding: BrowserBinding | undefined = await deps.store.getBrowserBinding(pairing.approvedBinding);
    if (!binding || binding.state !== "active") {
      await deps.store.deletePairing(code);
      return c.json({ error: "binding revoked" }, 410);
    }
    // Atomic claim: of concurrent polls, exactly one gets the pairing and so the token.
    if (!(await deps.store.claimPairing(code))) return c.json({ error: "no such pairing" }, 404);
    const t = generateToken();
    await deps.store.addBrowserToken(binding.name, t.prefix, t.hash);
    deps.metrics?.browserPairing();
    // The only time the token is ever returned.
    return c.json({ binding: binding.name, token: t.token, target: binding.target });
  });

  return hono;
}
