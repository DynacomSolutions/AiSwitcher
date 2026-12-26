import * as React from "react";
import { ErrorBanner } from "@/components/page-header";
import { ProviderIcon } from "@/components/provider-icon";
import type { GatewayAgents } from "@/types/api";
import {
  arcLabelLayout,
  arcPath,
  CENTRE,
  clampTooltipPosition,
  clip,
  fitCentreText,
  iconFitsArc,
  layoutNodeArcs,
  percent,
  RADIUS,
  VIEW,
  type NodeArcShape,
} from "./geometry";
import type { SunburstMode } from "./palette";
import {
  agentCaption,
  agentPaint,
  arcId,
  arcText,
  categoryArcId,
  categoryOf,
  gatewayAgentsToSunburst,
  groupIdlePods,
  nodeArcId,
  providerIconKey,
  providerOfTool,
  resolveSunburstSelection,
} from "./rings";

function useSunburstMode(): SunburstMode {
  const read = (): SunburstMode =>
    typeof document !== "undefined" && !document.documentElement.classList.contains("dark")
      ? "light"
      : "dark";
  const [mode, setMode] = React.useState<SunburstMode>(read);
  React.useEffect(() => {
    if (typeof document === "undefined" || typeof MutationObserver === "undefined") return;
    const sync = () => setMode(read());
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
    return () => observer.disconnect();
  }, []);
  return mode;
}

export interface AgentsSunburstProps {
  gateway: GatewayAgents | undefined;
  isLoading?: boolean;
  /** Compact mode slightly shrinks the ring diameter (useful on Overview cards). */
  compact?: boolean;
}

/**
 * 3-ring live agent sunburst (`Pool -> Identity -> Provider`), mirroring Headlamp's `AgentsSunburst`.
 * Renders honest loading, error (`!gateway || total === null`), empty, idle-pod, truncation, and notes states.
 */
