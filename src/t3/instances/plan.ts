// Maps the live gateway app list to the T3 provider instances that must exist. Pure: no file, no network, no cached list.
// Every gateway provider declares its T3 protocol driver shape once in `T3_PROVIDER_REGISTRY` (typed over `GatewayProvider`).
// Pattern (the one `src/t3/favourites/mapping.ts` reads):
//   claude, codex: pool `<provider>-pool`, pin `t3-<provider>-<identity>`
//   opencode:      pool `t3-opencode-pool`, pin `t3-opencode-<identity>`
//   grok:          `t3-grok-<x>` as the `acpRegistry` agent `grok-build` (T3 0.1.14 retired the native `grok` driver; the earlier twin `t3-grok-<x>-acp` is removed by the sync)
//   kimi:          ACP only, `t3-kimi-<x>-acp`
//   zai:           the ZCode CLI behind its ACP server, `t3-zai-<x>-acp` (an ACP entry of the `acpRegistry` driver with a local command; takes the anthropic-style app of its pool or identity)
//   gemini:        ACP, `t3-gemini-<x>-acp`; with the native switch (`geminiNative`) one T3 `antigravity` entry, `t3-gemini-<x>` (no suffix).
//                  An app of a Google AI Ultra login or the Ultra pool (gateway `route` `google-ai-plan`) is the OpenCode ACP agent
//                  `t3-gemini-<x>-opencode` instead (owner decision 13 Dec 2026: each login runs on the client of its route)
//   subq:          `t3-subq-<x>`, the OpenCode ACP agent with a folder `opencode.json` that names the OpenAI-style gateway app (`./subq.ts`); display name `<Identity> (SubQ)`
//   localllm:      `t3-localllm-<x>`, the OpenCode ACP agent with a folder `opencode.json` that names the OpenAI-style gateway app (`./localllm.ts`); display name `<Identity> (Llama)`
//   basalt:        `t3-basalt-<x>`, the OpenCode ACP agent with a folder `opencode.json` that names the OpenAI-style gateway app (`./basalt.ts`); display name `<Identity> (Basalt)`
// where <x> is `pool` for a pool app and the pinned identity for a pin.

import { GATEWAY_PROVIDERS, type GatewayProvider } from "../../gateway/types.ts";

/**
 * The fields of one gateway app (`GET /apps`) that the plan reads. A zai app of either style gives the same `-acp` instance
 * id, so an app list that holds only an OpenAI-style zai app never removes the instance. The gateway forwards by app style,
 * never by request path, and the `-acp` instance of Z.ai runs the real ZCode CLI (`./zcode.ts`), which calls
 * `<app>/v1/messages` (Anthropic messages), so the instance takes the anthropic-style app when the list has one.
 * The ids `t3-zcode-*` stay the user's: they are never planned here.
 */
export interface GatewayApp {
  name: string;
  provider: string;
  /** The API style of the app: `anthropic`, `openai`, or `gemini`. */
  style: string;
  target: { kind: "pool" | "pin"; identity?: string; provider?: string; route?: string };
  state: string;
  /** Optional model allowlist configured on the gateway app. */
  models?: readonly string[];
  /** Gemini only: the login route the app serves (a pool's own route, or a pin's login route). `google-ai-plan` selects OpenCode. */
  route?: string;
}

export type InstanceKind = "claude" | "codex" | "opencode" | "grok" | "acp-kimi" | "acp-zai" | "acp-gemini" | "antigravity" | "opencode-gemini" | "opencode-subq" | "opencode-localllm" | "opencode-basalt";

/** T3 Code provider driver written into settings.json. */
export type T3DriverName = "claudeAgent" | "codex" | "antigravity" | "grok" | "opencode" | "acpRegistry";

/** What changes the plan. `geminiNative`: Gemini is one T3 `antigravity` driver entry (no `-acp` twin). Off: nothing changes. */
export interface PlanOptions {
  geminiNative?: boolean;
  /** Optional override registry for tests; defaults to `T3_PROVIDER_REGISTRY`. */
  registry?: Readonly<Record<string, T3ProviderSpec | null>>;
}

export interface PlannedInstance {
  id: string;
  kind: InstanceKind;
  provider: string;
  app: string;
  /** `pool` or the pinned identity. */
  who: string;
  /** The API style of `app`. A zai ACP instance is made only for an anthropic-style app. */
  style: string;
  /** Deduplicated model list from the gateway app, when set. */
  models?: readonly string[];
}

