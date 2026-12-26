/** Pure ring-building, colour assignment, and tooltip text for the agents sunburst. No React imports. */
import type {
  GatewayAgentAccount,
  GatewayAgentIdle,
  GatewayAgents,
  GatewayAgentSession,
} from "../../types/api.ts";
import { inkOn, mixColour } from "./contrast.ts";
import { percent, type NodeArcKind, type NodeArcShape, type SunburstData, type SunburstNode } from "./geometry.ts";
import { colourAt, type SunburstMode } from "./palette.ts";

export { brightness, contrastRatio, inkOn, mixColour, toRgb } from "./contrast.ts";

export const DIRECT = "Direct Identity";
export const POOL_NOT_REPORTED = "Pool not reported";
export const IDENTITY_NOT_REPORTED = "Identity not reported";
export const PROVIDER_NOT_REPORTED = "Provider not reported";

/** Control-character prefixed keys so real pools/identities with the same label never collide. */
export const DIRECT_KEY = "\u0001direct";
export const POOL_NOT_REPORTED_KEY = "\u0001pool-not-reported";
export const IDENTITY_NOT_REPORTED_KEY = "\u0001identity-not-reported";

const BUILT_IN_LABELS = new Map<string, string>([
  [DIRECT_KEY, DIRECT],
  [POOL_NOT_REPORTED_KEY, POOL_NOT_REPORTED],
  [IDENTITY_NOT_REPORTED_KEY, IDENTITY_NOT_REPORTED],
]);

export const displayName = (key: string): string => BUILT_IN_LABELS.get(key) ?? key;

const canon = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, "");

/** Provider display names matching Headlamp's `TOOL_PROVIDERS`, extended with Google/Kimi/Bedrock/SubQ. */
const TOOL_PROVIDERS = new Map<string, string>([
  ["claude", "Anthropic"],
  ["claudecode", "Anthropic"],
  ["anthropic", "Anthropic"],
  ["codex", "OpenAI"],
  ["openai", "OpenAI"],
  ["google", "Google"],
  ["gemini", "Google"],
  ["grok", "xAI"],
  ["xai", "xAI"],
  ["zai", "Z.ai"],
  ["zcode", "Z.ai"],
  ["kimi", "Kimi"],
  ["moonshot", "Kimi"],
  ["ali", "Alibaba"],
  ["alibaba", "Alibaba"],
  ["qwen", "Alibaba"],
  ["opencode", "OpenCode"],
  ["opencodego", "OpenCode Go"],
  ["pi", "Pi"],
  ["bedrock", "Bedrock"],
  ["awsbedrock", "Bedrock"],
  ["subq", "SubQ"],
  ["grokbuild", "Grok Build"],
  ["localllm", "Local LLM"],
  ["basalt", "Basalt"],
]);

/** ProviderIcon keys for display names produced by `providerOfTool`. */
const DISPLAY_ICON_KEYS = new Map<string, string>([
  ["Anthropic", "anthropic"],
  ["OpenAI", "openai"],
  ["Google", "google"],
  ["xAI", "xai"],
  ["Z.ai", "zai"],
  ["Kimi", "kimi"],
  ["Alibaba", "qwen"],
  ["OpenCode", "opencode"],
  ["OpenCode Go", "opencode"],
  ["Pi", "pi"],
  ["Bedrock", "bedrock"],
  ["SubQ", "subq"],
  ["Grok Build", "grokbuild"],
  ["Local LLM", "localllm"],
  ["Basalt", "basalt"],
]);

export function providerOfTool(tool: string | undefined | null): string {
  const name = (tool ?? "").trim();
  if (name === "" || /^(agent|other|unknown)$/i.test(name)) return PROVIDER_NOT_REPORTED;
  return TOOL_PROVIDERS.get(canon(name)) ?? name;
}

export function providerIconKey(displayProvider: string): string | null {
  if (displayProvider === PROVIDER_NOT_REPORTED) return null;
  return DISPLAY_ICON_KEYS.get(displayProvider) ?? displayProvider.toLowerCase();
}

const GREY = {
  dark: { direct: "#A7ADB5", missing: "#6E747D" },
  light: { direct: "#6B7280", missing: "#A3A9B2" },
} as const satisfies Record<SunburstMode, { direct: string; missing: string }>;

