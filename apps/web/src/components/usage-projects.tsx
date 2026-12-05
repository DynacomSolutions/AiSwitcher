import { ShareBar } from "@/components/data/share-bar";
import type * as React from "react";
import { useEffect, useMemo, useState } from "react";

import { EmptyState, ErrorBanner } from "@/components/page-header";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { usePricingQuery, useUsageProjectsQuery } from "@/hooks/queries";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { formatCount, formatDateMs, formatMoney, formatTokens } from "@/lib/format";
import { filterProjectRows, groupProjects, ledgerNotes, projectTotals, type ProjectGrouping } from "@/lib/usage-projects";
import { type UsageDayRange } from "@/lib/usage-period";
import type { CubeTotals } from "@/lib/usage-cube";
import { cn } from "@/lib/utils";

const ROW_LIMIT = 25;

export type { ProjectGrouping };

const COPY: Record<ProjectGrouping, { title: string; noun: string; head: string }> = {
  project: { title: "By project", noun: "working directory", head: "Project" },
  repo: { title: "By repository", noun: "repository", head: "Repository" },
  org: { title: "By GitHub org", noun: "remote owner", head: "Org" },
};

/** Column widths in px. The table is fixed layout, so the header cells keep their width and place from the first frame to the loaded table. */
const COLUMNS = [256, 80, 96, 96, 96, 104, 176, 160] as const;
const HEADS = ["", "Turns", "Input", "Output", "Cache", "Estimated cost", "Share", "Last used"] as const;
const SKELETON_ROWS_DEFAULT = 1;

// What the last answer looked like, so the next visit reserves the same frame: the source (the host file has no ledger note) and
// the row count per grouping. A first visit assumes the cluster console and one row (the live shape).
const SHAPE_KEY = "ais.usage.projects.shape";
interface Shape { ledger: boolean; rows: Record<ProjectGrouping, number> }
function readShape(): Shape {
  const shape: Shape = { ledger: true, rows: { project: SKELETON_ROWS_DEFAULT, repo: SKELETON_ROWS_DEFAULT, org: SKELETON_ROWS_DEFAULT } };
  try {
    const raw = JSON.parse(sessionStorage.getItem(SHAPE_KEY) ?? "null") as { ledger?: unknown; rows?: Partial<Record<ProjectGrouping, unknown>> } | null;
    if (raw) {
      if (raw.ledger === false) shape.ledger = false;
      for (const g of ["project", "repo", "org"] as const) {
        const n = raw.rows?.[g];
        if (typeof n === "number" && n >= 1 && n <= ROW_LIMIT) shape.rows[g] = Math.floor(n);
      }
    }
  } catch {
    // Storage blocked or bad JSON: use the default.
  }
  return shape;
}
function writeShape(shape: Shape) {
  try {
    sessionStorage.setItem(SHAPE_KEY, JSON.stringify(shape));
  } catch {
    // Storage blocked: the next visit uses the default.
  }
}

/** A text slot whose height is the tallest of its variants at the current width. The visible text and the reserved variants
 * share one grid cell, so the answer changes the words and never the height. The reserved variants are not read aloud. */
function Slot({ visible, reserved, className, testId }: { visible: React.ReactNode; reserved: string[]; className?: string; testId?: string }) {
  return (
    <span className={cn("grid", className)} data-testid={testId}>
      <span className="col-start-1 row-start-1">{visible}</span>
      {reserved.map((text) => (
        <span key={text} aria-hidden className="invisible col-start-1 row-start-1 select-none">{text}</span>
      ))}
    </span>
  );
}

function ColumnGroup() {
  return (
    <colgroup>
      {COLUMNS.map((w, i) => (
        <col key={i} style={{ width: w }} />
      ))}
    </colgroup>
  );
}

/**
 * The skeleton bar is as high as the text line of a loaded cell (`text-sm`, 20 px). The row then takes its height from its
 * content in the skeleton and in the data, borders included, so the table bottom holds at the switch. Before, the bar was 16 px
 * and the skeleton row was 4 px shorter than a loaded row. A fixed row height does not work: a loaded row is 40 px plus its
 * border and a fixed 40 px skeleton row is 1 px shorter per row.
 */
const SKELETON_BAR_CLASS = "h-5 w-full";