export interface InstanceKindSpec {
  readonly kind: InstanceKind;
  readonly suffix: string;
  /** T3 Code driver name for host runs. */
  readonly driver: T3DriverName;
  /** T3 Code driver name for pod runs, when different from `driver`. */
  readonly podDriver?: T3DriverName;
}

export interface T3ProviderSpec {
  /** Human-readable provider label used in generated display names. */
  readonly label: string;
  /** Earlier generated labels that sync upgrades to `label` when an entry still uses the generated name. */
  readonly earlierLabels?: readonly string[];
  /** Optional accent colour for newly created pinned instances. */
  readonly pinAccent?: string;
  /** The `<provider>-pool` form (claude, codex) instead of `t3-<provider>-pool`. */
  readonly barePool?: boolean;
  /** Active instance kinds with the id suffix and T3 driver each uses. */
  readonly kinds: readonly InstanceKindSpec[];
  /** Optional selector when a feature switch swaps the active kind (e.g. `geminiNative`). */
  readonly selectKinds?: (opts: PlanOptions) => readonly InstanceKindSpec[];
  /** Optional per-app selector that wins over `selectKinds` (e.g. the OpenCode form of a Google AI Ultra gemini app). Undefined: no override. */
  readonly kindsForApp?: (app: GatewayApp) => readonly InstanceKindSpec[] | undefined;
  /**
   * All kinds accepted by ID lookup and parsing (defaults to `kinds`).
   * Gemini holds two id forms (`-acp` and native), so both must resolve during rollout.
   */
  readonly lookupKinds?: readonly InstanceKindSpec[];
  /** Preferred gateway API style when multiple active apps map to one instance. */
  readonly preferredStyle?: string;
  /** Whether pod flavour creates a companion `<id>-usage` instance. */
  readonly podUsageCompanion?: boolean;
  /** Earlier `-acp` twin that still parses to this provider and is pruned once the native instance is ready. */
  readonly legacyAcpTwin?: {
    readonly suffix: "-acp";
    readonly matchesEntry: (entry: unknown) => boolean;
  };
  /** Optional ownership guard for unsuffixed IDs when an unsuffixed form is gated by a switch. */
  readonly ownsUnsuffixedId?: (id: string, opts: { planned?: boolean; entry?: unknown }) => boolean;
}

const STRICT_WHO = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const RETIRED_CLAUDE_HOME = /^t3-claude-(?:kimi|zai)(?:-|$)/;

/** True for a Gemini id without `-acp` (the native form). A hand-made `t3-gemini-*` entry has such an id too, see `isNativeGeminiEntry`. */
export const isNativeGeminiId = (id: string): boolean => /^t3-gemini-.+/.test(id) && !id.endsWith("-acp") && !id.endsWith("-usage") && !id.endsWith("-opencode");

/** True for an entry that this sync made in the native form: driver `antigravity` and an environment item named `AIS_GATEWAY_AGY_APP`. */
export function isNativeGeminiEntry(entry: unknown): boolean {
  const o = typeof entry === "object" && entry !== null ? (entry as Record<string, unknown>) : undefined;
  if (o?.driver !== "antigravity" || !Array.isArray(o.environment)) return false;
  return o.environment.some((e) => typeof e === "object" && e !== null && (e as Record<string, unknown>).name === "AIS_GATEWAY_AGY_APP");
}

/** True for the entry of a Grok ACP twin: the registry agent `grok-build`. A native entry of an identity named `*-acp` is not one. */
export function isGrokTwinEntry(entry: unknown): boolean {
  const o = typeof entry === "object" && entry !== null ? (entry as Record<string, unknown>) : undefined;
  const cfg = typeof o?.config === "object" && o.config !== null ? (o.config as Record<string, unknown>) : undefined;
  return o?.driver === "acpRegistry" && cfg?.agentId === "grok-build";
}

