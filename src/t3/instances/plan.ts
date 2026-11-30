// Maps the live gateway app list to the T3 provider instances that must exist. Pure: no file, no network, no cached list.
// A new app of a known provider gives its instances with no code change. Pattern (the one `src/t3/favourites/mapping.ts` reads):
//   claude, codex: pool `<provider>-pool`, pin `t3-<provider>-<identity>`
//   opencode:      pool `t3-opencode-pool`, pin `t3-opencode-<identity>`
//   grok:          `t3-grok-<x>` on T3's native `grok` driver only (the earlier ACP twin `t3-grok-<x>-acp` is removed by the sync)
//   kimi:          ACP only, `t3-kimi-<x>-acp`
//   zai:           the ZCode CLI behind its ACP server, `t3-zai-<x>-acp` (an ACP entry of the `acpRegistry` driver with a local command)
//   gemini:        ACP, `t3-gemini-<x>-acp`; with the native switch (`geminiNative`) one T3 `antigravity` entry, `t3-gemini-<x>` (no suffix)
// where <x> is `pool` for a pool app and the pinned identity for a pin.

/**
 * The fields of one gateway app (`GET /apps`) that the plan reads. The plan works for either app style (anthropic or openai):
 * a zai app of either style gives the same `-acp` instance, because the gateway routes a Z.ai request by its path family
 * (`effectiveStyle` in `src/gateway/routes.ts`). The `-acp` instance of Z.ai runs the real ZCode CLI (`./zcode.ts`): it calls
 * `<app>/v1/messages` (the Anthropic path family), whatever the style of the app. The ids `t3-zcode-*` stay the user's: they are
 * never planned here.
 */
export interface GatewayApp {
  name: string;
  provider: string;
  target: { kind: "pool" | "pin"; identity?: string; provider?: string };
  state: string;
}

export type InstanceKind = "claude" | "codex" | "opencode" | "grok" | "acp-kimi" | "acp-zai" | "acp-gemini" | "antigravity";

/** What changes the plan. `geminiNative`: Gemini is one T3 `antigravity` driver entry (no `-acp` twin). Off: nothing changes. */
export interface PlanOptions {
  geminiNative?: boolean;
}

export interface PlannedInstance {
  id: string;
  kind: InstanceKind;
  provider: string;
  app: string;
  /** `pool` or the pinned identity. */
  who: string;
}

interface ProviderShape {
  /** Instance kinds with the id suffix each adds. */
  kinds: ReadonlyArray<{ kind: InstanceKind; suffix: string }>;
  /** The `<provider>-pool` form (claude, codex) instead of `t3-<provider>-pool`. */
  barePool?: boolean;
}

const PROVIDERS: Record<string, ProviderShape> = {
  claude: { kinds: [{ kind: "claude", suffix: "" }], barePool: true },
  codex: { kinds: [{ kind: "codex", suffix: "" }], barePool: true },
  opencode: { kinds: [{ kind: "opencode", suffix: "" }] },
  grok: { kinds: [{ kind: "grok", suffix: "" }] },
  kimi: { kinds: [{ kind: "acp-kimi", suffix: "-acp" }] },
  zai: { kinds: [{ kind: "acp-zai", suffix: "-acp" }] },
  gemini: { kinds: [{ kind: "acp-gemini", suffix: "-acp" }] },
};

const NATIVE_GEMINI: ProviderShape = { kinds: [{ kind: "antigravity", suffix: "" }] };
const shapeOf = (provider: string, opts: PlanOptions): ProviderShape | undefined => (provider === "gemini" && opts.geminiNative ? NATIVE_GEMINI : PROVIDERS[provider]);

/**
 * The kinds a LOOKUP accepts (id to provider, provider to ids). Gemini holds two id forms: the `-acp` twin and the native one
 * (no suffix). Nodes switch to the native form one at a time, so both must resolve. The plan never uses this list.
 */
const LOOKUP_KINDS: Record<string, ProviderShape["kinds"]> = { gemini: [...PROVIDERS.gemini!.kinds, ...NATIVE_GEMINI.kinds] };
const lookupKinds = (provider: string, shape: ProviderShape): ProviderShape["kinds"] => LOOKUP_KINDS[provider] ?? shape.kinds;

const baseId = (provider: string, shape: ProviderShape, who: string): string => (who === "pool" && shape.barePool ? `${provider}-pool` : `t3-${provider}-${who}`);