/** Fixed provider ordering so provider colours stay stable across refreshes. */
export const PROVIDER_ORDER = [
  "claude",
  "codex",
  "xai",
  "zai",
  "opencode",
  "ali",
  "gemini",
  "kimi",
  "opencodego",
];

/**
 * Palette slots pools take: strictly disjoint from `PROVIDER_ORDER` slots
 * (`0..PROVIDER_ORDER.length - 1`) so pools never collide with provider hues.
 */
export const POOL_SLOTS = Array.from({ length: 8 }, (_, i) => PROVIDER_ORDER.length + i);

const PROVIDER_IDS = new Map<string, string>([
  ["anthropic", "claude"],
  ["openai", "codex"],
  ["google", "gemini"],
  ["gemini", "gemini"],
  ["xai", "xai"],
  ["zai", "zai"],
  ["kimi", "kimi"],
  ["opencode", "opencode"],
  ["opencodego", "opencodego"],
  ["alibaba", "ali"],
]);

export function providerIndex(group: string, all: ReadonlyArray<string>): number {
  const id = canon(group);
  const known = PROVIDER_ORDER.indexOf(id);
  if (known >= 0) return known;
  const extra = Array.from(new Set(all.map(canon)))
    .filter((g) => !PROVIDER_ORDER.includes(g))
    .sort();
  // Keep dynamic extra providers separated from pool slots as well.
  return PROVIDER_ORDER.length + POOL_SLOTS.length + extra.indexOf(id);
}

/** Alternating shade for identities inside one pool, keeping hue and WCAG contrast. */
export function identityShade(base: string, index: number, mode: SunburstMode): string {
  const away = mode === "dark" ? "#ffffff" : "#000000";
  const towards = mode === "dark" ? "#000000" : "#ffffff";
  const step = Math.floor(index / 2) % 3;
  if (index % 2 === 0) return mixColour(base, away, [22, 40, 55][step]!);
  return mixColour(base, towards, [24, 38, 50][step]!);
}

/** Deterministic colour for a provider name in either light or dark mode. */
export function providerColour(provider: string, all: ReadonlyArray<string>, mode: SunburstMode): string {
  if (provider === PROVIDER_NOT_REPORTED) return GREY[mode].missing;
  const id = (name: string): string => PROVIDER_IDS.get(canon(name)) ?? canon(name);
  return colourAt(providerIndex(id(provider), all.map(id)), mode);
}

export interface ArcRef {
  kind: NodeArcKind;
  nodeKey: string;
  categoryKey: string;
  key: string;
}

export interface ArcPaint {
  fill: string;
  ink: string;
}

export const arcId = (a: Pick<NodeArcShape, "kind" | "nodeKey" | "categoryKey" | "key">): string =>
  `${a.kind}\u0000${a.nodeKey}\u0000${a.categoryKey}\u0000${a.key}`;

export const nodeArcId = (nodeKey: string): string =>
  arcId({ kind: "node", nodeKey, categoryKey: "", key: nodeKey });

export const categoryArcId = (nodeKey: string, categoryKey: string): string =>
  arcId({ kind: "category", nodeKey, categoryKey, key: categoryKey });

export const categoryOf = (id: string): string => {
  const [kind, nodeKey, categoryKey] = id.split("\u0000");
  return kind === "child" ? categoryArcId(nodeKey ?? "", categoryKey ?? "") : id;
};

