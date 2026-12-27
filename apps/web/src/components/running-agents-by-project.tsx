import * as React from "react";
import { CircleHelp } from "lucide-react";
import {
  arcLabelLayout,
  arcPath,
  CENTRE,
  clampTooltipPosition,
  clip,
  fitCentreText,
  percent,
  RADIUS,
  VIEW,
} from "@/components/agents-sunburst/geometry";
import type { SunburstMode } from "@/components/agents-sunburst/palette";
import { ErrorBanner } from "@/components/page-header";
import {
  buildProjectSunburstModel,
  layoutProjectArcs,
  projectArcId,
  projectArcText,
  projectOrgArcId,
  projectOrgKeyOfArcId,
  projectPaint,
  resolveProjectSelection,
  type ProjectArcShape,
  type ProjectOrgSlice,
} from "@/components/project-sunburst/project-rings";
import { Badge } from "@/components/ui/badge";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { OrgAvatar } from "@/components/usage-projects";
import { cn } from "@/lib/utils";
import type { GatewayAgents } from "@/types/api";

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

export interface RunningAgentsByProjectCardProps {
  gateway: GatewayAgents | undefined;
  isLoading?: boolean;
  className?: string;
}

function OrgSliceIcon({ org, size = 16 }: { org: string | null; size?: number }) {
  if (org) {
    return <OrgAvatar org={org} size={size} />;
  }
  return (
    <span
      aria-hidden
      data-testid="unattributed-project-icon"
      style={{ width: size, height: size }}
      className="inline-flex shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground"
    >
      <CircleHelp className="size-3" />
    </span>
  );
}

/**
 * Live 2-ring Org -> Repo sunburst of running agents for the right side of the Dashboard.
 * Matches `AgentsSunburst`'s visual language (50% hole, dark/light Okabe-Ito palette,
 * clamped floating tooltip, hover + click-to-lock, keyboard accessibility).
 *
 * Strict invariants:
 * - Never groups unrelated orgs or repos into an "Other" or "Misc" bucket.
 * - Inner ring sums to `gateway.total`; outer ring sums to `gateway.total`.
 * - Unattributed agents (`project === null`) show honestly as `(no project reported)`.
 * - Truncated gateway remainder agents show separately as `(not listed by gateway)`.
 */
