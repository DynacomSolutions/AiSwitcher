import * as React from "react";
import { ErrorBanner } from "@/components/page-header";
import { ProviderIcon } from "@/components/provider-icon";
import type { GatewayAgents } from "@/types/api";
import {
  arcPath,
  CENTRE,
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
  nodeArcId,
  providerIconKey,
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
  const scale = model.drawn;
  const share = (v: number): number => (scale > 0 ? v / scale : 0);

  const shown = hovered ?? picked;
  const shownArc = shown
    ? arcs.find((a) => arcId(a) === shown) ?? arcs.find((a) => arcId(a) === categoryOf(shown))
    : undefined;
  const shownInfo = shownArc ? arcText(shownArc, share(shownArc.value)) : undefined;

  const togglePick = (id: string) => setPicked((prev) => (prev === id ? null : id));

  const placeTip = (el: HTMLDivElement | null) => {
    tipRef.current = el;
    if (!el) return;
    const p = pointerRef.current;
    const container = containerRef.current;
    if (!p || !container) {
      el.style.left = "50%";
      el.style.top = "4px";
      el.style.transform = "translateX(-50%)";
      return;
    }
    const w = container.clientWidth;
    const h = container.clientHeight;
    el.style.left = `${Math.round(p.x)}px`;
    el.style.top = `${Math.round(p.y)}px`;
    el.style.transform = `translate(${p.x > w / 2 ? "calc(-100% - 12px)" : "14px"}, ${
      p.y > h * 0.72 ? "calc(-100% - 12px)" : "14px"
    })`;
  };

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

  const caption = agentCaption(model.running, model.drawn, model.notDrawn);
  const notes = gateway.notes ?? [];
  const unlistedCount = (gateway.unlisted ?? []).length;

  const warnings = (
    <div className="space-y-1">
      {caption ? (
        <p className="text-xs text-muted-foreground" data-slot="agents-sunburst-caption">
          {caption}
        </p>
      ) : null}
      {gateway.truncated ? (
        <p className="text-xs text-amber-600 dark:text-amber-400" data-slot="agents-sunburst-truncated">
          The gateway cut its session list. The total is complete; the rings show the newest sessions
          {unlistedCount > 0 ? ` (${unlistedCount} unlisted request ${unlistedCount === 1 ? "group" : "groups"} excluded)` : ""}.
        </p>
      ) : null}
      {notes.length > 0 ? (
        <p className="break-words text-xs text-muted-foreground" data-slot="agents-sunburst-notes">
          {notes.join("; ")}
        </p>
      ) : null}
    </div>
  );

  if (model.drawn === 0) {
    const emptyText =
      model.idleCount > 0
        ? `No active agents (${model.idleCount} idle).`
        : model.running && model.running > 0
          ? `${model.running} ${model.running === 1 ? "agent" : "agents"} running (none with a login to draw).`
          : "No agents are running.";
    return (
      <div className="min-w-0 space-y-2 overflow-x-clip" data-slot="agents-sunburst-empty">
        <p className="text-sm text-muted-foreground">{emptyText}</p>
        {notes.length > 0 || gateway.truncated ? warnings : null}
      </div>
    );
  }

  const related = (a: NodeArcShape): boolean => {
    if (!shown) return true;
    if (!shownArc) return false;
    if (a.nodeKey !== shownArc.nodeKey) return false;
    if (a.kind === "node" || shownArc.kind === "node") return true;
    if (a.kind === "free" || shownArc.kind === "free") return a.kind === shownArc.kind;
    return a.categoryKey === shownArc.categoryKey;
  };

  const centreLabel = clip(shownArc ? shownArc.label : "Agents", 18);
  const centreValue = String(Math.round(shownArc ? shownArc.value : model.drawn));
  const centreSub = shownArc
    ? shownArc.kind === "node"
      ? `${percent(share(shownArc.value))} of agents`
      : `${clip(shownArc.nodeLabel, 14)} · ${percent(share(shownArc.value))}`
    : model.drawn === 1
      ? "agent"
      : "agents";

  const ariaSummary = `Agents: ${model.drawn} drawn across ${nodes.length} ${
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
          if (tipRef.current) placeTip(tipRef.current);
        }}
        onMouseLeave={() => {
          pointerRef.current = null;
          setHovered(null);
        }}
      >
        {shownArc && shownInfo ? (
          <div
            ref={placeTip}
            role="tooltip"
            data-slot="agents-sunburst-tooltip"
            className="pointer-events-none absolute z-20 max-w-[min(92%,340px)] rounded-md border bg-popover px-2.5 py-1.5 text-xs text-popover-foreground shadow-md"
          >
            <div className="break-words font-semibold">{shownInfo.path}</div>
            <div className="tabular-nums text-muted-foreground">
              {shownInfo.figure}
              {shownInfo.note ? `, ${shownInfo.note}` : ""}
            </div>
          </div>
        ) : null}

        <svg
          role="img"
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
            const dim = shown !== null && !related(a);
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
              >
                <title>{label}</title>
              </path>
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
            const dim = shown !== null && !related(a);
            return (
              <foreignObject
                key={`icon-${id}`}
                x={x - 7}
                y={y - 7}
                width={14}
                height={14}
                style={{ pointerEvents: "none", opacity: dim ? 0.35 : 1 }}
              >
                <div className="flex size-3.5 items-center justify-center rounded-full bg-background/90 shadow-xs">
                  <ProviderIcon provider={iconKey} size={9} bare />
                </div>
              </foreignObject>
            );
          })}

          {/* Centre readout */}
          <g clipPath={`url(#${clipId})`} style={{ pointerEvents: "none" }} textAnchor="middle">
            <text
              y={-15}
              fontSize={fitCentreText(centreLabel, 9, -15, RADIUS)}
              className="fill-muted-foreground"
            >
              {centreLabel}
            </text>
            <text
              y={6}
              fontSize={fitCentreText(centreValue, 23, 2, RADIUS, true)}
              fontWeight={600}
              className="fill-foreground"
              style={{ fontVariantNumeric: "tabular-nums" }}
            >
              {centreValue}
            </text>
            <text
              y={22}
              fontSize={fitCentreText(centreSub, 7.5, 22, RADIUS)}
              className="fill-muted-foreground"
            >
              {centreSub}
            </text>
          </g>

          {/* Transparent centre target clears a pinned selection. */}
          {picked !== null ? (
            <circle
              r={RADIUS * CENTRE - 1.5}
              fill="transparent"
              role="button"
              tabIndex={0}
              aria-label="Clear selection"
              style={{ cursor: "pointer", outline: "none" }}
              onClick={() => setPicked(null)}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " " || e.key === "Escape") {
                  e.preventDefault();
                  setPicked(null);
                }
              }}
            >
              <title>Clear selection</title>
            </circle>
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
                  onClick={() => togglePick(nodeId)}
                  onMouseEnter={() => setHovered(nodeId)}
                  onMouseLeave={() => setHovered((cur) => (cur === nodeId ? null : cur))}
                  onFocus={() => setHovered(nodeId)}
                  onBlur={() => setHovered((cur) => (cur === nodeId ? null : cur))}
                  title={`${n.label}: ${n.used} ${n.used === 1 ? "agent" : "agents"} (${percent(share(n.used))})`}
                  className="flex w-full min-w-0 items-center gap-2 rounded-sm px-1 py-0.5 text-left text-xs font-semibold hover:bg-muted/60 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                >
                  <span
                    className="size-2.5 shrink-0 rounded-[2px]"
                    style={{ backgroundColor: nodePaint?.fill }}
                  />
                  <span className="min-w-0 flex-1 truncate">{n.label}</span>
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
                        onClick={() => togglePick(catId)}
                        onMouseEnter={() => setHovered(catId)}
                        onMouseLeave={() => setHovered((cur) => (cur === catId ? null : cur))}
                        onFocus={() => setHovered(catId)}
                        onBlur={() => setHovered((cur) => (cur === catId ? null : cur))}
                        title={`${n.label} > ${c.label}: ${c.value} (${percent(share(c.value))})`}
                        className="flex w-full min-w-0 items-center gap-2 rounded-sm px-1 py-0.5 text-left text-xs hover:bg-muted/60 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                      >
                        <span
                          className="size-2 shrink-0 rounded-[2px]"
                          style={{ backgroundColor: catPaint?.fill }}
                        />
                        <span className="min-w-0 flex-1 truncate">{c.label}</span>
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
                            onClick={() => togglePick(kidId)}
                            onMouseEnter={() => setHovered(kidId)}
                            onMouseLeave={() => setHovered((cur) => (cur === kidId ? null : cur))}
                            onFocus={() => setHovered(kidId)}
                            onBlur={() => setHovered((cur) => (cur === kidId ? null : cur))}
                            title={`${n.label} > ${c.label} > ${k.label}: ${k.value} (${percent(share(k.value))})`}
                            className="flex w-full min-w-0 items-center gap-1.5 rounded-sm px-1 py-0.5 pl-4 text-left text-[11px] text-muted-foreground hover:bg-muted/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                          >
                            <span
                              className="size-2 shrink-0 rounded-[2px]"
                              style={{ backgroundColor: kidPaint?.fill }}
                            />
                            {iconKey ? <ProviderIcon provider={iconKey} size={11} bare /> : null}
                            <span className="min-w-0 flex-1 truncate">{k.label}</span>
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

      {warnings}
    </div>
  );
}