/** Build a deterministic paint lookup (`arc -> { fill, ink }`) from the sorted pool names. */
export function agentPaint(
  nodes: ReadonlyArray<SunburstNode>,
  mode: SunburstMode
): (arc: ArcRef) => ArcPaint | undefined {
  const grey = GREY[mode];
  const pools = nodes
    .map((n) => n.key)
    .filter((k) => k !== DIRECT_KEY && k !== POOL_NOT_REPORTED_KEY)
    .sort();
  const poolBase = (key: string): string => {
    if (key === DIRECT_KEY) return grey.direct;
    if (key === POOL_NOT_REPORTED_KEY) return grey.missing;
    const i = Math.max(0, pools.indexOf(key));
    return colourAt(i < POOL_SLOTS.length ? POOL_SLOTS[i]! : PROVIDER_ORDER.length + i, mode);
  };
  const providers = [
    ...new Set(nodes.flatMap((n) => n.categories.flatMap((c) => (c.children ?? []).map((k) => k.label)))),
  ];
  const identityIndex = new Map<string, number>();
  for (const n of nodes) {
    n.categories.forEach((c, i) => identityIndex.set(`${n.key}\u0000${c.key}`, i));
  }
  const providerOf = new Map<string, string>();
  for (const n of nodes) {
    for (const c of n.categories) {
      for (const k of c.children ?? []) {
        providerOf.set(`${n.key}\u0000${k.key}`, k.label);
      }
    }
  }
  return (arc) => {
    if (arc.kind === "free") return undefined;
    const base = poolBase(arc.nodeKey);
    let fill = base;
    if (arc.kind === "category") {
      const towards = mode === "dark" ? "#000000" : "#ffffff";
      fill =
        arc.categoryKey === IDENTITY_NOT_REPORTED_KEY
          ? mixColour(base, towards, 55)
          : identityShade(base, identityIndex.get(`${arc.nodeKey}\u0000${arc.key}`) ?? 0, mode);
    } else if (arc.kind === "child") {
      fill = providerColour(providerOf.get(`${arc.nodeKey}\u0000${arc.key}`) ?? "", providers, mode);
    }
    return { fill, ink: inkOn(fill) };
  };
}

export const accountTokens = (a: GatewayAgentAccount): number =>
  a.inputTokens + a.outputTokens + a.cacheReadTokens + a.cacheWriteTokens;

export function compactTokens(n: number): string {
  const units: Array<[number, string]> = [
    [1e12, "T"],
    [1e9, "B"],
    [1e6, "M"],
    [1e3, "K"],
  ];
  for (const [size, unit] of units) {
    if (n >= size) {
      const v = n / size;
      return `${v >= 100 ? Math.round(v) : Math.round(v * 10) / 10}${unit}`;
    }
  }
  return String(Math.round(n));
}

export function accountsNote(lists: GatewayAgentAccount[][]): string | undefined {
  const total = new Map<string, number>();
  for (const accounts of lists) {
    if (accounts.length < 2) continue;
    for (const a of accounts) {
      total.set(a.identity, (total.get(a.identity) ?? 0) + accountTokens(a));
    }
  }
  if (total.size === 0) return undefined;
  const split = Array.from(total)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([name, tokens]) => `${name} ${compactTokens(tokens)}`)
    .join(", ");
  return `${total.size} accounts: ${split}`;
}

const joinNotes = (...parts: Array<string | undefined>): string | undefined => {
  const kept = parts.filter((p): p is string => p !== undefined && p !== "");
  return kept.length > 0 ? kept.join(", ") : undefined;
};

const isKnownIdentity = (raw: string | undefined | null): string | null => {
  const trimmed = (raw ?? "").trim();
  if (trimmed === "" || trimmed === "-" || /^unknown$/i.test(trimmed)) return null;
  return trimmed;
};

/** Place one gateway session into `(poolKey, identityKey, provider)`. */
export function placeGatewayAgent(session: GatewayAgentSession): {
  poolKey: string;
  identityKey: string;
  provider: string;
} {
  const rawPool = (session.pool ?? "").trim();
  const poolKey =
    rawPool !== ""
      ? rawPool
      : session.route === "pin"
        ? DIRECT_KEY
        : POOL_NOT_REPORTED_KEY;

  const knownIdentity = isKnownIdentity(session.identity);
  const identityKey = knownIdentity ?? IDENTITY_NOT_REPORTED_KEY;

  return {
    poolKey,
    identityKey,
    provider: providerOfTool(session.provider),
  };
}

export interface GatewaySunburstModel {
  data: SunburstData;
  running: number | null;
  drawn: number;
  /** True when the API payload included a `sessions` array. */
  hasSessions: boolean;
  /** Idle pods drawn under Direct Identity (`route === "pin"` with a known identity). */
  pinnedIdleCount: number;
  /** Idle pods that cannot be placed onto the rings (pool/unknown route or missing identity). */
  unassignedIdle: GatewayAgentIdle[];
  /** Count of unassigned idle pods (not drawn). */
  idleCount: number;
  /** Total running agents not drawn on the rings (`max(0, running - drawn)`). */
  notDrawn: number;
}

/**
 * Convert `GET /api/processes`'s `gateway` payload into a 3-ring sunburst (`Pool -> Identity -> Provider`).
 * Pinned idle pods with a known login are drawn under `"Direct Identity"` with an `"idle"` note.
 * Remaining unassigned idle pods are returned in `unassignedIdle` for honest listing beside the chart.
 */
