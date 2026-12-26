import { expect, test } from "bun:test";
import {
  agentCaption,
  agentPaint,
  arcText,
  brightness,
  compactTokens,
  contrastRatio,
  DIRECT,
  DIRECT_KEY,
  displayName,
  gatewayAgentsToSunburst,
  IDENTITY_NOT_REPORTED,
  IDENTITY_NOT_REPORTED_KEY,
  identityShade,
  inkOn,
  mixColour,
  placeGatewayAgent,
  POOL_NOT_REPORTED,
  POOL_NOT_REPORTED_KEY,
  PROVIDER_NOT_REPORTED,
  providerColour,
  providerIconKey,
  providerOfTool,
} from "../../apps/web/src/components/agents-sunburst/rings.ts";
import {
  arcPath,
  CATEGORY_RING_END,
  CENTRE,
  fitCentreText,
  iconFitsArc,
  layoutNodeArcs,
  MIN_NODE_ANGLE,
  NODE_RING_END,
  nodeAngles,
  percent,
  RADIUS,
  TAU,
} from "../../apps/web/src/components/agents-sunburst/geometry.ts";
import { DARK_PALETTE, LIGHT_PALETTE } from "../../apps/web/src/components/agents-sunburst/palette.ts";
import type { GatewayAgents, GatewayAgentSession } from "../../apps/web/src/types/api.ts";

function session(overrides: Partial<GatewayAgentSession> = {}): GatewayAgentSession {
  return {
    sessionId: "sess-1",
    app: "agents-claude",
    provider: "claude",
    identity: "alpha",
    startedAt: "2026-12-26T10:00:00Z",
    lastRequestAt: "2026-12-26T10:05:00Z",
    requests: 4,
    state: "waiting",
    inFlight: 0,
    route: "pool",
    pool: "main-pool",
    accounts: [],
    ...overrides,
  };
}

function gateway(overrides: Partial<GatewayAgents> = {}): GatewayAgents {
  return {
    source: "gateway-sessions",
    rule: "gateway sessions active in the last 10 min",
    windowMinutes: 10,
    total: 0,
    noSessionId: 0,
    groups: [],
    sessions: [],
    unlisted: [],
    truncated: false,
    idle: [],
    notes: [],
    error: null,
    asOf: "2026-12-26T10:06:00Z",
    ...overrides,
  };
}

/* --- Placement & ring building --- */

test("placeGatewayAgent maps pool, pin, unknown, and missing fields honestly", () => {
  expect(placeGatewayAgent(session({ route: "pool", pool: "main-pool", identity: "alpha", provider: "claude" }))).toEqual({
    poolKey: "main-pool",
    identityKey: "alpha",
    provider: "Anthropic",
  });

  expect(placeGatewayAgent(session({ route: "pin", pool: null, identity: "solo", provider: "codex" }))).toEqual({
    poolKey: DIRECT_KEY,
    identityKey: "solo",
    provider: "OpenAI",
  });

  // Unknown route with no pool must never be shown as Direct Identity.
  expect(placeGatewayAgent(session({ route: "unknown", pool: null, identity: "solo", provider: "gemini" }))).toEqual({
    poolKey: POOL_NOT_REPORTED_KEY,
    identityKey: "solo",
    provider: "Google",
  });

  // Missing pool on a pool route gives "Pool not reported".
  expect(placeGatewayAgent(session({ route: "pool", pool: null, identity: "beta", provider: "grok" }))).toEqual({
    poolKey: POOL_NOT_REPORTED_KEY,
    identityKey: "beta",
    provider: "xAI",
  });

  // Missing/blank/placeholder identity and provider give honest "not reported" labels.
  expect(placeGatewayAgent(session({ route: "pin", pool: null, identity: "-", provider: "" }))).toEqual({
    poolKey: DIRECT_KEY,
    identityKey: IDENTITY_NOT_REPORTED_KEY,
    provider: PROVIDER_NOT_REPORTED,
  });

  // activeIdentity overrides identity when present.
  expect(placeGatewayAgent(session({ identity: "old", activeIdentity: "new-active", provider: "kimi" }))).toEqual({
    poolKey: "main-pool",
    identityKey: "new-active",
    provider: "Kimi",
  });

  expect(displayName(DIRECT_KEY)).toBe(DIRECT);
  expect(displayName(POOL_NOT_REPORTED_KEY)).toBe(POOL_NOT_REPORTED);
  expect(displayName(IDENTITY_NOT_REPORTED_KEY)).toBe(IDENTITY_NOT_REPORTED);
  expect(displayName("real-pool")).toBe("real-pool");
});