const GEMINI_ACP_KINDS: readonly InstanceKindSpec[] = [{ kind: "acp-gemini", suffix: "-acp", driver: "acpRegistry" }];
const GEMINI_NATIVE_KINDS: readonly InstanceKindSpec[] = [{ kind: "antigravity", suffix: "", driver: "antigravity" }];
/** The Google AI Ultra form: the OpenCode ACP agent (`./gemini-opencode.ts`), the client that route is allowed for. */
export const GEMINI_OPENCODE_SUFFIX = "-opencode";
const GEMINI_OPENCODE_KINDS: readonly InstanceKindSpec[] = [{ kind: "opencode-gemini", suffix: GEMINI_OPENCODE_SUFFIX, driver: "acpRegistry" }];
/** The gateway login route of Google AI Ultra (`GeminiPoolRoute`). */
const GEMINI_ULTRA_ROUTE = "google-ai-plan";
/**
 * The listed `route` of a gemini pin whose login route the gateway could not read. The plan makes no instance for it and keeps the
 * entries it has (`heldInstanceIds`), so a read failure never flips an Ultra login to the agy form.
 */
export const GEMINI_ROUTE_UNKNOWN = "unknown";

/** The login route of an app: the listed `route`, else the stored pool `target.route` (the admin and ensurer pass the stored app). */
export const appRoute = (app: GatewayApp): string | undefined => app.route ?? (app.target.kind === "pool" ? app.target.route : undefined);

/**
 * Single declarative provider-registry table typed over `GatewayProvider`.
 * Adding a provider to `GATEWAY_PROVIDERS` requires an explicit T3 spec (or `null` when no T3 driver exists yet).
 */
export const T3_PROVIDER_REGISTRY: Readonly<Record<GatewayProvider, T3ProviderSpec | null>> = {
  claude: {
    label: "Claude",
    pinAccent: "#df25eb",
    barePool: true,
    kinds: [{ kind: "claude", suffix: "", driver: "claudeAgent" }],
  },
  codex: {
    label: "Codex",
    pinAccent: "#c355c6",
    barePool: true,
    kinds: [{ kind: "codex", suffix: "", driver: "codex" }],
  },
  opencode: {
    label: "OpenCode Go",
    kinds: [{ kind: "opencode", suffix: "", driver: "opencode", podDriver: "acpRegistry" }],
    podUsageCompanion: true,
  },
  grok: {
    label: "Grok",
    kinds: [{ kind: "grok", suffix: "", driver: "acpRegistry" }],
    legacyAcpTwin: { suffix: "-acp", matchesEntry: isGrokTwinEntry },
  },
  kimi: {
    label: "Kimi",
    kinds: [{ kind: "acp-kimi", suffix: "-acp", driver: "acpRegistry" }],
  },
  zai: {
    label: "Z.AI",
    kinds: [{ kind: "acp-zai", suffix: "-acp", driver: "acpRegistry" }],
    preferredStyle: "anthropic",
  },
  gemini: {
    label: "Gemini",
    kinds: GEMINI_ACP_KINDS,
    selectKinds: (opts) => (opts.geminiNative ? GEMINI_NATIVE_KINDS : GEMINI_ACP_KINDS),
    kindsForApp: (app) => (appRoute(app) === GEMINI_ULTRA_ROUTE ? GEMINI_OPENCODE_KINDS : undefined),
    lookupKinds: [...GEMINI_ACP_KINDS, ...GEMINI_OPENCODE_KINDS, ...GEMINI_NATIVE_KINDS],
    ownsUnsuffixedId: (_id, opts) => opts.planned === true || isNativeGeminiEntry(opts.entry),
  },
  subq: {
    label: "SubQ",
    kinds: [{ kind: "opencode-subq", suffix: "", driver: "acpRegistry" }],
  },
  bedrock: null,
  grokbuild: null,
  localllm: {
    label: "Llama",
    earlierLabels: ["Local LLM"],
    kinds: [{ kind: "opencode-localllm", suffix: "", driver: "acpRegistry" }],
  },
  basalt: {
    label: "Basalt",
    kinds: [{ kind: "opencode-basalt", suffix: "", driver: "acpRegistry" }],
  },
};

/** Every gateway provider that has an active T3 provider specification. */
export const T3_PROVIDERS: readonly GatewayProvider[] = GATEWAY_PROVIDERS.filter((p) => T3_PROVIDER_REGISTRY[p] !== null);

/** Looks up the T3 provider specification for `provider`, ignoring inherited object keys. */
export function providerSpecOf(provider: string, registry: Readonly<Record<string, T3ProviderSpec | null>> = T3_PROVIDER_REGISTRY): T3ProviderSpec | undefined {
  if (!Object.hasOwn(registry, provider)) return undefined;
  return registry[provider] ?? undefined;
}

