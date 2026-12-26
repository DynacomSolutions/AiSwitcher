import * as React from "react";
import { CircleHelp } from "lucide-react";
import { ErrorBanner } from "@/components/page-header";
import { OrgAvatar } from "@/components/usage-projects";
import { Badge } from "@/components/ui/badge";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { buildRunningAgentsByProject, type RunningAgentsProjectRow } from "@/lib/running-agents-projects";
import { cn } from "@/lib/utils";
import type { GatewayAgents } from "@/types/api";

export interface RunningAgentsByProjectCardProps {
  gateway: GatewayAgents | undefined;
  isLoading?: boolean;
  className?: string;
}

function ProjectIcon({ row }: { row: RunningAgentsProjectRow }) {
  if (row.org) {
    return <OrgAvatar org={row.org} size={20} />;
  }
  return (
    <span
      aria-hidden
      data-testid="unattributed-project-icon"
      className="inline-flex size-5 shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground"
    >
      <CircleHelp className="size-3.5" />
    </span>
  );
}

function stateSummary(row: RunningAgentsProjectRow): string {
  if (row.isUnlisted) return "state unknown";
  const parts: string[] = [];
  if (row.working > 0) parts.push(`${row.working} working`);
  if (row.waiting > 0) parts.push(`${row.waiting} waiting`);
  if (row.idle > 0) parts.push(`${row.idle} idle`);
  return parts.join(" · ");
}

function ProjectRow({ row, total }: { row: RunningAgentsProjectRow; total: number }) {
  const pctWorking = total > 0 ? (row.working / total) * 100 : 0;
  const pctWaiting = total > 0 ? (row.waiting / total) * 100 : 0;
  const pctIdle = total > 0 ? (row.idle / total) * 100 : 0;
  const knownBreakdown = row.working + row.waiting + row.idle;
  const pctOther = total > 0 && row.total > knownBreakdown ? ((row.total - knownBreakdown) / total) * 100 : 0;
  const summary = stateSummary(row);
  const isSpecial = row.isUnattributed || row.isUnlisted;

  return (
    <li
      data-testid={row.isUnlisted ? "running-project-unlisted" : (row.isUnattributed ? "running-project-unattributed" : "running-project-row")}
      className={cn(
        "min-w-0 space-y-1.5 py-2",
        isSpecial && "border-t border-dashed pt-2.5",
      )}
    >
      <div className="flex min-w-0 items-center justify-between gap-2">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <ProjectIcon row={row} />
          <span
            className={cn(
              "min-w-0 truncate text-xs",
              isSpecial ? "italic text-muted-foreground" : "font-mono font-medium text-foreground",
            )}
            title={row.label}
          >
            {row.label}
          </span>
        </div>
        <span
          className="shrink-0 text-sm font-semibold tabular-nums text-foreground"
          title={summary || `${row.total} running`}
          data-testid="running-project-count"
        >
          {row.total}
        </span>
      </div>
      <div className="flex min-w-0 items-center gap-2 pl-7">
        <div
          className="flex h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-muted"
          aria-hidden
        >
          {pctWorking > 0 ? (
            <div className="h-full bg-emerald-500" style={{ width: `${pctWorking}%` }} />
          ) : null}
          {pctWaiting > 0 ? (
            <div className="h-full bg-sky-500" style={{ width: `${pctWaiting}%` }} />
          ) : null}
          {pctIdle > 0 ? (
            <div className="h-full bg-muted-foreground/50" style={{ width: `${pctIdle}%` }} />
          ) : null}
          {pctOther > 0 ? (
            <div className="h-full bg-muted-foreground/30" style={{ width: `${pctOther}%` }} />
          ) : null}
        </div>
        {summary ? (
          <span className="shrink-0 truncate text-[11px] tabular-nums text-muted-foreground">
            {summary}
          </span>
        ) : null}
      </div>
    </li>
  );
}

/**
 * Live breakdown of running agents by project for the right side of the Dashboard.
 * Lists every project individually (never an "Other" bucket) and shows unattributed agents
 * honestly as `(no project reported)` so `sum(rows) === total` always holds.
 */
export function RunningAgentsByProjectCard({
  gateway,
  isLoading = false,
  className,
}: RunningAgentsByProjectCardProps) {
  const model = React.useMemo(() => buildRunningAgentsByProject(gateway), [gateway]);

  return (
    <Card
      className={cn("min-w-0 gap-3 overflow-x-clip", className)}
      data-testid="running-agents-by-project-card"
    >
      <CardHeader className="flex flex-row items-start justify-between gap-2 space-y-0 pb-1">
        <div className="min-w-0 space-y-1">
          <CardTitle className="text-base">Agents by project</CardTitle>
          <CardDescription className="text-xs">
            Every active project listed individually.
          </CardDescription>
        </div>
        {model.total !== null ? (
          <Badge variant="secondary" className="shrink-0 tabular-nums" data-testid="running-projects-total-badge">
            {model.total}
          </Badge>
        ) : null}
      </CardHeader>
      <CardContent className="min-w-0 overflow-x-clip">
        {isLoading ? (
          <div className="space-y-3" data-testid="running-projects-loading">
            {Array.from({ length: 4 }).map((_, i) => (
              <div key={i} className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 flex-1 items-center gap-2">
                    <Skeleton className="size-5 shrink-0 rounded-full" />
                    <Skeleton className="h-3.5 w-32" />
                  </div>
                  <Skeleton className="h-4 w-6 shrink-0" />
                </div>
                <Skeleton className="ml-7 h-1.5 w-auto rounded-full" />
              </div>
            ))}
          </div>
        ) : model.total === null ? (
          <ErrorBanner message={`The project breakdown is unavailable: ${model.error ?? "unknown error"}.`} />
        ) : model.total === 0 ? (
          <p className="py-4 text-sm text-muted-foreground" data-testid="running-projects-empty">
            No agents running.
          </p>
        ) : (
          <div className="min-w-0 space-y-2 overflow-x-clip">
            <ul
              className="max-h-[420px] min-w-0 divide-y divide-border/50 overflow-y-auto overflow-x-clip pr-3"
              data-testid="running-projects-list"
            >
              {model.rows.map((row) => (
                <ProjectRow key={row.isUnlisted ? "__unlisted__" : (row.project ?? "__unattributed__")} row={row} total={model.total!} />
              ))}
            </ul>
            <div
              className="flex min-w-0 items-center justify-between gap-2 border-t pt-2.5 text-xs"
              data-testid="running-projects-sum-row"
            >
              <span className="text-muted-foreground">
                Total ({model.rows.length} {model.rows.length === 1 ? "row" : "rows"})
              </span>
              <span className="shrink-0 font-semibold tabular-nums text-foreground" data-testid="running-projects-sum">
                {model.sumOfRows}
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-muted-foreground">
              <span className="inline-flex items-center gap-1">
                <span className="size-2 rounded-full bg-emerald-500" aria-hidden />
                working
              </span>
              <span className="inline-flex items-center gap-1">
                <span className="size-2 rounded-full bg-sky-500" aria-hidden />
                waiting
              </span>
              <span className="inline-flex items-center gap-1">
                <span className="size-2 rounded-full bg-muted-foreground/50" aria-hidden />
                idle
              </span>
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