test("providerOfTool and providerIconKey cover all providers and blank values", () => {
  expect(providerOfTool("claude")).toBe("Anthropic");
  expect(providerOfTool("claude-code")).toBe("Anthropic");
  expect(providerOfTool("codex")).toBe("OpenAI");
  expect(providerOfTool("gemini")).toBe("Google");
  expect(providerOfTool("grok")).toBe("xAI");
  expect(providerOfTool("zai")).toBe("Z.ai");
  expect(providerOfTool("zcode")).toBe("Z.ai");
  expect(providerOfTool("kimi")).toBe("Kimi");
  expect(providerOfTool("opencode")).toBe("OpenCode");
  expect(providerOfTool("pi")).toBe("Pi");
  expect(providerOfTool("bedrock")).toBe("Bedrock");
  expect(providerOfTool("subq")).toBe("SubQ");
  expect(providerOfTool("")).toBe(PROVIDER_NOT_REPORTED);
  expect(providerOfTool("unknown")).toBe(PROVIDER_NOT_REPORTED);
  expect(providerOfTool("agent")).toBe(PROVIDER_NOT_REPORTED);
  expect(providerOfTool("custom-tool")).toBe("custom-tool");

  expect(providerIconKey("Anthropic")).toBe("anthropic");
  expect(providerIconKey("Google")).toBe("google");
  expect(providerIconKey(PROVIDER_NOT_REPORTED)).toBeNull();
});

test("gatewayAgentsToSunburst handles error, empty, idle pods, and multi-account notes", () => {
  // Error state: total === null never produces fake zeros or nodes.
  const errModel = gatewayAgentsToSunburst(gateway({ total: null, error: "ledger down" }));
  expect(errModel.running).toBeNull();
  expect(errModel.drawn).toBe(0);
  expect(errModel.data.nodes).toEqual([]);
  expect(agentCaption(errModel.running, errModel.drawn, errModel.notDrawn)).toBe("");

  // Populated with idle pods excluded from rings and honestly counted in caption.
  const g = gateway({
    total: 5,
    sessions: [
      session({
        sessionId: "s1",
        route: "pool",
        pool: "main-pool",
        identity: "alpha",
        provider: "claude",
        state: "working",
        inFlight: 1,
        accounts: [
          { identity: "alpha", turns: 3, inputTokens: 1_000_000, outputTokens: 200_000, cacheReadTokens: 0, cacheWriteTokens: 0, firstSeen: "2026-12-26T10:00:00Z", lastSeen: "2026-12-26T10:05:00Z" },
          { identity: "beta", turns: 1, inputTokens: 300_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, firstSeen: "2026-12-26T09:58:00Z", lastSeen: "2026-12-26T09:59:00Z" },
        ],
      }),
      session({ sessionId: "s2", route: "pool", pool: "main-pool", identity: "alpha", provider: "codex" }),
      session({ sessionId: null, noSessionId: true, route: "pin", pool: null, identity: "solo", provider: "gemini" }),
    ],
    idle: [
      { app: "agents-claude", provider: "anthropic", identity: "idle-pod-1", route: "pool", pool: "main-pool", startedAt: "2026-12-26T09:00:00Z" },
      { app: "agents-codex", provider: "openai", identity: "idle-pod-2", route: "pool", pool: "main-pool", startedAt: "2026-12-26T09:05:00Z" },
    ],
  });

  const model = gatewayAgentsToSunburst(g);
  expect(model.running).toBe(5);
  expect(model.drawn).toBe(3);
  expect(model.idleCount).toBe(2);
  expect(model.notDrawn).toBe(2);
  expect(agentCaption(model.running, model.drawn, model.notDrawn)).toBe(
    "5 agents running, 3 drawn (2 idle or without a login)"
  );
  expect(agentCaption(3, 3, 0)).toBe("3 agents running");
  expect(agentCaption(1, 1, 0)).toBe("1 agent running");

  const nodes = model.data.nodes!;
  expect(nodes.map((n) => [n.label, n.used])).toEqual([
    ["main-pool", 2],
    [DIRECT, 1],
  ]);

  const alphaCat = nodes[0]!.categories[0]!;
  expect(alphaCat.label).toBe("alpha");
  expect(alphaCat.detail).toContain("1 working");
  expect(alphaCat.detail).toContain("2 accounts: alpha 1.2M, beta 300K");
  expect(alphaCat.children?.map((k) => [k.label, k.value])).toEqual([
    ["Anthropic", 1],
    ["OpenAI", 1],
  ]);

  const directCat = nodes[1]!.categories[0]!;
  expect(directCat.detail).toContain("1 without session id");
  expect(compactTokens(1_200_000)).toBe("1.2M");
  expect(compactTokens(431)).toBe("431");
});