/** Who the app serves, or undefined when it is not a T3 app of a known provider. */
function appWho(app: GatewayApp, opts: PlanOptions = {}): string | undefined {
  const shape = shapeOf(app.provider, opts);
  if (!shape || app.state !== "active") return undefined;
  const who = app.target.kind === "pool" ? "pool" : app.target.identity;
  if (!who || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(who)) return undefined;
  // These pin names would take the id of another instance (the pool, an ACP twin, a usage twin): no instance is made for them.
  if (app.target.kind === "pin" && (who === "pool" || /-(?:acp|usage)$/.test(who))) return undefined;
  if (app.target.kind === "pool") return app.name === `agents-${app.provider}` || app.name === `t3-${app.provider}-pool` ? who : undefined;
  return app.name.startsWith(`t3-${app.provider}-`) ? who : undefined;
}

/** The instance ids one app owns (empty when it is no T3 app). */
export function instanceIdsForApp(app: GatewayApp): string[] {
  const who = appWho(app);
  const shape = PROVIDERS[app.provider];
  if (!who || !shape) return [];
  return shape.kinds.map((k) => `${baseId(app.provider, shape, who)}${k.suffix}`);
}

const PROVIDER_RANK = new Map(Object.keys(PROVIDERS).map((p, i) => [p, i]));

/**
 * True for the instance id of a gateway pool (`claude-pool`, `t3-<provider>-pool`, and the ACP twin `t3-grok-pool-acp`).
 * A pin has the identity in the same place, and a pin can never be named `pool` (`appWho` refuses it).
 */
export function isPoolInstanceId(id: string): boolean {
  // The native Gemini pool id (`t3-gemini-pool`, no `-acp`) is a pool id too: it leads the list like the other pools.
  return (isManagedInstanceId(id) || isNativeGeminiId(id)) && parseInstanceId(id)?.who === "pool";
}

const rankOf = (id: string): number => PROVIDER_RANK.get(parseInstanceId(id)?.provider ?? "") ?? PROVIDER_RANK.size;

/** Pools before pins, then the provider order of `PROVIDERS`, then the id. A total order, so a run never changes it. */
function compareInstanceIds(a: string, b: string): number {
  const pa = isPoolInstanceId(a) ? 0 : 1;
  const pb = isPoolInstanceId(b) ? 0 : 1;
  return pa - pb || rankOf(a) - rankOf(b) || (a < b ? -1 : a > b ? 1 : 0);
}

/**
 * The order T3 Code shows the provider instances in. T3 lists them in the key order of `providerInstances` in settings.json
 * (see docs/agents/gateway.md, "Order in T3 Code"). The pool ids this tool owns go first, by provider order and id. Every
 * other id (pins, the user's own, ZCode, T3's defaults) keeps its place relative to the others, so a user's own choice of
 * order among them stays. Pure and idempotent.
 */
export function orderInstanceIds(ids: readonly string[]): string[] {
  const pools = ids.filter(isPoolInstanceId).sort(compareInstanceIds);
  return [...pools, ...ids.filter((id) => !isPoolInstanceId(id))];
}

/** The instances the live app list asks for. Sorted by id (the order in T3 Code is set by `orderInstanceIds`, not by this list). */
export function planT3Instances(apps: readonly GatewayApp[], opts: PlanOptions = {}): PlannedInstance[] {
  const byId = new Map<string, PlannedInstance>();
  for (const app of apps) {
    const who = appWho(app, opts);
    const shape = shapeOf(app.provider, opts);
    if (!who || !shape) continue;
    for (const k of shape.kinds) {
      const id = `${baseId(app.provider, shape, who)}${k.suffix}`;
      const next: PlannedInstance = { id, kind: k.kind, provider: app.provider, app: app.name, who };
      const have = byId.get(id);
      // Two active apps for one instance: the app named after the instance wins, then the first by name.
      const named = (a: string): boolean => a === baseId(app.provider, shape, who) || (who === "pool" && a === `agents-${app.provider}`);
      if (!have || (!named(have.app) && (named(app.name) || app.name < have.app))) byId.set(id, next);
    }
  }
  return [...byId.values()].sort((a, b) => (a.id < b.id ? -1 : 1));
}

const MANAGED = /^(?:(?:claude|codex)-pool|t3-(?:claude|codex|opencode|grok|kimi|zai|gemini)-[A-Za-z0-9][A-Za-z0-9._-]*)$/;

/** True for a Gemini id without `-acp` (the native form). A hand-made `t3-gemini-*` entry has such an id too, see `isNativeGeminiEntry`. */
export const isNativeGeminiId = (id: string): boolean => /^t3-gemini-.+/.test(id) && !id.endsWith("-acp") && !id.endsWith("-usage");

