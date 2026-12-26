import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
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
  groupIdlePods,
  IDENTITY_NOT_REPORTED,
  IDENTITY_NOT_REPORTED_KEY,
  identityShade,
  inkOn,
  mixColour,
  nodeArcId,
  placeGatewayAgent,
  POOL_NOT_REPORTED,
  POOL_NOT_REPORTED_KEY,
  POOL_SLOTS,
  PROVIDER_NOT_REPORTED,
  PROVIDER_ORDER,
  providerColour,
  providerIconKey,
  providerOfTool,
  resolveSunburstSelection,
} from "../../apps/web/src/components/agents-sunburst/rings.ts";
import {
  arcLabelLayout,
  arcPath,
  CATEGORY_RING_END,
  CENTRE,
  clampTooltipPosition,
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

  expect(displayName(DIRECT_KEY)).toBe(DIRECT);
  expect(displayName(POOL_NOT_REPORTED_KEY)).toBe(POOL_NOT_REPORTED);
  expect(displayName(IDENTITY_NOT_REPORTED_KEY)).toBe(IDENTITY_NOT_REPORTED);
  expect(displayName("real-pool")).toBe("real-pool");
});

test("prototype keys (constructor, __proto__, toString) are handled safely", () => {
  expect(displayName("constructor")).toBe("constructor");
  expect(displayName("__proto__")).toBe("__proto__");
  expect(providerOfTool("constructor")).toBe("constructor");
  expect(providerOfTool("toString")).toBe("toString");
  expect(providerIconKey("constructor")).toBe("constructor");
  expect(providerColour("constructor", ["constructor", "Anthropic"], "dark")).toMatch(/^(#|hsl\()/);

  const model = gatewayAgentsToSunburst(
    gateway({
      total: 2,
      sessions: [
        session({ sessionId: "s1", pool: "constructor", identity: "__proto__", provider: "toString" }),
        session({ sessionId: "s2", pool: "hasOwnProperty", identity: "constructor", provider: "claude" }),
      ],
    })
  );
  expect(model.drawn).toBe(2);
  const nodes = model.data.nodes!;
  expect(nodes.map((n) => n.label).sort()).toEqual(["constructor", "hasOwnProperty"]);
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
  expect(providerOfTool("opencodego")).toBe("OpenCode Go");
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

test("gatewayAgentsToSunburst draws pinned idle pods under Direct Identity and keeps unassigned idle separate (B1)", () => {
  // Error state: total === null never produces fake zeros or nodes.
  const errModel = gatewayAgentsToSunburst(gateway({ total: null, error: "ledger down" }));
  expect(errModel.running).toBeNull();
  expect(errModel.drawn).toBe(0);
  expect(errModel.data.nodes).toEqual([]);
  expect(agentCaption(errModel.running, errModel.drawn, errModel.notDrawn)).toBe("");

  const g = gateway({
    total: 6,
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
      // Pinned idle with known identity MUST be drawn under Direct Identity with "idle" note.
      { app: "agents-grok", provider: "grok", identity: "pinned-idle", route: "pin", pool: null, startedAt: "2026-12-26T09:00:00Z", state: "idle", inFlight: 0 },
      // Pool idle pods cannot be placed on a real account so stay unassigned.
      { app: "agents-claude", provider: "anthropic", identity: "main-pool", route: "pool", pool: "main-pool", startedAt: "2026-12-26T09:00:00Z" },
      { app: "agents-codex", provider: "openai", identity: "main-pool", route: "pool", pool: "main-pool", startedAt: "2026-12-26T09:05:00Z" },
    ],
  });

  const model = gatewayAgentsToSunburst(g);
  expect(model.running).toBe(6);
  expect(model.drawn).toBe(4);
  expect(model.pinnedIdleCount).toBe(1);
  expect(model.idleCount).toBe(2);
  expect(model.unassignedIdle).toHaveLength(2);
  expect(model.notDrawn).toBe(2);
  expect(agentCaption(model.running, model.drawn, model.notDrawn, { idleCount: model.idleCount, hasSessions: model.hasSessions })).toBe(
    "6 agents running, 4 drawn (2 idle)"
  );

  const nodes = model.data.nodes!;
  expect(nodes.map((n) => [n.label, n.used])).toEqual([
    [DIRECT, 2],
    ["main-pool", 2],
  ]);

  const directNode = nodes.find((n) => n.key === DIRECT_KEY)!;
  const pinnedIdleCat = directNode.categories.find((c) => c.key === "pinned-idle")!;
  expect(pinnedIdleCat.detail).toContain("1 idle");
  expect(pinnedIdleCat.children?.[0]?.label).toBe("xAI");
  expect(pinnedIdleCat.children?.[0]?.detail).toContain("1 idle");

  const mainNode = nodes.find((n) => n.key === "main-pool")!;
  const alphaCat = mainNode.categories[0]!;
  expect(alphaCat.label).toBe("alpha");
  expect(alphaCat.detail).toContain("1 working");
  expect(alphaCat.detail).toContain("2 accounts: alpha 1.2M, beta 300K");
  expect(alphaCat.children?.map((k) => [k.label, k.value])).toEqual([
    ["Anthropic", 1],
    ["OpenAI", 1],
  ]);

  const soloCat = directNode.categories.find((c) => c.key === "solo")!;
  expect(soloCat.detail).toContain("1 without session id");
  expect(compactTokens(1_200_000)).toBe("1.2M");
  expect(compactTokens(431)).toBe("431");
});

test("agentCaption distinguishes idle pods, truncated remainder, and missing sessions (B2)", () => {
  expect(agentCaption(3, 3, 0)).toBe("3 agents running");
  expect(agentCaption(1, 1, 0)).toBe("1 agent running");
  expect(agentCaption(10, 6, 4, { idleCount: 2, hasSessions: true })).toBe(
    "10 agents running, 6 drawn (2 idle, 2 not listed by the gateway)"
  );
  expect(agentCaption(5, 3, 2, { idleCount: 0, hasSessions: true })).toBe(
    "5 agents running, 3 drawn (2 not listed by the gateway)"
  );
  expect(agentCaption(4, 0, 4, { idleCount: 0, hasSessions: false })).toBe(
    "4 agents running (session detail not provided)"
  );
  expect(agentCaption(10, 6, 4, { idleCount: 2, hasSessions: true })).not.toContain("without a login");
});

/* --- Geometry & tooltip clamping --- */

test("nodeAngles enforces minimum-arc floor and sums to TAU", () => {
  expect(nodeAngles([])).toEqual([]);
  expect(nodeAngles([0, 0])).toEqual([0, 0]);

  const single = nodeAngles([10]);
  expect(single).toHaveLength(1);
  expect(single[0]!).toBeCloseTo(TAU, 9);

  const skewed = nodeAngles([100, 1]);
  expect(skewed[1]!).toBeCloseTo(MIN_NODE_ANGLE, 9);
  expect(skewed[0]! + skewed[1]!).toBeCloseTo(TAU, 9);

  const many = nodeAngles(Array.from({ length: 30 }, (_, i) => (i === 0 ? 100 : 1)));
  const sumMany = many.reduce((s, a) => s + a, 0);
  expect(sumMany).toBeCloseTo(TAU, 9);
  for (const a of many) expect(a).toBeGreaterThan(0);
});

test("layoutNodeArcs produces valid concentric rings, labels, and paths", () => {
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

  // Label fits on full-circle node arc and vanishes on tiny arcs.
  expect(arcLabelLayout(nodeArc, "pool-a", 6.8)?.text).toBe("pool-a");
  expect(arcLabelLayout({ inner: 48, outer: 62, start: 0, end: 0.05 }, "pool-a", 6.8)).toBeNull();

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

test("clampTooltipPosition keeps tooltips inside right/left/bottom edges and narrow mobile widths (B4)", () => {
  // Desktop pointer near the right edge flips left and never overflows containerWidth.
  const rightEdge = clampTooltipPosition({
    pointer: { x: 620, y: 80 },
    containerWidth: 640,
    containerHeight: 320,
    tooltipWidth: 240,
    tooltipHeight: 52,
  });
  expect(rightEdge.left).toBeGreaterThanOrEqual(8);
  expect(rightEdge.left + 240).toBeLessThanOrEqual(632);

  // Pointer near bottom flips up.
  const bottomEdge = clampTooltipPosition({
    pointer: { x: 100, y: 310 },
    containerWidth: 640,
    containerHeight: 320,
    tooltipWidth: 200,
    tooltipHeight: 60,
  });
  expect(bottomEdge.top).toBeGreaterThanOrEqual(8);
  expect(bottomEdge.top + 60).toBeLessThanOrEqual(312);

  // Narrow mobile viewport (320px) clamps cleanly inside [8, 312].
  const mobile = clampTooltipPosition({
    pointer: { x: 300, y: 20 },
    containerWidth: 320,
    containerHeight: 400,
    tooltipWidth: 260,
    tooltipHeight: 56,
  });
  expect(mobile.left).toBeGreaterThanOrEqual(8);
  expect(mobile.left + 260).toBeLessThanOrEqual(312);

  // Keyboard focus (null pointer) centres horizontally.
  const centred = clampTooltipPosition({
    pointer: null,
    containerWidth: 390,
    containerHeight: 400,
    tooltipWidth: 200,
    tooltipHeight: 48,
  });
  expect(centred).toEqual({ left: 95, top: 8 });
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

test("pool palette slots do not collide with provider slots, and opencodego is distinct from opencode", () => {
  const providerSlots = new Set(PROVIDER_ORDER.map((_, i) => i));
  for (const slot of POOL_SLOTS) {
    expect(providerSlots.has(slot)).toBe(false);
  }

  for (const mode of ["dark", "light"] as const) {
    const opencode = providerColour("OpenCode", ["OpenCode", "OpenCode Go"], mode);
    const opencodeGo = providerColour("OpenCode Go", ["OpenCode", "OpenCode Go"], mode);
    expect(opencodeGo).not.toBe(opencode);

    const poolNodes = [
      { key: "pool-1", label: "pool-1", capacity: 1, used: 1, categories: [] },
      { key: "pool-2", label: "pool-2", capacity: 1, used: 1, categories: [] },
    ];
    const paint = agentPaint(poolNodes, mode);
    const poolColours = new Set(
      poolNodes.map((n) => paint({ kind: "node", nodeKey: n.key, categoryKey: "", key: n.key })?.fill)
    );
    for (const prov of ["Anthropic", "OpenAI", "xAI", "Z.ai", "OpenCode", "Alibaba", "Google", "Kimi", "OpenCode Go"]) {
      expect(poolColours.has(providerColour(prov, [prov], mode))).toBe(false);
    }
  }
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

/* --- Selection stability & idle grouping --- */

test("resolveSunburstSelection clears stale picked/hovered state when a poll removes an arc (B3)", () => {
  const arcs = layoutNodeArcs(
    [
      {
        key: "main-pool",
        label: "main-pool",
        capacity: 1,
        used: 1,
        categories: [{ key: "alpha", label: "alpha", value: 1 }],
      },
    ],
    RADIUS
  );
  const liveId = nodeArcId("main-pool");
  const goneId = nodeArcId("removed-pool");

  const active = resolveSunburstSelection(arcs, liveId, null);
  expect(active.activePicked).toBe(liveId);
  expect(active.activeId).toBe(liveId);
  expect(active.shownArc?.nodeKey).toBe("main-pool");

  // When the selected pool disappears, activeId and shownArc become null/undefined so nothing dims.
  const stale = resolveSunburstSelection(arcs, goneId, goneId);
  expect(stale.activePicked).toBeNull();
  expect(stale.activeId).toBeNull();
  expect(stale.shownArc).toBeUndefined();
});

test("groupIdlePods groups unassigned idle pods by pool, app, and provider (B1)", () => {
  const groups = groupIdlePods([
    { app: "agents-claude", provider: "claude", identity: "main-pool", route: "pool", pool: "main-pool", startedAt: "2026-12-26T09:00:00Z" },
    { app: "agents-claude", provider: "anthropic", identity: "main-pool", route: "pool", pool: "main-pool", startedAt: "2026-12-26T09:01:00Z" },
    { app: "agents-codex", provider: "codex", identity: "", route: "unknown", pool: null, startedAt: "2026-12-26T09:02:00Z" },
  ]);
  expect(groups).toEqual([
    { key: "main-pool\u0000agents-claude\u0000Anthropic", pool: "main-pool", app: "agents-claude", provider: "Anthropic", count: 2 },
    { key: `${POOL_NOT_REPORTED}\u0000agents-codex\u0000OpenAI`, pool: POOL_NOT_REPORTED, app: "agents-codex", provider: "OpenAI", count: 1 },
  ]);
});

test("arcLabelLayout keeps straight tangent text inside the ring outer edge on wide arcs", () => {
  // Real Ring 1 and Ring 2 radii from layoutNodeArcs(nodes, RADIUS=96)
  const rings = [
    { name: "ring1", inner: 46.8, outer: 62.4, fontSize: 6.8 },
    { name: "ring2", inner: 63.1, outer: 78.7, fontSize: 6.2 },
  ];
  const longLabels = [
    "Direct Identity",
    "Pool not reported",
    "Identity not reported",
    "engineering-team-one",
    "claude-account-long-name-01",
  ];
  const spans = [Math.PI, Math.PI * 2]; // half-circle and full-circle

  for (const ring of rings) {
    const midR = (ring.inner + ring.outer) / 2;
    const topR = midR + ring.fontSize / 2;
    for (const span of spans) {
      for (const label of longLabels) {
        const layout = arcLabelLayout({ inner: ring.inner, outer: ring.outer, start: 0, end: span }, label, ring.fontSize);
        expect(layout).not.toBeNull();
        // Even with conservative bold glyph width (0.70 * fontSize), all 4 corners must stay inside ring.outer.
        const halfW = (layout!.text.length * ring.fontSize * 0.7) / 2;
        const cornerR = Math.hypot(topR, halfW);
        expect(cornerR).toBeLessThan(ring.outer);
      }
    }
  }
});

/* --- Component markup contract checks --- */

test("AgentsSunburst keeps accessible group role, aria-pressed, ring labels, and no double tooltips", () => {
  const src = readFileSync(
    new URL("../../apps/web/src/components/agents-sunburst/AgentsSunburst.tsx", import.meta.url),
    "utf8"
  );
  expect(src).toContain('role="group"');
  expect(src).not.toContain('role="img"');
  expect(src).not.toContain("<title>");
  expect(src).toContain("aria-pressed={activePicked === id}");
  expect(src).toContain("aria-pressed={activePicked === nodeId}");
  expect(src).toContain("bare decorative");
  expect(src).toContain("data-slot={`agents-sunburst-label-");
  expect(src).toContain('data-slot="agents-sunburst-idle-list"');
  expect(src).toContain('data-slot="agents-sunburst-unlisted"');
  expect(src).toContain("focus-visible:stroke-ring");
  expect(src).not.toContain("without a login");
  expect(src).toContain("const totalRunning = model.running ?? model.drawn;");
  expect(src).toContain('width: "max-content"');
  expect(src).toContain("min(260px, calc(100% - 16px))");
});