export function RunningAgentsByProjectCard({
  gateway,
  isLoading = false,
  className,
}: RunningAgentsByProjectCardProps) {
  const mode = useSunburstMode();
  const clipId = `psb-centre-${React.useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const cardRef = React.useRef<HTMLDivElement | null>(null);
  const containerRef = React.useRef<HTMLDivElement | null>(null);
  const pointerRef = React.useRef<{ x: number; y: number } | null>(null);
  const tipRef = React.useRef<HTMLDivElement | null>(null);

  const [hovered, setHovered] = React.useState<string | null>(null);
  const [picked, setPicked] = React.useState<string | null>(null);

  const model = React.useMemo(() => buildProjectSunburstModel(gateway), [gateway]);
  const arcs = React.useMemo(() => layoutProjectArcs(model.orgs, RADIUS), [model.orgs]);
  const paint = React.useMemo(() => projectPaint(model.orgs, mode), [model.orgs, mode]);
  const arcIds = React.useMemo(() => new Set(arcs.map((a) => projectArcId(a))), [arcs]);

  const total = model.total ?? 0;
  const share = (v: number): number => (total > 0 ? v / total : 0);

  const { activePicked, activeId, shownArc } = resolveProjectSelection(arcs, picked, hovered);
  const shownInfo = shownArc ? projectArcText(shownArc, total) : undefined;
  const activeOrgKey = shownArc ? shownArc.orgKey : null;

  // Clear stale selection/hover when a live poll removes the arc.
  React.useEffect(() => {
    if (picked !== null && !arcIds.has(picked) && !arcIds.has(projectOrgArcId(projectOrgKeyOfArcId(picked)))) {
      setPicked(null);
    }
    if (hovered !== null && !arcIds.has(hovered) && !arcIds.has(projectOrgArcId(projectOrgKeyOfArcId(hovered)))) {
      setHovered(null);
    }
  }, [arcIds, picked, hovered]);

  // Clear pinned selection on outside click or Escape key.
  React.useEffect(() => {
    if (activePicked === null) return;
    const handlePointerDown = (e: PointerEvent) => {
      if (cardRef.current && e.target instanceof Node && !cardRef.current.contains(e.target)) {
        setPicked(null);
        setHovered(null);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setPicked(null);
        setHovered(null);
      }
    };
    document.addEventListener("pointerdown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [activePicked]);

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

  const isRelated = (a: ProjectArcShape): boolean => {
    if (!activeId || !shownArc) return true;
    if (shownArc.kind === "org") {
      return a.orgKey === shownArc.orgKey;
    }
    // Repo arc selected: highlight the exact repo and its parent org slice.
    return (
      (a.kind === "repo" && a.orgKey === shownArc.orgKey && a.key === shownArc.key) ||
      (a.kind === "org" && a.orgKey === shownArc.orgKey)
    );
  };

  const centreLabel = clip(
    shownArc
      ? shownArc.kind === "org"
        ? shownArc.orgLabel
        : shownArc.label
      : "Agents",
    14,
  );
  const centreValue = String(Math.round(shownArc ? shownArc.total : total));
  const defaultCentreSub =
    model.orgCount > 0
      ? `${model.orgCount} ${model.orgCount === 1 ? "org" : "orgs"} · ${model.repoCount} ${model.repoCount === 1 ? "repo" : "repos"}`
      : "running";
  const centreSub = shownArc
    ? shownArc.kind === "org"
      ? `${percent(share(shownArc.total))} · ${shownArc.repoCount} ${shownArc.repoCount === 1 ? "repo" : "repos"}`
      : `${clip(shownArc.orgLabel, 10)} · ${percent(share(shownArc.total))}`
    : defaultCentreSub;

  const ariaSummary = `Agents by project: ${total} running across ${model.orgs.length} ${
    model.orgs.length === 1 ? "group" : "groups"
  }. ${model.orgs.map((o) => `${o.label} ${o.total} (${percent(share(o.total))})`).join(", ")}`;

  const stroke = mode === "dark" ? "#1e1b29" : "#ffffff";

  return (
    <Card
      ref={cardRef}
      className={cn("min-w-0 gap-3 overflow-x-clip", className)}
      data-testid="running-agents-by-project-card"
    >
      <CardHeader className="flex flex-row items-start justify-between gap-2 space-y-0 pb-1">
        <div className="min-w-0 space-y-1">
          <CardTitle className="text-base">Agents by project</CardTitle>
          <CardDescription className="text-xs">
            Inner ring: org. Outer ring: repo.
          </CardDescription>
        </div>
        {model.total !== null ? (
          <Badge
            variant="secondary"
            className="shrink-0 tabular-nums"
            data-testid="running-projects-total-badge"
          >
            {model.total}
          </Badge>
        ) : null}
      </CardHeader>
      <CardContent className="min-w-0 overflow-x-clip">
        {isLoading ? (
          <div
            className="flex flex-col items-center gap-4"
            data-testid="running-projects-loading"
          >
            <Skeleton className="size-52 shrink-0 rounded-full sm:size-56" />
            <div className="w-full min-w-0 space-y-2">
              <Skeleton className="h-4 w-2/3" />
              <Skeleton className="h-4 w-1/2" />
              <Skeleton className="h-4 w-3/4" />
            </div>
          </div>
        ) : model.total === null ? (
          <ErrorBanner
            message={`The project breakdown is unavailable: ${model.error ?? "unknown error"}.`}
          />
        ) : model.total === 0 ? (
          <p className="py-4 text-sm text-muted-foreground" data-testid="running-projects-empty">
            No agents running.
          </p>
        ) : (
          <div className="min-w-0 space-y-3 overflow-x-clip" data-slot="project-sunburst">
            <div
              ref={containerRef}
              className="relative flex min-w-0 flex-col items-center gap-4"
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
                  data-slot="project-sunburst-tooltip"
                  style={{ width: "max-content", maxWidth: "min(280px, calc(100% - 16px))" }}
                  className="pointer-events-none absolute z-20 rounded-md border bg-popover px-2.5 py-1.5 text-xs text-popover-foreground shadow-md"
                >
                  <div className="flex min-w-0 items-center gap-1.5">
                    <OrgSliceIcon org={shownArc.avatarOrg} size={15} />
                    <span className="min-w-0 break-words font-semibold">{shownInfo.title}</span>
                  </div>
                  <div className="mt-0.5 break-words tabular-nums text-muted-foreground">
                    {shownInfo.figure}
                    {shownInfo.state ? ` · ${shownInfo.state}` : ""}
                  </div>
                </div>
              ) : null}

              <svg
                role="group"
                aria-label={ariaSummary}
                viewBox={`${-VIEW / 2} ${-VIEW / 2} ${VIEW} ${VIEW}`}
                className="size-52 shrink-0 select-none touch-manipulation sm:size-56"
                data-slot="project-sunburst-svg"
              >
                <defs>
                  <clipPath id={clipId}>
                    <circle r={RADIUS * CENTRE - 1.5} />
                  </clipPath>
                </defs>

                {arcs.map((a) => {
                  const d = arcPath(a.inner, a.outer, a.start, a.end);
                  if (!d) return null;
                  const id = projectArcId(a);
                  const dim = activeId !== null && !isRelated(a);
                  const painted = paint(a);
                  const label = projectArcText(a, total).text;
                  return (
                    <path
                      key={id}
                      d={d}
                      fill={painted.fill}
                      fillRule="evenodd"
                      stroke={stroke}
                      strokeWidth={0.9}
                      opacity={dim ? 0.35 : 1}
                      data-arc={a.kind}
                      data-org={a.orgKey}
                      data-key={a.key}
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

                {/* Tangent-rotated labels where each wedge has comfortable room. */}
                {arcs.map((a) => {
                  const fontSize = a.kind === "org" ? 6.6 : 5.8;
                  const layout = arcLabelLayout(a, a.label, fontSize);
                  if (!layout) return null;
                  const painted = paint(a);
                  const id = projectArcId(a);
                  const dim = activeId !== null && !isRelated(a);
                  return (
                    <text
                      key={`label-${id}`}
                      x={layout.x}
                      y={layout.y}
                      fill={painted.ink}
                      fontSize={fontSize}
                      fontWeight={a.kind === "org" ? 600 : 500}
                      textAnchor="middle"
                      dominantBaseline="central"
                      transform={`rotate(${layout.rotate.toFixed(1)} ${layout.x.toFixed(2)} ${layout.y.toFixed(2)})`}
                      data-slot={`project-sunburst-label-${a.kind}`}
                      style={{ pointerEvents: "none", opacity: dim ? 0.35 : 1 }}
                    >
                      {layout.text}
                    </text>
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
                    data-slot="project-sunburst-centre-value"
                    style={{ fontVariantNumeric: "tabular-nums" }}
                  >
                    {centreValue}
                  </text>
                  <text
                    y={22}
                    fontSize={fitCentreText(centreSub, 9, 22, RADIUS)}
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
                    data-slot="project-sunburst-clear"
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

              {/* Compact org legend linked to the sunburst (expands selected org's repos inline). */}
              <ul
                aria-label="Running agents by organisation"
                className="w-full min-w-0 flex-1 space-y-1 overflow-x-clip"
                data-slot="project-sunburst-legend"
              >
                {model.orgs.map((org: ProjectOrgSlice) => {
                  const orgId = projectOrgArcId(org.key);
                  const orgPaint = paint({ kind: "org", orgKey: org.key, key: org.key });
                  const isSpecial = org.kind === "unattributed" || org.kind === "unlisted";
                  const isActive = activeOrgKey === org.key;
                  const isDimmed = activeOrgKey !== null && !isActive;
                  const showRepos =
                    activePicked !== null &&
                    projectOrgKeyOfArcId(activePicked) === org.key &&
                    org.kind === "org";

                  return (
                    <li
                      key={org.key}
                      className={cn(
                        "min-w-0",
                        isSpecial && "border-t border-dashed border-border/70 pt-1",
                      )}
                      data-legend-org={org.key}
                    >
                      <button
                        type="button"
                        aria-pressed={activePicked === orgId}
                        aria-label={`${org.label}: ${org.total} ${org.total === 1 ? "agent" : "agents"} (${percent(share(org.total))})`}
                        onClick={() => togglePick(orgId)}
                        onMouseEnter={() => setHovered(orgId)}
                        onMouseLeave={() => setHovered((cur) => (cur === orgId ? null : cur))}
                        onFocus={() => setHovered(orgId)}
                        onBlur={() => setHovered((cur) => (cur === orgId ? null : cur))}
                        style={{ opacity: isDimmed ? 0.45 : 1, transition: "opacity 120ms ease" }}
                        className={cn(
                          "flex w-full min-w-0 items-center gap-2 rounded-sm px-1.5 py-1 text-left text-xs hover:bg-muted/60 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
                          isActive && "bg-muted/50",
                        )}
                      >
                        <span
                          className="size-2.5 shrink-0 rounded-[2px]"
                          style={{ backgroundColor: orgPaint.fill }}
                          aria-hidden
                        />
                        <OrgSliceIcon org={org.avatarOrg} size={16} />
                        <span
                          className={cn(
                            "min-w-0 flex-1 truncate",
                            isSpecial ? "italic text-muted-foreground" : "font-medium text-foreground",
                          )}
                          title={org.label}
                        >
                          {org.label}
                        </span>
                        <span className="shrink-0 font-semibold tabular-nums text-foreground">
                          {org.total}
                        </span>
                        <span className="w-9 shrink-0 text-right tabular-nums text-muted-foreground">
                          {percent(share(org.total))}
                        </span>
                      </button>

                      {showRepos ? (
                        <ul className="mt-0.5 space-y-0.5 pl-7" data-slot="project-sunburst-legend-repos">
                          {org.repos.map((repo) => {
                            const repoId = projectArcId({
                              kind: "repo",
                              orgKey: org.key,
                              key: repo.key,
                            });
                            const repoPaint = paint({
                              kind: "repo",
                              orgKey: org.key,
                              key: repo.key,
                            });
                            return (
                              <li key={repo.key} className="min-w-0">
                                <button
                                  type="button"
                                  aria-pressed={activePicked === repoId}
                                  aria-label={`${repo.fullLabel}: ${repo.total} ${repo.total === 1 ? "agent" : "agents"} (${percent(share(repo.total))})`}
                                  onClick={() => togglePick(repoId)}
                                  onMouseEnter={() => setHovered(repoId)}
                                  onMouseLeave={() =>
                                    setHovered((cur) => (cur === repoId ? null : cur))
                                  }
                                  onFocus={() => setHovered(repoId)}
                                  onBlur={() => setHovered((cur) => (cur === repoId ? null : cur))}
                                  className={cn(
                                    "flex w-full min-w-0 items-center gap-1.5 rounded-sm px-1.5 py-0.5 text-left text-[11px] text-muted-foreground hover:bg-muted/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
                                    activePicked === repoId && "bg-muted/60 text-foreground",
                                  )}
                                >
                                  <span
                                    className="size-2 shrink-0 rounded-[2px]"
                                    style={{ backgroundColor: repoPaint.fill }}
                                    aria-hidden
                                  />
                                  <span
                                    className="min-w-0 flex-1 truncate font-mono"
                                    title={repo.fullLabel}
                                  >
                                    {repo.label}
                                  </span>
                                  <span className="shrink-0 tabular-nums text-foreground">
                                    {repo.total}
                                  </span>
                                  <span className="w-9 shrink-0 text-right tabular-nums">
                                    {percent(share(repo.total))}
                                  </span>
                                </button>
                              </li>
                            );
                          })}
                        </ul>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            </div>

            {model.hasUnlisted ? (
              <p
                className="break-words text-xs text-amber-600 dark:text-amber-400"
                data-slot="project-sunburst-truncated"
              >
                The gateway cut its session list. Agents omitted by truncation are shown separately as{" "}
                <span className="italic">(not listed by gateway)</span>.
              </p>
            ) : null}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