/* --- Geometry --- */

test("nodeAngles enforces minimum-arc floor and sums to TAU", () => {
  expect(nodeAngles([])).toEqual([]);
  expect(nodeAngles([0, 0])).toEqual([0, 0]);

  const single = nodeAngles([10]);
  expect(single).toHaveLength(1);
  expect(single[0]!).toBeCloseTo(TAU, 9);

  // Small node gets bumped up to MIN_NODE_ANGLE while sum remains TAU.
  const skewed = nodeAngles([100, 1]);
  expect(skewed[1]!).toBeCloseTo(MIN_NODE_ANGLE, 9);
  expect(skewed[0]! + skewed[1]!).toBeCloseTo(TAU, 9);

  // Many nodes shrink the floor proportionally so they still sum to TAU.
  const many = nodeAngles(Array.from({ length: 30 }, (_, i) => (i === 0 ? 100 : 1)));
  const sumMany = many.reduce((s, a) => s + a, 0);
  expect(sumMany).toBeCloseTo(TAU, 9);
  for (const a of many) expect(a).toBeGreaterThan(0);
});

test("layoutNodeArcs produces valid concentric rings and paths", () => {
  expect(layoutNodeArcs([], RADIUS)).toEqual([]);

  const arcs = layoutNodeArcs(
    [
      {
        key: "pool-a",
        label: "pool-a",
        capacity: 3,
        used: 3,
        categories: [
          {
            key: "id-1",
            label: "id-1",
            value: 2,
            children: [
              { key: "id-1/Anthropic", label: "Anthropic", value: 1 },
              { key: "id-1/OpenAI", label: "OpenAI", value: 1 },
            ],
          },
          {
            key: "id-2",
            label: "id-2",
            value: 1,
            children: [{ key: "id-2/Google", label: "Google", value: 1 }],
          },
        ],
      },
    ],
    RADIUS
  );

  const nodeArc = arcs.find((a) => a.kind === "node")!;
  const catArcs = arcs.filter((a) => a.kind === "category");
  const childArcs = arcs.filter((a) => a.kind === "child");

  expect(nodeArc.inner).toBeCloseTo(RADIUS * CENTRE, 6);
  expect(nodeArc.outer).toBeCloseTo(RADIUS * NODE_RING_END - 1, 6);
  expect(catArcs).toHaveLength(2);
  expect(childArcs).toHaveLength(3);
  expect(childArcs[0]!.inner).toBeCloseTo(RADIUS * CATEGORY_RING_END + 1, 6);
  expect(childArcs[0]!.outer).toBeCloseTo(RADIUS, 6);

  // Full-circle path emits two arcs; degenerate paths return empty string.
  const full = arcPath(nodeArc.inner, nodeArc.outer, 0, TAU);
  expect(full).toContain("A ");
  expect(arcPath(10, 10, 0, 1)).toBe("");
  expect(arcPath(10, 20, 1, 1)).toBe("");

  expect(fitCentreText("42", 22, 2, RADIUS, true)).toBeGreaterThanOrEqual(3);
  expect(iconFitsArc(childArcs[0]!, 11)).toBe(true);
  expect(iconFitsArc({ inner: 80, outer: 96, start: 0, end: 0.01 }, 11)).toBe(false);
  expect(percent(0.0005)).toBe("<0.1%");
  expect(percent(0.25)).toBe("25%");
  expect(percent(0.042)).toBe("4.2%");
});

