import { Circle } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import type { UseQueryResult } from "@tanstack/react-query";

import { IdentityChip } from "@/components/badges";
import { EmptyState, ErrorBanner } from "@/components/page-header";
import { ProviderLabel } from "@/components/provider-icon";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { RelativeTime } from "@/components/updated-ago";
import { Button } from "@/components/ui/button";
import { useArchiveSessionsQuery } from "@/hooks/queries";
import { shortId } from "@/lib/format";
import { archiveFor, type ArchiveRef, type ArchiveState, transcriptColumnNote } from "@/lib/sessions-view";
import type { GatewaySessionRow, GatewaySessionsResponse } from "@/types/api";

/** The gateway keeps at most this many days of the list the page asks for. */
export const GATEWAY_MAX_DAYS = 30;
const MAX_DAYS = GATEWAY_MAX_DAYS;
/** The server rule text, held until the answer comes, so the description keeps its length and the card below does not move. */
const ACTIVE_RULE = "gateway sessions active in the last 10 min";

/**
 * The rows the skeleton reserves. It matches the table frame: same header, same columns, so the data swaps in place.
 * A later visit in the same tab reserves the row count of the last answer, so the table bottom holds. A first visit cannot know the
 * count. The live ledger answers 10 to 14 rows, and an answer after a skeleton of 20 rows pulled the bottom of the page up by 396 to
 * 440 px (a collapse moves the footer and the sections below, and the reader sees it). So the default is small: a table that grows
 * only moves what is below it, and 8 rows end near or below the fold on a phone and on a 900 px screen. A default under the real
 * count costs growth below the fold; a default over it costs a collapse.
 */
const DEFAULT_SKELETON_ROWS = 8;
const ROWS_KEY = "ais.sessions.gateway-rows";
const MAX_SKELETON_ROWS = 60;

function rememberedRows(): number {
  try {
    const n = Number(window.sessionStorage.getItem(ROWS_KEY));
    return Number.isInteger(n) && n >= 1 ? Math.min(n, MAX_SKELETON_ROWS) : DEFAULT_SKELETON_ROWS;
  } catch {
    return DEFAULT_SKELETON_ROWS;
  }
}

function rememberRows(n: number): void {
  try {
    if (n >= 1) window.sessionStorage.setItem(ROWS_KEY, String(n));
  } catch {
    // A browser without storage keeps the default.
  }
}

/**
 * Column widths in px; the App column takes the rest (`null`). The table is fixed layout, so a column keeps its place from the
 * skeleton to the loaded rows and never takes its width from the text of a row. A cell that is too long is cut with an
 * ellipsis (its title holds the full text), so a row is always one line, `ROW_CLASS` high, in the skeleton and in the data.
 */
const COLUMNS = [
  { head: "State", width: 80 },
  { head: "App", width: null },
  { head: "Provider", width: 112 },
  { head: "Identity", width: 144 },
  { head: "Session", width: 96 },
  { head: "Started", width: 104 },
  { head: "Last request", width: 112 },
  { head: "Requests", width: 136, right: true },
  { head: "Transcript", width: 144 },
] as const;
/** The fixed columns plus the narrowest App column. A narrower box scrolls the table sideways. */
const TABLE_MIN_WIDTH_CLASS = "min-w-[1056px]";
const ROW_CLASS = "h-11";
const CELL_CLASS = "truncate";

function TableFrame({ children }: { children: React.ReactNode }) {
  return (
    <Table className={`table-fixed ${TABLE_MIN_WIDTH_CLASS}`}>
      <colgroup>
        {COLUMNS.map((c) => (
          <col key={c.head} style={c.width === null ? undefined : { width: c.width }} />
        ))}
      </colgroup>
      <TableHeader>
        <TableRow>
          {COLUMNS.map((c) => (
            <TableHead key={c.head} className={"right" in c ? "text-right" : undefined}>{c.head}</TableHead>
          ))}
        </TableRow>
      </TableHeader>
      <TableBody>{children}</TableBody>
    </Table>
  );
}

function SkeletonRows({ rows }: { rows: number }) {
  return (
    <div aria-busy="true" aria-label="Loading agent sessions">
      <TableFrame>
        {Array.from({ length: rows }).map((_, i) => (
          <TableRow key={i} className={`${ROW_CLASS} hover:bg-transparent`}>
            {COLUMNS.map((c) => (
              <TableCell key={c.head}>
                <div className="h-5 animate-pulse rounded bg-muted" />
              </TableCell>
            ))}
          </TableRow>
        ))}
      </TableFrame>
    </div>
  );
}

/**
 * Agent sessions of every node, from the gateway session ledger: active now and finished. The folders of this pod
 * hold no transcript of an agent that runs in another pod, so the ledger is the list. The Transcript column links a row
 * to its copy in the transcript archive when the archive holds one. The ledger does not name a node, the archive does.
 * The query lives in the page, so the filter bar counts the same rows.
 */