const activeKindsOf = (spec: T3ProviderSpec, opts: PlanOptions, app?: GatewayApp): readonly InstanceKindSpec[] =>
  (app ? spec.kindsForApp?.(app) : undefined) ?? spec.selectKinds?.(opts) ?? spec.kinds;
const lookupKindsOf = (spec: T3ProviderSpec): readonly InstanceKindSpec[] => spec.lookupKinds ?? spec.kinds;
const baseId = (provider: string, spec: T3ProviderSpec, who: string): string => (who === "pool" && spec.barePool ? `${provider}-pool` : `t3-${provider}-${who}`);

/** Resolves the T3 driver name for an instance kind and flavour from the registry table. */
export function driverForKind(kind: InstanceKind, flavour: "host" | "pod" = "host"): T3DriverName {
  for (const spec of Object.values(T3_PROVIDER_REGISTRY)) {
    if (!spec) continue;
    for (const k of lookupKindsOf(spec)) {
      if (k.kind === kind) return flavour === "pod" ? (k.podDriver ?? k.driver) : k.driver;
    }
  }
  throw new Error(`unknown T3 instance kind: ${kind}`);
}

function normalizeModels(models: readonly string[] | undefined): readonly string[] | undefined {
  if (!models || models.length === 0) return undefined;
  const cleaned = [...new Set(models.map((m) => m.trim()).filter((m) => m.length > 0))];
  return cleaned.length > 0 ? cleaned : undefined;
}

/** The consumer (app group) of the planned apps: the pool app `agents-<provider>` and the pin apps `t3-<provider>-<identity>`. Equals `consumerOf` of those names. */
export const POOL_CONSUMER = "agents";
export const PIN_CONSUMER = "t3";

/** Who the app serves, or undefined when it is not a T3 app of a known provider. */
function appWho(app: GatewayApp, opts: PlanOptions = {}): string | undefined {
  const spec = providerSpecOf(app.provider, opts.registry);
  if (!spec || app.state !== "active") return undefined;
  const who = app.target.kind === "pool" ? "pool" : app.target.identity;
  if (!who || !STRICT_WHO.test(who)) return undefined;
  if (appRoute(app) === GEMINI_ROUTE_UNKNOWN) return undefined;
  // These pin names would take the id of another instance (the pool, an ACP twin, a usage twin): no instance is made for them.
  if (app.target.kind === "pin" && (who === "pool" || /-(?:acp|usage|opencode)$/.test(who))) return undefined;
  if (app.target.kind === "pool") {
    // The gemini Ultra pool app (`agents-gemini-opencode`, gateway-ensure.ts `poolAppName`) is a second pool of the same provider.
    const names = [`agents-${app.provider}`, `t3-${app.provider}-pool`, ...(app.provider === "gemini" && appRoute(app) === GEMINI_ULTRA_ROUTE ? [`agents-${app.provider}-opencode`] : [])];
    return names.includes(app.name) ? who : undefined;
  }
  return app.name.startsWith(`t3-${app.provider}-`) ? who : undefined;
}

/**
 * Ids the sync must keep although no app plans them: every form of a gemini pin whose login route is unknown this run
 * (`GEMINI_ROUTE_UNKNOWN`). The entry it has stays as it is until a later run reads the route.
 */
export function heldInstanceIds(apps: readonly GatewayApp[], opts: PlanOptions = {}): string[] {
  const out: string[] = [];
  for (const app of apps) {
    if (app.provider !== "gemini" || app.state !== "active" || app.target.kind !== "pin" || appRoute(app) !== GEMINI_ROUTE_UNKNOWN) continue;
    const who = app.target.identity;
    if (!who || !STRICT_WHO.test(who) || /-(?:acp|usage|opencode)$/.test(who) || !app.name.startsWith("t3-gemini-")) continue;
    out.push(...instanceIdsFor(app.provider, who, opts.registry));
  }
  return out;
}

/** The instance ids one app owns (empty when it is no T3 app). */
export function instanceIdsForApp(app: GatewayApp, opts: PlanOptions = {}): string[] {
  const who = appWho(app, opts);
  const spec = providerSpecOf(app.provider, opts.registry);
  if (!who || !spec) return [];
  return activeKindsOf(spec, opts, app).map((k) => `${baseId(app.provider, spec, who)}${k.suffix}`);
}

/**
 * True for the instance id of a gateway pool (`claude-pool`, `t3-<provider>-pool`, and the ACP twin `t3-grok-pool-acp`).
 * A pin has the identity in the same place, and a pin can never be named `pool` (`appWho` refuses it).
 */
