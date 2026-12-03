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
 * The live ledger holds about 20 rows, so the first visit reserves 20. Later visits reserve the row count of the last answer.
 */
const DEFAULT_SKELETON_ROWS = 20;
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

function TableFrame({ children }: { children: React.ReactNode }) {
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead className="w-20">State</TableHead>
          <TableHead>App</TableHead>
          <TableHead className="w-28">Provider</TableHead>
          <TableHead className="w-36">Identity</TableHead>
          <TableHead className="w-28">Session</TableHead>
          <TableHead className="w-28">Started</TableHead>
          <TableHead className="w-28">Last request</TableHead>
          <TableHead className="w-24 text-right">Requests</TableHead>
          <TableHead className="w-40">Transcript</TableHead>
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
          <TableRow key={i}>
            {Array.from({ length: 9 }).map((__, j) => (
              <TableCell key={j}>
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
                  <TableRow key={`${s.provider}/${s.sessionId}`}>
                    <TableCell>
                      <span className="inline-flex items-center gap-1 text-xs">
                        <Circle className={s.active ? "size-2 fill-emerald-500 text-emerald-500" : "size-2 text-muted-foreground"} aria-hidden />
                        {s.active ? "active" : "ended"}
                      </span>
                    </TableCell>
                    <TableCell className="font-mono text-xs">{s.app || "-"}</TableCell>
                    <TableCell>
                      <ProviderLabel provider={s.provider} />
                    </TableCell>
                    <TableCell>
                      <IdentityChip name={s.identity} />
                      {s.identities.length > 1 ? <Badge variant="outline" className="ml-1 text-caption">+{s.identities.length - 1}</Badge> : null}
                    </TableCell>
                    <TableCell className="font-mono text-xs" title={s.sessionId}>
                      {shortId(s.sessionId)}
                    </TableCell>
                    <TableCell className="text-xs">
                      <RelativeTime iso={s.startedAt} />
                    </TableCell>
                    <TableCell className="text-xs">
                      <RelativeTime iso={s.lastRequestAt} />
                    </TableCell>
                    <TableCell className="text-right tabular-nums">
                      {s.requests}
                      {s.failedRequests > 0 ? <span className="text-xs text-muted-foreground"> (+{s.failedRequests} failed)</span> : null}
                    </TableCell>
                    <TableCell className="text-xs">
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