export function AgentsSunburst({ gateway, isLoading = false, compact = false }: AgentsSunburstProps) {
  const mode = useSunburstMode();
  const clipId = `sb-centre-${React.useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const containerRef = React.useRef<HTMLDivElement | null>(null);
  const pointerRef = React.useRef<{ x: number; y: number } | null>(null);
  const tipRef = React.useRef<HTMLDivElement | null>(null);

  const [hovered, setHovered] = React.useState<string | null>(null);
  const [picked, setPicked] = React.useState<string | null>(null);

  const model = React.useMemo(() => gatewayAgentsToSunburst(gateway), [gateway]);
  const nodes = model.data.nodes ?? [];
  const arcs = React.useMemo(() => layoutNodeArcs(nodes, RADIUS), [nodes]);
  const paint = React.useMemo(() => agentPaint(nodes, mode), [nodes, mode]);
  const arcIds = React.useMemo(() => new Set(arcs.map((a) => arcId(a))), [arcs]);
  const idleGroups = React.useMemo(() => groupIdlePods(model.unassignedIdle), [model.unassignedIdle]);

  const scale = model.drawn;
  const share = (v: number): number => (scale > 0 ? v / scale : 0);

  const { activePicked, activeId, shownArc } = resolveSunburstSelection(arcs, picked, hovered);
  const shownInfo = shownArc ? arcText(shownArc, share(shownArc.value)) : undefined;

  // Clear stale selection/hover when a live poll removes the arc.
  React.useEffect(() => {
    if (picked !== null && !arcIds.has(picked) && !arcIds.has(categoryOf(picked))) {
      setPicked(null);
    }
    if (hovered !== null && !arcIds.has(hovered) && !arcIds.has(categoryOf(hovered))) {
      setHovered(null);
    }
  }, [arcIds, picked, hovered]);

  const togglePick = (id: string) => {
    setPicked((prev) => {
      if (prev === id) {
        setHovered((cur) => (cur === id ? null : cur));
        return null;
      }
      return id;
    });
  };

  const clearSelection = () => {
    setPicked(null);
    setHovered(null);
  };

  const placeTip = React.useCallback((el: HTMLDivElement | null = tipRef.current) => {
    if (!el) return;
    const container = containerRef.current;
    if (!container) return;
    const pos = clampTooltipPosition({
      pointer: pointerRef.current,
      containerWidth: container.clientWidth,
      containerHeight: container.clientHeight,
      tooltipWidth: el.offsetWidth,
      tooltipHeight: el.offsetHeight,
    });
    el.style.left = `${pos.left}px`;
    el.style.top = `${pos.top}px`;
    el.style.transform = "none";
  }, []);

  React.useLayoutEffect(() => {
    if (!shownArc || !shownInfo) return;
    placeTip(tipRef.current);
  }, [shownArc, shownInfo, placeTip]);

  React.useEffect(() => {
    if (!shownArc || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => placeTip(tipRef.current));
    if (containerRef.current) observer.observe(containerRef.current);
    if (tipRef.current) observer.observe(tipRef.current);
    return () => observer.disconnect();
  }, [shownArc, placeTip]);

  if (isLoading) {
    return (
      <div className="flex flex-col items-center gap-4 md:flex-row" data-slot="agents-sunburst-loading">
        <div className="size-56 shrink-0 animate-pulse rounded-full bg-muted" />
        <div className="w-full min-w-0 flex-1 space-y-2">
          <div className="h-4 w-2/3 animate-pulse rounded bg-muted" />
          <div className="h-4 w-1/2 animate-pulse rounded bg-muted" />
          <div className="h-4 w-3/4 animate-pulse rounded bg-muted" />
        </div>
      </div>
    );
  }

  if (!gateway) {
    return <ErrorBanner message="The agent count is unavailable: the console API did not answer." />;
  }

  if (gateway.total === null) {
    return (
      <ErrorBanner
        message={`The agent count is unavailable: ${gateway.error ?? "the gateway sessions cannot be read"}.`}
      />
    );
  }

  const caption = agentCaption(model.running, model.drawn, model.notDrawn, {
    idleCount: model.idleCount,
    hasSessions: model.hasSessions,
  });
  const notes = gateway.notes ?? [];
  const unlisted = gateway.unlisted ?? [];

  const idleSection =
    idleGroups.length > 0 ? (
      <div className="space-y-1 text-xs" data-slot="agents-sunburst-idle-list">
        <p className="font-medium text-muted-foreground">
          Unassigned idle {model.idleCount === 1 ? "pod" : "pods"} ({model.idleCount})
        </p>
        <ul className="space-y-0.5 text-muted-foreground">
          {idleGroups.map((g) => (
            <li key={g.key} className="min-w-0 break-words">
              <span className="font-medium text-foreground">{g.pool}</span>
              {" · "}
              <span className="font-mono">{g.app}</span>
              {" · "}
              <span>{g.provider}</span>
              {g.count > 1 ? <span className="tabular-nums"> ×{g.count}</span> : null}
            </li>
          ))}
        </ul>
      </div>
    ) : null;

  const renderDetails = (showCaption: boolean) => (
    <div className="min-w-0 space-y-1.5">
      {showCaption && caption ? (
        <p className="text-xs text-muted-foreground" data-slot="agents-sunburst-caption">
          {caption}
        </p>
      ) : null}
      {idleSection}
      {gateway.truncated ? (
        <div className="space-y-1 text-xs text-amber-600 dark:text-amber-400" data-slot="agents-sunburst-truncated">
          <p>
            The gateway cut its session list. The total is complete; the rings show the newest sessions
            {unlisted.length > 0
              ? ` (${unlisted.length} unlisted request ${unlisted.length === 1 ? "group" : "groups"} excluded)`
              : ""}
            .
          </p>
          {unlisted.length > 0 ? (
            <ul className="space-y-0.5 pl-4 list-disc" data-slot="agents-sunburst-unlisted">
              {unlisted.map((u, idx) => (
                <li key={`${u.app}\u0000${u.provider}\u0000${u.identity}\u0000${idx}`} className="min-w-0 break-words">
                  <span className="font-mono">{u.app || "-"}</span>
                  {" · "}
                  <span>{providerOfTool(u.provider)}</span>
                  {u.identity ? ` · ${u.identity}` : ""}
                  {" "}
                  <span className="tabular-nums">
                    ({u.requests} {u.requests === 1 ? "request" : "requests"})
                  </span>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
      {notes.length > 0 ? (
        <p className="break-words text-xs text-muted-foreground" data-slot="agents-sunburst-notes">
          {notes.join("; ")}
        </p>
      ) : null}
    </div>
  );

  if (model.drawn === 0) {
    const emptyText = !model.hasSessions && model.running && model.running > 0
      ? `${model.running} ${model.running === 1 ? "agent" : "agents"} running (session detail not provided).`
      : model.idleCount > 0 && model.notDrawn === model.idleCount
        ? `No active agents (${model.idleCount} idle).`
        : model.running && model.running > 0
          ? agentCaption(model.running, 0, model.notDrawn, {
              idleCount: model.idleCount,
              hasSessions: model.hasSessions,
            })
          : "No agents are running.";
    return (
      <div className="min-w-0 space-y-2 overflow-x-clip" data-slot="agents-sunburst-empty">
        <p className="text-sm text-muted-foreground">{emptyText}</p>
        {idleGroups.length > 0 || notes.length > 0 || gateway.truncated ? renderDetails(false) : null}
      </div>
    );
  }

  const related = (a: NodeArcShape): boolean => {
    if (!activeId || !shownArc) return true;
    if (a.nodeKey !== shownArc.nodeKey) return false;
    if (a.kind === "node" || shownArc.kind === "node") return true;
    if (a.kind === "free" || shownArc.kind === "free") return a.kind === shownArc.kind;
    return a.categoryKey === shownArc.categoryKey;
  };

  const totalRunning = model.running ?? model.drawn;
  const centreLabel = clip(shownArc ? shownArc.label : "Agents", 14);
  const centreValue = String(Math.round(shownArc ? shownArc.value : totalRunning));
  const centreSub = shownArc
    ? shownArc.kind === "node"
      ? `${percent(share(shownArc.value))} of drawn`
      : `${clip(shownArc.nodeLabel, 11)} · ${percent(share(shownArc.value))}`
    : "running";

  const ariaSummary = `Agents: ${totalRunning} running, ${model.drawn} drawn across ${nodes.length} ${
    nodes.length === 1 ? "pool" : "pools"
  }. ${nodes.map((n) => `${n.label} ${n.used} (${percent(share(n.used))})`).join(", ")}`;

  const stroke = mode === "dark" ? "#1e1b29" : "#ffffff";
  const ringClass = compact ? "size-52 sm:size-56" : "size-60 sm:size-64";

  return (
    <div className="min-w-0 space-y-3 overflow-x-clip" data-slot="agents-sunburst">
      <div
        ref={containerRef}
        className="relative flex min-w-0 flex-col items-center gap-5 md:flex-row md:items-start"
        onMouseMove={(e) => {
          const rect = e.currentTarget.getBoundingClientRect();
          pointerRef.current = { x: e.clientX - rect.left, y: e.clientY - rect.top };
          placeTip(tipRef.current);
        }}
        onMouseLeave={() => {
          pointerRef.current = null;
          setHovered(null);
        }}
      >
        {shownArc && shownInfo ? (
          <div
            ref={(el) => {
              tipRef.current = el;
              placeTip(el);
            }}
            role="tooltip"
            data-slot="agents-sunburst-tooltip"
            style={{ width: "max-content", maxWidth: "min(260px, calc(100% - 16px))" }}
            className="pointer-events-none absolute z-20 rounded-md border bg-popover px-2.5 py-1.5 text-xs text-popover-foreground shadow-md"
          >
            <div className="break-words font-semibold">{shownInfo.path}</div>
            <div className="break-words tabular-nums text-muted-foreground">
              {shownInfo.figure}
              {shownInfo.note ? `, ${shownInfo.note}` : ""}
            </div>
          </div>
        ) : null}

        <svg
          role="group"
          aria-label={ariaSummary}
          viewBox={`${-VIEW / 2} ${-VIEW / 2} ${VIEW} ${VIEW}`}
          className={`${ringClass} shrink-0 select-none touch-manipulation`}
          data-slot="agents-sunburst-svg"
        >
          <defs>
            <clipPath id={clipId}>
              <circle r={RADIUS * CENTRE - 1.5} />
            </clipPath>
          </defs>

          {arcs.map((a) => {
            const d = arcPath(a.inner, a.outer, a.start, a.end);
            if (!d) return null;
            const id = arcId(a);
            const dim = activeId !== null && !related(a);
            const painted = paint(a);
            const label = arcText(a, share(a.value)).text;
            const fill = painted?.fill ?? (mode === "dark" ? "#3f3f46" : "#d4d4d8");
            return (
              <path
                key={id}
                d={d}
                fill={fill}
                fillRule="evenodd"
                stroke={stroke}
                strokeWidth={0.9}
                opacity={dim ? 0.35 : 1}
                data-arc={a.kind}
                data-key={a.key}
                data-node={a.nodeKey}
                data-dim={dim ? "true" : undefined}
                role="button"
                tabIndex={0}
                aria-pressed={activePicked === id}
                aria-label={label}
                style={{ cursor: "pointer", outline: "none", transition: "opacity 120ms ease" }}
                onClick={() => togglePick(id)}
                onMouseEnter={() => setHovered(id)}
                onMouseLeave={() => setHovered((cur) => (cur === id ? null : cur))}
                onFocus={() => setHovered(id)}
                onBlur={() => setHovered((cur) => (cur === id ? null : cur))}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    togglePick(id);
                  }
                }}
              />
            );
          })}

          {/* Ring 1 (pool) and Ring 2 (identity) labels where the wedge fits them cleanly. */}
          {arcs.map((a) => {
            if (a.kind !== "node" && a.kind !== "category") return null;
            const fontSize = a.kind === "node" ? 6.8 : 6.2;
            const layout = arcLabelLayout(a, a.label, fontSize);
            if (!layout) return null;
            const painted = paint(a);
            const ink = painted?.ink ?? (mode === "dark" ? "#f4f4f5" : "#18181b");
            const id = arcId(a);
            const dim = activeId !== null && !related(a);
            return (
              <text
                key={`label-${id}`}
                x={layout.x}
                y={layout.y}
                fill={ink}
                fontSize={fontSize}
                fontWeight={a.kind === "node" ? 600 : 500}
                textAnchor="middle"
                dominantBaseline="central"
                transform={`rotate(${layout.rotate.toFixed(1)} ${layout.x.toFixed(2)} ${layout.y.toFixed(2)})`}
                data-slot={`agents-sunburst-label-${a.kind}`}
                style={{ pointerEvents: "none", opacity: dim ? 0.35 : 1 }}
              >
                {layout.text}
              </text>
            );
          })}

          {/* Outer provider icons placed where the wedge has comfortable room. */}
          {arcs.map((a) => {
            if (a.kind !== "child") return null;
            const iconKey = providerIconKey(a.label);
            if (!iconKey) return null;
            const iconSize = 11;
            if (!iconFitsArc(a, iconSize)) return null;
            const mid = (a.start + a.end) / 2;
            const r = (a.inner + a.outer) / 2;
            const x = r * Math.sin(mid);
            const y = -r * Math.cos(mid);
            const id = arcId(a);
            const dim = activeId !== null && !related(a);
            return (
              <foreignObject
                key={`icon-${id}`}
                x={x - 7}
                y={y - 7}
                width={14}
                height={14}
                style={{ pointerEvents: "none", opacity: dim ? 0.35 : 1 }}
              >
                <div className="flex size-3.5 items-center justify-center rounded-full bg-background/90 text-foreground shadow-xs">
                  <ProviderIcon provider={iconKey} size={9} bare decorative />
                </div>
              </foreignObject>
            );
          })}

          {/* Centre readout */}
          <g clipPath={`url(#${clipId})`} style={{ pointerEvents: "none" }} textAnchor="middle">
            <text
              y={-17}
              fontSize={fitCentreText(centreLabel, 10, -17, RADIUS)}
              className="fill-muted-foreground"
            >
              {centreLabel}
            </text>
            <text
              y={5}
              fontSize={fitCentreText(centreValue, 23, 2, RADIUS, true)}
              fontWeight={600}
              className="fill-foreground"
              data-slot="agents-sunburst-centre-value"
              style={{ fontVariantNumeric: "tabular-nums" }}
            >
              {centreValue}
            </text>
            <text
              y={22}
              fontSize={fitCentreText(centreSub, 9.5, 22, RADIUS)}
              className="fill-muted-foreground"
            >
              {centreSub}
            </text>
          </g>

          {/* Transparent centre target clears a pinned selection. */}
          {activePicked !== null ? (
            <circle
              r={RADIUS * CENTRE - 1.5}
              fill="transparent"
              role="button"
              tabIndex={0}
              aria-label="Clear selection"
              data-slot="agents-sunburst-clear"
              className="cursor-pointer focus:outline-none focus-visible:stroke-ring focus-visible:stroke-2"
              onClick={clearSelection}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " " || e.key === "Escape") {
                  e.preventDefault();
                  clearSelection();
                }
              }}
            />
          ) : null}
        </svg>

        {/* Hierarchical legend: Pool -> Identity -> Provider */}
        <ul
          aria-label="Running agents breakdown"
          className="grid w-full min-w-0 flex-1 grid-cols-1 gap-x-6 gap-y-2.5 overflow-x-clip sm:grid-cols-2 md:grid-cols-1 lg:grid-cols-2"
          data-slot="agents-sunburst-legend"
        >
          {nodes.map((n) => {
            const nodeId = nodeArcId(n.key);
            const nodePaint = paint({ kind: "node", nodeKey: n.key, categoryKey: "", key: n.key });
            const cats = n.categories.filter((c) => c.value > 0);
            return (
              <li key={n.key} className="min-w-0 space-y-0.5" data-legend-node={n.key}>
                <button
                  type="button"
                  aria-pressed={activePicked === nodeId}
                  aria-label={`${n.label}: ${n.used} ${n.used === 1 ? "agent" : "agents"} (${percent(share(n.used))})`}
                  onClick={() => togglePick(nodeId)}
                  onMouseEnter={() => setHovered(nodeId)}
                  onMouseLeave={() => setHovered((cur) => (cur === nodeId ? null : cur))}
                  onFocus={() => setHovered(nodeId)}
                  onBlur={() => setHovered((cur) => (cur === nodeId ? null : cur))}
                  className="flex w-full min-w-0 items-start gap-2 rounded-sm px-1 py-0.5 text-left text-xs font-semibold hover:bg-muted/60 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                >
                  <span
                    className="mt-1 size-2.5 shrink-0 rounded-[2px]"
                    style={{ backgroundColor: nodePaint?.fill }}
                  />
                  <span className="min-w-0 flex-1 break-words">{n.label}</span>
                  <span className="shrink-0 tabular-nums">{n.used}</span>
                  <span className="w-10 shrink-0 text-right font-normal tabular-nums text-muted-foreground">
                    {percent(share(n.used))}
                  </span>
                </button>

                {cats.map((c) => {
                  const catId = categoryArcId(n.key, c.key);
                  const catPaint = paint({ kind: "category", nodeKey: n.key, categoryKey: c.key, key: c.key });
                  const kids = (c.children ?? []).filter((k) => k.value > 0);
                  return (
                    <div key={`${n.key}/${c.key}`} className="min-w-0 space-y-0.5 pl-4">
                      <button
                        type="button"
                        aria-pressed={activePicked === catId}
                        aria-label={`${n.label} > ${c.label}: ${c.value} (${percent(share(c.value))})`}
                        onClick={() => togglePick(catId)}
                        onMouseEnter={() => setHovered(catId)}
                        onMouseLeave={() => setHovered((cur) => (cur === catId ? null : cur))}
                        onFocus={() => setHovered(catId)}
                        onBlur={() => setHovered((cur) => (cur === catId ? null : cur))}
                        className="flex w-full min-w-0 items-start gap-2 rounded-sm px-1 py-0.5 text-left text-xs hover:bg-muted/60 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                      >
                        <span
                          className="mt-1 size-2 shrink-0 rounded-[2px]"
                          style={{ backgroundColor: catPaint?.fill }}
                        />
                        <span className="min-w-0 flex-1 break-words">{c.label}</span>
                        <span className="shrink-0 tabular-nums">{c.value}</span>
                        <span className="w-10 shrink-0 text-right tabular-nums text-muted-foreground">
                          {percent(share(c.value))}
                        </span>
                      </button>

                      {kids.map((k) => {
                        const kidId = arcId({ kind: "child", nodeKey: n.key, categoryKey: c.key, key: k.key });
                        const kidPaint = paint({ kind: "child", nodeKey: n.key, categoryKey: c.key, key: k.key });
                        const iconKey = providerIconKey(k.label);
                        return (
                          <button
                            key={`${n.key}/${c.key}/${k.key}`}
                            type="button"
                            aria-pressed={activePicked === kidId}
                            aria-label={`${n.label} > ${c.label} > ${k.label}: ${k.value} (${percent(share(k.value))})`}
                            onClick={() => togglePick(kidId)}
                            onMouseEnter={() => setHovered(kidId)}
                            onMouseLeave={() => setHovered((cur) => (cur === kidId ? null : cur))}
                            onFocus={() => setHovered(kidId)}
                            onBlur={() => setHovered((cur) => (cur === kidId ? null : cur))}
                            className="flex w-full min-w-0 items-start gap-1.5 rounded-sm px-1 py-0.5 pl-4 text-left text-[11px] text-muted-foreground hover:bg-muted/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                          >
                            <span
                              className="mt-1 size-2 shrink-0 rounded-[2px]"
                              style={{ backgroundColor: kidPaint?.fill }}
                            />
                            {iconKey ? <ProviderIcon provider={iconKey} size={11} bare decorative className="mt-0.5" /> : null}
                            <span className="min-w-0 flex-1 break-words">{k.label}</span>
                            <span className="shrink-0 tabular-nums">{k.value}</span>
                            <span className="w-10 shrink-0 text-right tabular-nums">
                              {percent(share(k.value))}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  );
                })}
              </li>
            );
          })}
        </ul>
      </div>

      {renderDetails(true)}
    </div>
  );
}