function ProjectsHead({ head, ledger }: { head: string; ledger: boolean }) {
  return (
    <TableHeader>
      <TableRow className="hover:bg-transparent">
        {HEADS.map((h, i) => (
          <TableHead key={h || "name"} className={i >= 1 && i <= 5 ? "text-right" : undefined}>{i === 0 ? head : i === 1 && ledger ? "Requests" : h}</TableHead>
        ))}
      </TableRow>
    </TableHeader>
  );
}

/** The real head and column widths, with pulsing rows of the height of a loaded row. */
function ProjectsTableSkeleton({ head, rows, ledger }: { head: string; rows: number; ledger: boolean }) {
  return (
    <Table className="table-fixed" aria-hidden>
      <ColumnGroup />
      <ProjectsHead head={head} ledger={ledger} />
      <TableBody>
        {Array.from({ length: rows }, (_, r) => (
          <TableRow key={r} className="hover:bg-transparent">
            {COLUMNS.map((_w, c) => (
              <TableCell key={c}>
                <Skeleton className={SKELETON_BAR_CLASS} />
              </TableCell>
            ))}
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

/** Per project / repository / GitHub org usage from the native usage store. */
export function UsageProjects({
  grouping,
  period,
  range,
  provider,
  identity,
  usageTotals,
  usageSettled,
  after,
}: {
  grouping: ProjectGrouping;
  period: string;
  range: UsageDayRange | undefined;
  provider: string;
  identity: string;
  /** The totals shown in Overview, with its active filters. */
  usageTotals: CubeTotals | undefined;
  /** True once the total is in or its read has failed for good. */
  usageSettled: boolean;
  /** The page's status box. It shows below this card and only when every late part of the card is known (see `after` at the end). */
  after?: React.ReactNode;
}) {
  const query = useUsageProjectsQuery(true);
  const copy = COPY[grouping];

  const filtered = useMemo(
    () => range ? filterProjectRows(query.data?.rows ?? [], { provider, identity }, range) : [],
    [query.data, provider, identity, range],
  );
  const rows = useMemo(() => groupProjects(filtered, grouping), [filtered, grouping]);
  const totals = useMemo(() => projectTotals(rows), [rows]);
  // Long tails (hundreds of task folders) would make the tab as long as the old page.
  const [showAll, setShowAll] = useState(false);
  const shown = showAll ? rows : rows.slice(0, ROW_LIMIT);

  // Before the answer, the frame follows the last answer of this session (see SHAPE_KEY).
  const [shape] = useState(readShape);
  const ledger = query.data ? query.data.source === "gateway-ledger" : shape.ledger;
  const unpriced = filtered.reduce((sum, row) => sum + (row.unpriced ?? 0), 0);
  // The note names the models with no price (used models of the price table), so the owner sees what to fix.
  const pricing = usePricingQuery();
  const unpricedModels = useMemo(
    () => (pricing.data?.models ?? []).filter((m) => m.used && m.source === "unpriced").map((m) => `${m.provider}/${m.model}`),
    [pricing.data],
  );
  // The words above the table are fixed text. Only the source can change them, and the Slot holds the taller of the two.
  const filters = " The project tabs use provider, identity and period filters.";
  const intro = (isLedger: boolean) => (isLedger
    ? `This tab counts every successful gateway request, including zero-token requests. Overview includes usage from failed requests and omits gateway groups without usage. The difference in totals is partly unexplained.${filters}`
    : `Estimated cost per ${copy.noun}, ${period}, from local session records.${filters}`);
  const description = <Slot visible={intro(ledger)} reserved={[intro(true), intro(false)]} />;
  // Text that the answer fills in has no length known in advance (the notes list grows with the rollup state, the amounts carry
  // as many digits as the ledger gives, a phone wraps them as it likes). It sits BELOW the table, where it pushes nothing the
  // reader looks at, so no reserved height can be too small.
  const footer = query.data && range ? (
    <div className="space-y-1 px-6 pt-3 text-sm text-muted-foreground" data-testid="projects-footer">
      {ledger ? (
        <>
          <p data-testid="projects-ledger-note">{ledgerNotes(query.data, unpriced, unpricedModels).join(" ")}</p>
          <p>Gateway-only estimated spend with no project rows appears only in Overview in this comparison.</p>
        </>
      ) : null}
    </div>
  ) : null;

  useEffect(() => {
    if (!query.data) return;
    const stored = readShape();
    writeShape({ ledger: query.data.source === "gateway-ledger", rows: { ...stored.rows, [grouping]: Math.min(Math.max(rows.length, 1), ROW_LIMIT) } });
  }, [query.data, rows.length, grouping]);

  let body: React.ReactNode;
  if (query.isLoading || (!range && !usageSettled) || (query.data?.pending && (query.data.rows.length === 0))) {
    body = <ProjectsTableSkeleton head={copy.head} rows={shape.rows[grouping]} ledger={ledger} />;
  } else if (query.isError && !query.data) {
    body = (
      <div className="px-6">
        <ErrorBanner message={query.error.message} />
      </div>
    );
  } else if (!range) {
    body = <div className="px-6"><ErrorBanner message="The console time zone could not be loaded." /></div>;
  } else if (rows.length === 0) {
    body = (
      <div className="px-6">
        <EmptyState title="No project activity" description={`No usage recorded for these filters, ${period}.`} />
      </div>
    );
  } else {
    body = (
      <Table className="table-fixed">
        <ColumnGroup />
        <ProjectsHead head={copy.head} ledger={ledger} />
        <TableBody>
          {shown.map((row) => (
            <TableRow key={row.key}>
              <TableCell className="max-w-72">
                <span className="flex flex-wrap items-center gap-2">
                  <span className="truncate font-mono text-xs" title={row.title ?? row.label}>
                    {row.label}
                  </span>
                  {row.noRemote && grouping !== "org" ? <Badge variant="muted">no remote</Badge> : null}
                  {row.missing ? <Badge variant="muted">not on this host</Badge> : null}
                </span>
                {row.sub ? (
                  <span className="block truncate font-mono text-xs text-muted-foreground" title={row.sub}>
                    {row.sub}
                  </span>
                ) : null}
              </TableCell>
              <TableCell className="text-right tabular-nums">{formatCount(row.turns)}</TableCell>
              <TableCell className="text-right tabular-nums" title={formatCount(row.input)}>{formatTokens(row.input)}</TableCell>
              <TableCell className="text-right tabular-nums" title={formatCount(row.output)}>{formatTokens(row.output)}</TableCell>
              <TableCell className="text-right tabular-nums text-muted-foreground" title={formatCount(row.cache)}>{formatTokens(row.cache)}</TableCell>
              <TableCell className="text-right tabular-nums">{formatMoney(row.cost)}</TableCell>
              <TableCell>
                <ShareBar share={totals.cost > 0 ? row.cost / totals.cost : 0} />
              </TableCell>
              <TableCell className="whitespace-nowrap text-xs text-muted-foreground">
                {row.lastUsedAt ? formatDateMs(Date.parse(row.lastUsedAt)) : "-"}
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    );
    if (rows.length > ROW_LIMIT) {
      body = (
        <>
          {body}
          <div className="px-6 pt-2">
            <Button variant="ghost" size="sm" className="h-8 text-xs" onClick={() => setShowAll((v) => !v)}>
              {showAll ? `Show top ${ROW_LIMIT}` : `Show all ${rows.length}`}
            </Button>
          </div>
        </>
      );
    }
  }

  // The notes under the table come late and have no known height, and the status box sits below the card. The box joins only
  // once the answer of the table and the total are both in, so the notes and the box appear in one step and the box never
  // moves after it shows. (The other order, a box that shows first and notes that push it down, moved it 160 px on a phone.)
  const settled = (query.data !== undefined || query.isError) && usageSettled;
  return (
    <>
      <Card className="gap-3">
        <CardHeader>
          <CardTitle className="text-base">{copy.title}</CardTitle>
          <CardDescription>{description}</CardDescription>
          <div className="space-y-1 text-sm tabular-nums" data-testid="projects-totals">
            <Slot
              visible={query.data && range && !query.data.pending ? `Project tabs · ${formatCount(totals.tokens)} tokens · ${formatCount(totals.count)} ${ledger ? "requests" : "turns"} · ${formatMoney(totals.cost)} estimated` : null}
              reserved={["Project tabs · 000,000,000,000 tokens · 0,000,000 requests · $000,000.00 estimated"]}
            />
            <Slot
              visible={usageTotals ? `Overview (also uses model and app filters) · ${formatCount(usageTotals.tokens)} tokens · ${formatCount(usageTotals.messages)} requests / messages · ${formatMoney(usageTotals.costEstimate)} estimated` : null}
              reserved={["Overview (also uses model and app filters) · 000,000,000,000 tokens · 0,000,000 requests / messages · $000,000.00 estimated"]}
            />
          </div>
        </CardHeader>
        <CardContent className="px-0">
          {body}
          {footer}
        </CardContent>
      </Card>
      {settled ? after : null}
    </>
  );
}