/* --- Colours & contrast --- */

test("inkOn maintains readable contrast on all palette colours and identity shades", () => {
  for (const mode of ["dark", "light"] as const) {
    const palette = mode === "dark" ? DARK_PALETTE : LIGHT_PALETTE;
    for (const c of palette) {
      const ink = inkOn(c);
      expect(contrastRatio(c, ink)).toBeGreaterThanOrEqual(4.5);
      for (let i = 0; i < 6; i++) {
        const shade = identityShade(c, i, mode);
        expect(contrastRatio(shade, inkOn(shade))).toBeGreaterThanOrEqual(4.5);
      }
    }
  }
  expect(brightness("#000000")).toBe(0);
  expect(brightness("#ffffff")).toBeCloseTo(1, 6);
  expect(mixColour("#000000", "#ffffff", 50)).toBe("#808080");
});

test("agentPaint assigns stable colours independent of pool ordering", () => {
  const nodesA = [
    { key: "pool-z", label: "pool-z", capacity: 1, used: 1, categories: [{ key: "a", label: "a", value: 1, children: [{ key: "a/Anthropic", label: "Anthropic", value: 1 }] }] },
    { key: "pool-a", label: "pool-a", capacity: 5, used: 5, categories: [{ key: "b", label: "b", value: 5, children: [{ key: "b/OpenAI", label: "OpenAI", value: 5 }] }] },
    { key: DIRECT_KEY, label: DIRECT, capacity: 1, used: 1, categories: [] },
    { key: POOL_NOT_REPORTED_KEY, label: POOL_NOT_REPORTED, capacity: 1, used: 1, categories: [] },
  ];
  const nodesB = [...nodesA].reverse();

  const paintA = agentPaint(nodesA, "dark");
  const paintB = agentPaint(nodesB, "dark");

  expect(paintA({ kind: "node", nodeKey: "pool-a", categoryKey: "", key: "pool-a" })?.fill).toBe(
    paintB({ kind: "node", nodeKey: "pool-a", categoryKey: "", key: "pool-a" })?.fill
  );
  expect(paintA({ kind: "node", nodeKey: "pool-z", categoryKey: "", key: "pool-z" })?.fill).toBe(
    paintB({ kind: "node", nodeKey: "pool-z", categoryKey: "", key: "pool-z" })?.fill
  );
  expect(paintA({ kind: "node", nodeKey: DIRECT_KEY, categoryKey: "", key: DIRECT_KEY })?.fill).toBe("#A7ADB5");
  expect(paintA({ kind: "node", nodeKey: POOL_NOT_REPORTED_KEY, categoryKey: "", key: POOL_NOT_REPORTED_KEY })?.fill).toBe("#6E747D");
  expect(paintA({ kind: "free", nodeKey: "pool-a", categoryKey: "", key: "pool-a/~free" })).toBeUndefined();

  expect(providerColour(PROVIDER_NOT_REPORTED, ["Anthropic"], "light")).toBe("#A3A9B2");
  expect(providerColour("Anthropic", ["Anthropic", "OpenAI"], "dark")).toBe(
    providerColour("Anthropic", ["OpenAI", "Anthropic"], "dark")
  );

  const info = arcText(
    {
      kind: "child",
      key: "alpha/Anthropic",
      label: "Anthropic",
      value: 2,
      nodeKey: "main-pool",
      nodeLabel: "main-pool",
      categoryKey: "alpha",
      categoryLabel: "alpha",
      detail: "1 working",
      start: 0,
      end: 1,
      inner: 80,
      outer: 96,
    },
    0.5
  );
  expect(info.path).toBe("main-pool > alpha > Anthropic");
  expect(info.figure).toBe("2 agents (50%)");
  expect(info.text).toBe("main-pool > alpha > Anthropic: 2 agents (50%), 1 working");
});