export function gatewayAgentsToSunburst(gateway: GatewayAgents | null | undefined): GatewaySunburstModel {
  if (!gateway || gateway.total === null) {
    return {
      data: { capacity: 0, categories: [], nodes: [] },
      running: null,
      drawn: 0,
      hasSessions: false,
      pinnedIdleCount: 0,
      unassignedIdle: [],
      idleCount: 0,
      notDrawn: 0,
    };
  }

  interface Leaf {
    n: number;
    noSessionId: number;
    working: number;
    idle: number;
    accounts: GatewayAgentAccount[][];
  }

  const tree = new Map<string, Map<string, Map<string, Leaf>>>();
  const addLeaf = (poolKey: string, identityKey: string, provider: string): Leaf => {
    const ids = tree.get(poolKey) ?? new Map<string, Map<string, Leaf>>();
    const providers = ids.get(identityKey) ?? new Map<string, Leaf>();
    const leaf = providers.get(provider) ?? {
      n: 0,
      noSessionId: 0,
      working: 0,
      idle: 0,
      accounts: [],
    };
    providers.set(provider, leaf);
    ids.set(identityKey, providers);
    tree.set(poolKey, ids);
    return leaf;
  };

  const hasSessions = Array.isArray(gateway.sessions);
  const sessions = gateway.sessions ?? [];
  for (const s of sessions) {
    const { poolKey, identityKey, provider } = placeGatewayAgent(s);
    const leaf = addLeaf(poolKey, identityKey, provider);
    leaf.n += 1;
    if (s.noSessionId || s.sessionId === null) leaf.noSessionId += 1;
    if (s.state === "working" || (s.inFlight ?? 0) > 0) leaf.working += 1;
    leaf.accounts.push(s.accounts ?? []);
  }

  let pinnedIdleCount = 0;
  const unassignedIdle: GatewayAgentIdle[] = [];
  for (const pod of gateway.idle ?? []) {
    const knownIdentity = pod.route === "pin" ? isKnownIdentity(pod.identity) : null;
    if (knownIdentity) {
      const leaf = addLeaf(DIRECT_KEY, knownIdentity, providerOfTool(pod.provider));
      leaf.n += 1;
      leaf.idle += 1;
      pinnedIdleCount += 1;
    } else {
      unassignedIdle.push(pod);
    }
  }

  const sumLeaves = (leaves: Iterable<Leaf>): number => {
    let n = 0;
    for (const l of leaves) n += l.n;
    return n;
  };
  const sumField = (leaves: Iterable<Leaf>, field: "noSessionId" | "working" | "idle"): number => {
    let n = 0;
    for (const l of leaves) n += l[field];
    return n;
  };
  const collectAccounts = (leaves: Iterable<Leaf>): GatewayAgentAccount[][] =>
    Array.from(leaves).flatMap((l) => l.accounts);

  const stateNote = (working: number, idle: number, noSessionId: number): string | undefined => {
    const parts: string[] = [];
    if (working > 0) parts.push(`${working} working`);
    if (idle > 0) parts.push(`${idle} idle`);
    if (noSessionId > 0) parts.push(`${noSessionId} without session id`);
    return parts.length > 0 ? parts.join(", ") : undefined;
  };

  const nodes: SunburstNode[] = Array.from(tree, ([poolKey, ids]) => {
    const categories = Array.from(ids, ([identityKey, providers]) => ({
      key: identityKey,
      label: displayName(identityKey),
      value: sumLeaves(providers.values()),
      detail: joinNotes(
        stateNote(
          sumField(providers.values(), "working"),
          sumField(providers.values(), "idle"),
          sumField(providers.values(), "noSessionId")
        ),
        accountsNote(collectAccounts(providers.values()))
      ),
      children: Array.from(providers, ([provider, leaf]) => ({
        key: `${identityKey}/${provider}`,
        label: provider,
        value: leaf.n,
        detail: joinNotes(stateNote(leaf.working, leaf.idle, leaf.noSessionId), accountsNote(leaf.accounts)),
      })).sort((a, b) => b.value - a.value || a.label.localeCompare(b.label)),
    })).sort((a, b) => b.value - a.value || a.label.localeCompare(b.label));
    const used = categories.reduce((s, c) => s + c.value, 0);
    return { key: poolKey, label: displayName(poolKey), capacity: used, used, categories };
  }).sort((a, b) => b.used - a.used || a.label.localeCompare(b.label));

  const drawn = nodes.reduce((s, n) => s + n.used, 0);
  const idleCount = unassignedIdle.length;
  const running = gateway.total;
  const notDrawn = Math.max(0, running - drawn);

  return {
    data: {
      capacity: drawn,
      categories: nodes.flatMap((n) => n.categories),
      nodes,
    },
    running,
    drawn,
    hasSessions,
    pinnedIdleCount,
    unassignedIdle,
    idleCount,
    notDrawn,
  };
}