export function isPoolInstanceId(id: string): boolean {
  // The native Gemini pool id (`t3-gemini-pool`, no `-acp`) is a pool id too: it is a pool id like the others.
  return (isManagedInstanceId(id) || isNativeGeminiId(id)) && parseInstanceId(id)?.who === "pool";
}

/** The instances the live app list asks for. Sorted by id (T3 Code ignores this order and sorts by display name, see docs/agents/gateway.md, "Order in T3 Code"). */
export function planT3Instances(apps: readonly GatewayApp[], opts: PlanOptions = {}): PlannedInstance[] {
  const byId = new Map<string, PlannedInstance>();
  for (const app of apps) {
    const who = appWho(app, opts);
    const spec = providerSpecOf(app.provider, opts.registry);
    if (!who || !spec) continue;
    const named = (a: string): boolean => a === baseId(app.provider, spec, who) || (who === "pool" && (a === `agents-${app.provider}` || a === `agents-${app.provider}-opencode`));
    const models = normalizeModels(app.models);
    for (const k of activeKindsOf(spec, opts, app)) {
      const id = `${baseId(app.provider, spec, who)}${k.suffix}`;
      const next: PlannedInstance = { id, kind: k.kind, provider: app.provider, app: app.name, who, style: app.style, ...(models ? { models } : {}) };
      const have = byId.get(id);
      // Two active apps for one instance: the provider's preferred style first (e.g. anthropic for Z.AI), then the app
      // named after the instance, then the first by name.
      const rank = (p: PlannedInstance): number => (spec.preferredStyle && p.style !== spec.preferredStyle ? 2 : 0) + (named(p.app) ? 0 : 1);
      if (!have || rank(next) < rank(have) || (rank(next) === rank(have) && app.name < have.app)) byId.set(id, next);
    }
  }
  return [...byId.values()].sort((a, b) => (a.id < b.id ? -1 : 1));
}

/**
 * True for an instance id this tool owns: a pool id or `t3-<provider>-...` of a registered provider. Usage-only (`-usage`) and
 * ZCode (`t3-zcode-*`) instances are never owned. Each provider's allowed suffixes and ownership guards come from `T3_PROVIDER_REGISTRY`.
 */
export function isManagedInstanceId(id: string, opts: { planned?: boolean; entry?: unknown; registry?: Readonly<Record<string, T3ProviderSpec | null>> } = {}): boolean {
  if (id.endsWith("-usage")) return false;
  const registry = opts.registry ?? T3_PROVIDER_REGISTRY;
  for (const [provider, spec] of Object.entries(registry)) {
    if (!spec) continue;
    if (spec.legacyAcpTwin) {
      const prefix = `t3-${provider}-`;
      const suffix = spec.legacyAcpTwin.suffix;
      if (id.startsWith(prefix) && id.endsWith(suffix)) {
        const who = id.slice(prefix.length, id.length - suffix.length);
        if (STRICT_WHO.test(who)) {
          if (opts.entry !== undefined && !opts.planned && !spec.legacyAcpTwin.matchesEntry(opts.entry)) return false;
          return true;
        }
      }
    }
    const sorted = [...lookupKindsOf(spec)].sort((a, b) => b.suffix.length - a.suffix.length);
    for (const k of sorted) {
      if (spec.barePool && id === `${provider}-pool${k.suffix}`) {
        return k.suffix === "" && spec.ownsUnsuffixedId ? spec.ownsUnsuffixedId(id, opts) : true;
      }
      const prefix = `t3-${provider}-`;
      if (!id.startsWith(prefix) || !id.endsWith(k.suffix)) continue;
      const who = id.slice(prefix.length, id.length - k.suffix.length);
      if (!STRICT_WHO.test(who)) continue;
      return k.suffix === "" && spec.ownsUnsuffixedId ? spec.ownsUnsuffixedId(id, opts) : true;
    }
  }
  return false;
}

/** True for a pod companion `<id>-usage` entry belonging to a provider with `podUsageCompanion`. */
export function isPodUsageCompanionId(id: string, registry: Readonly<Record<string, T3ProviderSpec | null>> = T3_PROVIDER_REGISTRY): boolean {
  if (!id.endsWith("-usage")) return false;
  const base = id.slice(0, -"-usage".length);
  const parsed = parseInstanceId(base, registry);
  if (!parsed || !STRICT_WHO.test(parsed.who)) return false;
  return providerSpecOf(parsed.provider, registry)?.podUsageCompanion === true;
}