/** True for an entry that this sync made in the native form: driver `antigravity` and an environment item named `AIS_GATEWAY_AGY_APP`. */
export function isNativeGeminiEntry(entry: unknown): boolean {
  const o = typeof entry === "object" && entry !== null ? (entry as Record<string, unknown>) : undefined;
  if (o?.driver !== "antigravity" || !Array.isArray(o.environment)) return false;
  return o.environment.some((e) => typeof e === "object" && e !== null && (e as Record<string, unknown>).name === "AIS_GATEWAY_AGY_APP");
}

/**
 * True for an instance id this tool owns: a pool id or `t3-<provider>-...` of a known provider. Usage-only (`-usage`) and
 * ZCode (`t3-zcode-*`) instances are never owned. A kimi, zai or gemini id must end in `-acp` (the sync only makes those).
 * A Gemini id without `-acp` (the native form) is owned only when this run plans it (`planned`) or its existing `entry` has the
 * native shape (`isNativeGeminiEntry`). A hand-made `t3-gemini-mine` entry with another driver is never owned.
 */
export function isManagedInstanceId(id: string, opts: { planned?: boolean; entry?: unknown } = {}): boolean {
  if (!MANAGED.test(id) || id.endsWith("-usage")) return false;
  if (isNativeGeminiId(id)) return opts.planned === true || isNativeGeminiEntry(opts.entry);
  // A `t3-grok-<x>-acp` id is owned only when its entry is the `grok-build` twin (an entry that is absent counts as a twin: callers that ask by id only).
  if (grokTwinNative(id) !== undefined && opts.entry !== undefined && !opts.planned && !isGrokTwinEntry(opts.entry)) return false;
  if (/^t3-(?:kimi|zai|gemini)-/.test(id)) return id.endsWith("-acp");
  return true;
}

/** True for the entry of a Grok ACP twin: the registry agent `grok-build`. A native entry of an identity named `*-acp` is not one. */
export function isGrokTwinEntry(entry: unknown): boolean {
  const o = typeof entry === "object" && entry !== null ? (entry as Record<string, unknown>) : undefined;
  const cfg = typeof o?.config === "object" && o.config !== null ? (o.config as Record<string, unknown>) : undefined;
  return o?.driver === "acpRegistry" && cfg?.agentId === "grok-build";
}

/** The id of the ACP twin that an earlier release made for a Grok instance (`t3-grok-<x>-acp`), or undefined for any other id. */
export function grokTwinNative(id: string): string | undefined {
  const m = /^(t3-grok-[A-Za-z0-9][A-Za-z0-9._-]*)-acp$/.exec(id);
  return m?.[1];
}

/**
 * The instance ids for a provider and a pool (`who` = "pool") or identity, best first. Empty for an unknown provider. Gemini lists
 * the `-acp` id and the native id (no suffix): a node holds one of them.
 */
export function instanceIdsFor(provider: string, who: string): string[] {
  const shape = PROVIDERS[provider];
  return shape ? lookupKinds(provider, shape).map((k) => `${baseId(provider, shape, who)}${k.suffix}`) : [];
}

/**
 * The provider and the pool or identity an instance id stands for, or undefined for an id that is not a gateway instance.
 * Inverse of `instanceIdsFor`; a gemini id parses with or without `-acp`. The Claude homes that route to Kimi or Z.ai models (`t3-claude-kimi-*`, `t3-claude-zai-*`)
 * are retired and map to nothing.
 */
export function parseInstanceId(id: string): { provider: string; who: string } | undefined {
  // Lenient on the identity part (T3 and the favourites accept `+`, `:` and `@`): only the sync's removal rule is strict (`isManagedInstanceId`).
  const known = /^(?:(?:claude|codex)-pool|t3-(?:claude|codex|opencode|grok|kimi|zai|gemini)-.+)$/.test(id) && !id.endsWith("-usage") && !(/^t3-(?:kimi|zai)-/.test(id) && !id.endsWith("-acp"));
  if (!known || /^t3-claude-(?:kimi|zai)(?:-|$)/.test(id)) return undefined;
  // The removed Grok ACP twin still maps to the Grok instance it twinned (a favourite of it follows the native instance).
  const twin = grokTwinNative(id);
  if (twin) return { provider: "grok", who: twin.slice("t3-grok-".length) };
  for (const [provider, shape] of Object.entries(PROVIDERS)) {
    // Longest suffix first, and a leftover Grok twin is handled above.
    for (const k of [...lookupKinds(provider, shape)].sort((a, b) => b.suffix.length - a.suffix.length)) {
      const prefix = shape.barePool && id === `${provider}-pool${k.suffix}` ? `${provider}-` : `t3-${provider}-`;
      if (!id.startsWith(prefix) || !id.endsWith(k.suffix) || id.length <= prefix.length + k.suffix.length) continue;
      return { provider, who: id.slice(prefix.length, id.length - k.suffix.length) };
    }
  }
  return undefined;
}