/** Honest caption distinguishing unassigned idle pods from agents not listed by the gateway. */
export function agentCaption(
  running: number | null,
  drawn: number,
  notDrawn: number,
  options: { idleCount?: number; hasSessions?: boolean } = {}
): string {
  if (running === null) return "";
  const noun = running === 1 ? "agent" : "agents";
  if (options.hasSessions === false && running > 0) {
    return `${running} ${noun} running (session detail not provided)`;
  }
  if (notDrawn <= 0) {
    return `${running} ${noun} running`;
  }
  const idle = Math.max(0, Math.min(notDrawn, options.idleCount ?? 0));
  const unlisted = Math.max(0, notDrawn - idle);
  const parts: string[] = [];
  if (idle > 0) parts.push(`${idle} idle`);
  if (unlisted > 0) parts.push(`${unlisted} not listed by the gateway`);
  return `${running} ${noun} running, ${drawn} drawn (${parts.join(", ")})`;
}

export interface IdlePodGroup {
  key: string;
  pool: string;
  app: string;
  provider: string;
  count: number;
}

/** Group unassigned idle pods by `(pool, app, provider)` for honest listing beside the chart. */
export function groupIdlePods(pods: ReadonlyArray<GatewayAgentIdle>): IdlePodGroup[] {
  const map = new Map<string, IdlePodGroup>();
  for (const pod of pods) {
    const rawPool = (pod.pool ?? "").trim();
    const pool = rawPool !== "" ? rawPool : pod.route === "pin" ? DIRECT : POOL_NOT_REPORTED;
    const app = (pod.app ?? "").trim() || "-";
    const provider = providerOfTool(pod.provider);
    const key = `${pool}\u0000${app}\u0000${provider}`;
    const existing = map.get(key);
    if (existing) existing.count += 1;
    else map.set(key, { key, pool, app, provider, count: 1 });
  }
  return Array.from(map.values()).sort(
    (a, b) =>
      b.count - a.count ||
      a.pool.localeCompare(b.pool) ||
      a.app.localeCompare(b.app) ||
      a.provider.localeCompare(b.provider)
  );
}

/**
 * Resolve active hover/pick against the current arcs so a stale selection removed
 * by a live poll never dims the chart.
 */
export function resolveSunburstSelection(
  arcs: ReadonlyArray<NodeArcShape>,
  picked: string | null,
  hovered: string | null
): {
  activePicked: string | null;
  activeId: string | null;
  shownArc: NodeArcShape | undefined;
} {
  const resolveArc = (id: string | null): NodeArcShape | undefined =>
    id
      ? arcs.find((a) => arcId(a) === id) ?? arcs.find((a) => arcId(a) === categoryOf(id))
      : undefined;
  const activePicked = picked && resolveArc(picked) ? picked : null;
  const candidate = hovered ?? activePicked;
  const shownArc = resolveArc(candidate);
  return {
    activePicked,
    activeId: shownArc ? candidate : null,
    shownArc,
  };
}

/** Tooltip & aria-label text for an arc (`Pool > Identity > Provider: N agents (X%)`). */
export function arcText(
  a: NodeArcShape,
  share: number,
  separator = " > "
): { path: string; figure: string; note: string; text: string } {
  const unit = a.value === 1 ? "agent" : "agents";
  let path = a.label;
  if (a.kind === "category") path = [a.nodeLabel, a.label].join(separator);
  else if (a.kind === "child") path = [a.nodeLabel, a.categoryLabel, a.label].join(separator);
  const figure = `${Math.round(a.value)} ${unit} (${percent(share)})`;
  const note = a.kind === "category" || a.kind === "child" ? a.detail ?? "" : "";
  const text = `${path}: ${figure}${note ? `, ${note}` : ""}`;
  return { path, figure, note, text };
}