/** The id of the ACP twin that an earlier release made for a Grok instance (`t3-grok-<x>-acp`), or undefined for any other id. */
export function grokTwinNative(id: string): string | undefined {
  const m = /^(t3-grok-[A-Za-z0-9][A-Za-z0-9._-]*)-acp$/.exec(id);
  return m?.[1];
}

/**
 * If `id` is a retired legacy `-acp` twin whose entry matches its provider's legacy matcher, returns the replacement native id.
 */
export function legacyTwinTarget(id: string, entry: unknown, registry: Readonly<Record<string, T3ProviderSpec | null>> = T3_PROVIDER_REGISTRY): string | undefined {
  for (const [provider, spec] of Object.entries(registry)) {
    if (!spec?.legacyAcpTwin) continue;
    const prefix = `t3-${provider}-`;
    const suffix = spec.legacyAcpTwin.suffix;
    if (!id.startsWith(prefix) || !id.endsWith(suffix)) continue;
    const who = id.slice(prefix.length, id.length - suffix.length);
    if (!STRICT_WHO.test(who)) continue;
    if (!spec.legacyAcpTwin.matchesEntry(entry)) return undefined;
    return `${prefix}${who}`;
  }
  return undefined;
}

/**
 * Returns the replacement id when `id` belongs to a multi-form provider (such as Gemini `-acp` vs native) and another form
 * for the same `(provider, who)` is active in `plannedIds`.
 */
export function alternateFormTarget(id: string, plannedIds: ReadonlySet<string>, registry: Readonly<Record<string, T3ProviderSpec | null>> = T3_PROVIDER_REGISTRY): string | undefined {
  if (plannedIds.has(id)) return undefined;
  const parsed = parseInstanceId(id, registry);
  if (!parsed) return undefined;
  const spec = providerSpecOf(parsed.provider, registry);
  if (!spec || lookupKindsOf(spec).length < 2) return undefined;
  return instanceIdsFor(parsed.provider, parsed.who, registry).find((candidate) => candidate !== id && plannedIds.has(candidate));
}

/**
 * The instance ids for a provider and a pool (`who` = "pool") or identity, best first. Empty for an unknown provider. Gemini lists
 * the `-acp` id and the native id (no suffix): a node holds one of them.
 */
export function instanceIdsFor(provider: string, who: string, registry: Readonly<Record<string, T3ProviderSpec | null>> = T3_PROVIDER_REGISTRY): string[] {
  const spec = providerSpecOf(provider, registry);
  return spec ? [...new Set(lookupKindsOf(spec).map((k) => `${baseId(provider, spec, who)}${k.suffix}`))] : [];
}

/**
 * The provider and the pool or identity an instance id stands for, or undefined for an id that is not a gateway instance.
 * Inverse of `instanceIdsFor`; a gemini id parses with or without `-acp`. The Claude homes that route to Kimi or Z.ai models (`t3-claude-kimi-*`, `t3-claude-zai-*`)
 * are retired and map to nothing.
 */
export function parseInstanceId(id: string, registry: Readonly<Record<string, T3ProviderSpec | null>> = T3_PROVIDER_REGISTRY): { provider: string; who: string } | undefined {
  if (id.endsWith("-usage") || RETIRED_CLAUDE_HOME.test(id)) return undefined;
  for (const [provider, spec] of Object.entries(registry)) {
    if (!spec) continue;
    if (spec.legacyAcpTwin) {
      const prefix = `t3-${provider}-`;
      const suffix = spec.legacyAcpTwin.suffix;
      if (id.startsWith(prefix) && id.endsWith(suffix)) {
        const who = id.slice(prefix.length, id.length - suffix.length);
        if (STRICT_WHO.test(who)) return { provider, who };
      }
    }
    // Longest suffix first so `-acp` matches before an empty suffix.
    for (const k of [...lookupKindsOf(spec)].sort((a, b) => b.suffix.length - a.suffix.length)) {
      const prefix = spec.barePool && id === `${provider}-pool${k.suffix}` ? `${provider}-` : `t3-${provider}-`;
      if (!id.startsWith(prefix) || !id.endsWith(k.suffix) || id.length <= prefix.length + k.suffix.length) continue;
      return { provider, who: id.slice(prefix.length, id.length - k.suffix.length) };
    }
  }
  return undefined;
}