export function GatewaySessionsCard({
  query,
  rows,
  days,
  activeOnly,
  onOpenArchive,
}: {
  query: UseQueryResult<GatewaySessionsResponse>;
  /** The rows that pass the page filter. */
  rows: GatewaySessionRow[] | undefined;
  days: number;
  activeOnly: boolean;
  onOpenArchive: (target: ArchiveRef) => void;
}) {
  const data = query.data;
  const [skeletonRows] = useState(rememberedRows);
  const loadedRows = data && data.error === null ? rows?.length : undefined;
  useEffect(() => {
    if (loadedRows !== undefined && loadedRows > 0) rememberRows(loadedRows);
  }, [loadedRows]);
  const archive = useArchiveSessionsQuery("", "", Math.min(days, MAX_DAYS));
  const archiveState: ArchiveState = archive.data
    ? "ready"
    : archive.isError
      ? /not configured/.test(archive.error.message) ? "off" : "failed"
      : "loading";
  const refs = useMemo(() => new Map((rows ?? []).map((s) => [s.sessionId, archiveFor(s.sessionId, s.provider, archive.data?.sessions ?? [])] as const)), [rows, archive.data]);
  const archived = [...refs.values()].filter((r) => r !== null).length;
  const note = transcriptColumnNote(archiveState, archived, rows?.length ?? 0);
  return (
    <Card className="gap-4">
      <CardHeader>
        <CardTitle className="text-base">
          Agent sessions on every node
          {/* Its own line with reserved height, so a count that is short or long never changes how the title wraps. */}
          <span data-slot="session-count" className="block min-h-5 text-sm font-normal text-muted-foreground tabular-nums">
            {rows && data && data.error === null ? `(${rows.length}${data.truncated ? "+" : ""}${data.activeCount ? `, ${rows.filter((r) => r.active).length} active` : ""})` : ""}
          </span>
        </CardTitle>
        <CardDescription>
          From the gateway session ledger, so agents in every pod are listed ({data?.rule ?? ACTIVE_RULE} are active).
          {days > MAX_DAYS ? ` The list reaches back ${MAX_DAYS} days at most.` : ""}
        </CardDescription>
      </CardHeader>
      <CardContent>
        {query.isPending ? (
          <SkeletonRows rows={skeletonRows} />
        ) : !data ? (
          <ErrorBanner message={`The agent sessions are unavailable: ${query.error?.message ?? "the console API did not answer"}.`} />
        ) : data.error !== null ? (
          <ErrorBanner message={`The agent sessions are unavailable: ${data.error}.`} />
        ) : !rows || rows.length === 0 ? (
          <EmptyState
            title="No agent sessions in the gateway ledger"
            description={activeOnly ? "No session sent a request in the active window. Use the toggle to show finished sessions." : `No session sent a request in the last ${data.days} day${data.days === 1 ? "" : "s"} for this filter.`}
          />
        ) : (
          <>
            <TableFrame>
              {rows.map((s) => {
                const ref = refs.get(s.sessionId) ?? null;
                return (
                  <TableRow key={`${s.provider}/${s.sessionId}`} className={ROW_CLASS}>
                    <TableCell className={CELL_CLASS}>
                      <span className="inline-flex items-center gap-1 text-xs">
                        <Circle className={s.active ? "size-2 fill-emerald-500 text-emerald-500" : "size-2 text-muted-foreground"} aria-hidden />
                        {s.active ? "active" : "ended"}
                      </span>
                    </TableCell>
                    <TableCell className={`${CELL_CLASS} font-mono text-xs`} title={s.app || undefined}>{s.app || "-"}</TableCell>
                    <TableCell className={CELL_CLASS}>
                      <ProviderLabel provider={s.provider} />
                    </TableCell>
                    <TableCell className={CELL_CLASS}>
                      <IdentityChip name={s.identity} className="max-w-full shrink" />
                      {s.identities.length > 1 ? <Badge variant="outline" className="ml-1 text-caption">+{s.identities.length - 1}</Badge> : null}
                    </TableCell>
                    <TableCell className={`${CELL_CLASS} font-mono text-xs`} title={s.sessionId}>
                      {shortId(s.sessionId)}
                    </TableCell>
                    <TableCell className={`${CELL_CLASS} text-xs`}>
                      <RelativeTime iso={s.startedAt} />
                    </TableCell>
                    <TableCell className={`${CELL_CLASS} text-xs`}>
                      <RelativeTime iso={s.lastRequestAt} />
                    </TableCell>
                    <TableCell className={`${CELL_CLASS} text-right tabular-nums`} title={s.failedRequests > 0 ? `${s.requests} requests, ${s.failedRequests} failed` : undefined}>
                      {s.requests}
                      {s.failedRequests > 0 ? <span className="text-xs text-muted-foreground"> (+{s.failedRequests} failed)</span> : null}
                    </TableCell>
                    <TableCell className={`${CELL_CLASS} text-xs`}>
                      {ref ? (
                        <Button variant="link" size="sm" className="h-auto p-0 text-xs" onClick={() => onOpenArchive(ref)} title={`Read the archived transcript from node ${ref.node}`}>
                          Read · {ref.node}
                        </Button>
                      ) : (
                        <span className="text-muted-foreground" title={s.transcript.node ? `Held on node ${s.transcript.node}` : undefined}>
                          {s.transcript.node ?? "-"}
                        </span>
                      )}
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableFrame>
            {/* The archive answers after the ledger and its note has no length known in advance. It sits below the table, so it pushes no row. */}
            {note ? <p className="mt-3 text-xs text-muted-foreground" data-slot="transcript-note">{note}</p> : null}
          </>
        )}
        {data && data.error === null && data.truncated ? (
          <p className="mt-2 text-xs text-muted-foreground">The gateway cut its session list. The newest sessions show.</p>
        ) : null}
      </CardContent>
    </Card>
  );
}
