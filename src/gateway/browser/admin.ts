import type { Hono } from "hono";
import { type BrowserBinding, type BrowserTarget } from "../../browser/types.ts";
import { GATEWAY_PROVIDERS } from "../types.ts";
import { generateToken } from "../tokens.ts";
import { BINDING_NAME, type BrowserDeps } from "./deps.ts";

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const MAX_IDENTITY = 200;

async function readJson(req: Request): Promise<unknown> {
  const text = await req.text();
  return text.trim() === "" ? {} : JSON.parse(text);
}

function slug(label: string): string {
  const s = label.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/g, "");
  return s || "browser";
}

const PROVIDER_LIST = GATEWAY_PROVIDERS.join(", ");

/** A provider name from a request: undefined when absent, a message when it is not a known provider. */
function parseProvider(raw: unknown, what: string): { provider?: string } | string {
  if (raw === undefined || raw === null || raw === "") return {};
  if (typeof raw !== "string" || !(GATEWAY_PROVIDERS as readonly string[]).includes(raw)) return `${what} must be one of: ${PROVIDER_LIST}`;
  return { provider: raw };
}

/**
 * Validates the target, or returns a message naming the problem. Unknown pools are refused. With a `provider`, the name must
 * exist in that provider's registry and the binding serves the tokens of that provider only. Without one the binding is the
 * older kind: it serves every provider's token of the name.
 */
async function parseTarget(deps: BrowserDeps, raw: unknown): Promise<BrowserTarget | string> {
  if (!isObj(raw)) return "target is required";
  const p = parseProvider(raw.provider, "target.provider");
  if (typeof p === "string") return p;
  const provider = p.provider;
  const scoped = provider !== undefined ? { provider } : {};
  if (raw.kind === "identity") {
    if (typeof raw.identity !== "string" || !raw.identity || raw.identity.length > MAX_IDENTITY) return "target.identity is required";
    const canonical = deps.browserIdentityExists ? await deps.browserIdentityExists(raw.identity, provider) : raw.identity;
    if (canonical === undefined) return `identity "${raw.identity}" is not a known identity${provider ? ` of provider ${provider}` : ""}`;
    return { kind: "identity", identity: canonical, ...scoped };
  }
  if (raw.kind === "pool") {
    if (typeof raw.pool !== "string" || !raw.pool || raw.pool.length > MAX_IDENTITY) return "target.pool is required";
    const members = await deps.browserPoolMembers?.(raw.pool, provider);
    if (members === undefined) return `"${raw.pool}" is not a known swap pool${provider ? ` of provider ${provider}` : ""}`;
    return { kind: "pool", pool: raw.pool, ...scoped };
  }
  return "target.kind must be identity or pool";
}

