import { Circle } from "lucide-react";

import { IdentityChip } from "@/components/badges";
import { EmptyState, ErrorBanner } from "@/components/page-header";
import { ProviderLabel } from "@/components/provider-icon";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { RelativeTime } from "@/components/updated-ago";
import { useGatewaySessionsQuery } from "@/hooks/queries";
import { shortId } from "@/lib/format";
import type { GatewaySessionRow } from "@/types/api";

/** The gateway keeps at most this many days of the list the page asks for. */
const MAX_DAYS = 30;

/**
 * Agent sessions of every node, from the gateway session ledger: active now and finished. The folders of this pod
 * hold no transcript of an agent that runs in another pod, so the ledger is the list. A row opens its chat when
 * the transcript is readable here, and says why when it is not.
 */
export function GatewaySessionsCard({
  provider,
  identity,
  days,
  activeOnly,
  onOpen,
}: {
  provider: string;
  identity: string;
  days: number;
  activeOnly: boolean;
  onOpen: (row: GatewaySessionRow) => void;
}) {
  const query = useGatewaySessionsQuery(provider, identity, Math.min(days, MAX_DAYS), activeOnly);
  const data = query.data;
  return (
    <Card className="gap-4">
      <CardHeader>
        <CardTitle className="text-base">
          Agent sessions on every node{" "}
          <span className="ml-1 align-middle font-normal text-muted-foreground tabular-nums">
            {data && data.total !== null ? `(${data.total}${data.activeCount ? `, ${data.activeCount} active` : ""})` : ""}
          </span>
        </CardTitle>
        <CardDescription>
          From the gateway session ledger, so agents in every pod are listed ({data?.rule ?? "gateway sessions"} are active).
          {days > MAX_DAYS ? ` The list reaches back ${MAX_DAYS} days at most.` : ""}
        </CardDescription>
      </CardHeader>
      <CardContent>
        {query.isLoading && !data ? (
          <div className="h-24 animate-pulse rounded-md bg-muted" />
        ) : !data ? (
          <ErrorBanner message={`The agent sessions are unavailable: ${query.error?.message ?? "the console API did not answer"}.`} />
        ) : data.error !== null ? (
          <ErrorBanner message={`The agent sessions are unavailable: ${data.error}.`} />
        ) : data.sessions.length === 0 ? (
          <EmptyState
            title="No agent sessions in the gateway ledger"
            description={activeOnly ? "No session sent a request in the active window. Use the toggle to show finished sessions." : `No session sent a request in the last ${data.days} day${data.days === 1 ? "" : "s"} for this filter.`}
          />
        ) : (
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
                <TableHead className="w-56">Transcript</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.sessions.map((s) => (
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
                    {s.identities.length > 1 ? <Badge variant="outline" className="ml-1 text-[10px]">+{s.identities.length - 1}</Badge> : null}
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
                    {s.transcript.status === "available" ? (
                      <Button variant="outline" size="sm" className="h-7 text-xs" onClick={() => onOpen(s)}>
                        Open chat
                      </Button>
                    ) : (
                      <span className="text-muted-foreground">{s.transcript.note}</span>
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
        {data && data.error === null && data.truncated ? (
          <p className="mt-2 text-xs text-muted-foreground">The gateway cut its session list. The newest sessions show.</p>
        ) : null}
      </CardContent>
    </Card>
  );
}