/** Admin routes for browser pairing, bindings and agent tokens. Mount behind the admin bearer check. */
export function registerBrowserAdmin(hono: Hono, deps: BrowserDeps): void {
  const { store } = deps;
  const err = (status: 400 | 404 | 409 | 410, message: string): Response => Response.json({ error: message }, { status });

  /** A name is taken only by an active binding; a revoked one can be reused. */
  const nameTaken = async (n: string): Promise<boolean> => (await store.getBrowserBinding(n))?.state === "active";

  hono.post("/browser/pairings/:code/approve", async (c) => {
    const code = c.req.param("code");
    let raw: unknown;
    try {
      raw = await readJson(c.req.raw);
    } catch {
      return err(400, "body is not valid JSON");
    }
    if (!isObj(raw)) return err(400, "body must be a JSON object");
    const pairing = await store.getPairing(code);
    if (!pairing) return err(404, "no such pairing");
    if (Date.parse(pairing.expiresAt) <= deps.now().getTime()) return err(410, "pairing expired");
    if (pairing.approvedBinding !== undefined) return err(409, "pairing already approved");
    const target = await parseTarget(deps, raw.target);
    if (typeof target === "string") return err(400, target);
    let name: string;
    if (raw.name !== undefined) {
      if (typeof raw.name !== "string" || !BINDING_NAME.test(raw.name)) return err(400, "name must be 1 to 63 lowercase letters, digits or -, start and end with a letter or digit");
      if (await nameTaken(raw.name)) return err(409, "a binding with that name exists");
      name = raw.name;
    } else {
      const base = slug(pairing.profileLabel);
      name = base;
      for (let i = 2; await nameTaken(name); i++) name = `${base}-${i}`;
    }
    const binding: BrowserBinding = { name, target, profileLabel: pairing.profileLabel, state: "active", createdAt: deps.now().toISOString() };
    // Reusing a revoked name: its old tokens must not authenticate the new binding, and its old chats must not reach it.
    const previous = await store.getBrowserBinding(name);
    await store.deleteBrowserTokens(name);
    await store.putBrowserBinding(binding);
    await store.putPairing({ ...pairing, approvedBinding: name });
    // Chat visibility already hides the older binding's chats (by approval time). This only ends their pods and records.
    // It never blocks the approval. The hook counts a failure in the metrics.
    if (previous?.state === "revoked" && deps.onBindingRevoked) {
      void deps.onBindingRevoked(name, Date.parse(binding.createdAt)).catch(() => undefined);
    }
    return c.json({ binding });
  });

  hono.get("/browser/bindings", async (c) => {
    const list = await store.listBrowserBindings();
    return c.json({ bindings: list.map((b) => {
      const v = deps.hub?.extensionVersion?.(b.name);
      return v ? { ...b, extensionVersion: v } : b;
    }) });
  });

  hono.delete("/browser/bindings/:name", async (c) => {
    const name = c.req.param("name");
    if (!(await store.getBrowserBinding(name))) return err(404, "no such binding");
    await store.revokeBrowserBinding(name);
    deps.hub?.revoke(name);
    // The chats of the binding end with it: a later binding of the same name must not list them.
    // Revoke always succeeds. The hook counts a failed clean-up in the metrics.
    await deps.onBindingRevoked?.(name).catch(() => undefined);
    return c.json({ binding: name, state: "revoked" });
  });

  /**
   * One agent token per (provider, identity). The body names the provider. A mint with a provider replaces the token of that
   * provider only: it never touches a token from before providers (that token has no provider). A caller that names none (an
   * older CLI) gets what it got before providers: a token with no provider, and every token of the identity is revoked. The
   * answer names the provider (when there is one) and the canonical identity, so a caller can tell a gateway that scopes tokens
   * by provider from an older one that does not.
   */
  hono.post("/browser/agents/:identity/tokens", async (c) => {
    const identity = c.req.param("identity");
    if (!identity || identity.length > MAX_IDENTITY) return err(400, "identity is required");
    let raw: unknown;
    try {
      raw = await readJson(c.req.raw);
    } catch {
      return err(400, "body is not valid JSON");
    }
    const p = parseProvider(isObj(raw) ? raw.provider : undefined, "provider");
    if (typeof p === "string") return err(400, p);
    const { provider } = p;
    const canonical = deps.browserIdentityExists ? await deps.browserIdentityExists(identity, provider) : identity;
    if (canonical === undefined) return err(404, `no such identity${provider ? ` of provider ${provider}` : ""}`);
    // With no provider this revokes every token of the identity, as a mint did before providers.
    await store.revokeAgentTokens(canonical, provider);
    const t = generateToken();
    await store.addAgentToken({ ...(provider !== undefined ? { provider } : {}), identity: canonical, prefix: t.prefix, hash: t.hash, createdAt: deps.now().toISOString() });
    // The only time the token is ever returned.
    return c.json({ token: t.token, ...(provider !== undefined ? { provider } : {}), identity: canonical });
  });

  /**
   * Revokes the token of the identity that has no provider (the one shared token of before providers) and nothing else. The CLI calls
   * it once a full mint has replaced that token in every folder. A gateway from before providers has no such route (404), so the
   * call can never revoke the tokens that the mint made.
   */
  hono.delete("/browser/agents/:identity/tokens/unscoped", async (c) => {
    const given = c.req.param("identity");
    const canonical = (await deps.browserIdentityExists?.(given)) ?? given;
    await store.revokeUnscopedAgentTokens(canonical);
    if (canonical !== given) await store.revokeUnscopedAgentTokens(given);
    return c.json({ identity: canonical, revoked: true, unscoped: true });
  });

  /** `?provider=<p>` revokes that provider's token only. Without it the identity's tokens under every provider go (the older meaning). */
  hono.delete("/browser/agents/:identity/tokens", async (c) => {
    const given = c.req.param("identity");
    const p = parseProvider(c.req.query("provider"), "provider");
    if (typeof p === "string") return err(400, p);
    const canonical = (await deps.browserIdentityExists?.(given, p.provider)) ?? given;
    await store.revokeAgentTokens(canonical, p.provider);
    if (canonical !== given) await store.revokeAgentTokens(given, p.provider);
    return c.json({ ...(p.provider ? { provider: p.provider } : {}), identity: canonical, revoked: true });
  });
}
