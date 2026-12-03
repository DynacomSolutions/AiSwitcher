import { X } from "lucide-react";
import { useMemo } from "react";
import { useSearchParams } from "react-router-dom";

import { ErrorBanner } from "@/components/page-header";
import { RelativeTime } from "@/components/updated-ago";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { useArchiveSessionsQuery, useArchiveTranscriptQuery } from "@/hooks/queries";
import { formatBytes, formatTokens } from "@/lib/format";
import type { ArchiveNodeProgress, ArchiveSession, Transcript } from "@/types/api";

/** The opened archive transcript is in the URL: `?archive=["node","tool","identity","project","id",generation]`. */
const PARAM = "archive";

type Target = { node: string; tool: string; identity: string; projectKey: string; sessionId: string; generation: number };

function parseTarget(raw: string | null): Target | null {
  if (!raw) return null;
  try {
    const [node, tool, identity, projectKey, sessionId, generation] = JSON.parse(raw) as [string, string, string, string, string, number];
    if ([node, tool, identity, projectKey, sessionId].some((v) => typeof v !== "string" || v === "") || !Number.isInteger(generation)) return null;
    return { node, tool, identity, projectKey, sessionId, generation };
  } catch {
    return null;
  }
}

const targetOf = (s: ArchiveSession): Target => ({ node: s.node, tool: s.tool, identity: s.identity, projectKey: s.projectKey, sessionId: s.sessionId, generation: s.generation });

function NodeProgress({ node }: { node: ArchiveNodeProgress }) {
  const pct = node.filesTotal === 0 ? 100 : Math.floor((node.filesShipped / node.filesTotal) * 100);
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md border px-3 py-2 text-xs">
      <span className="font-medium">{node.node}</span>
      {node.importComplete ? (
        <Badge variant="outline">history in</Badge>
      ) : (
        <Badge variant="secondary" title={`${formatBytes(node.bytesShipped)} of ${formatBytes(node.bytesTotal)}`}>
          {node.importLabel ?? "import"} ({pct}%)
        </Badge>
      )}
      <span className="text-muted-foreground tabular-nums">
        {node.filesShipped}/{node.filesTotal} files
      </span>
      {node.filesDiverged > 0 ? <Badge variant="outline">{node.filesDiverged} rewritten</Badge> : null}
      {node.failures > 0 ? (
        <Badge variant="destructive" title={node.lastError ?? undefined}>
          {node.failures} failure{node.failures === 1 ? "" : "s"}
        </Badge>
      ) : null}
      {node.lastShipAt ? (
        <span className="ml-auto text-muted-foreground">
          last ship <RelativeTime iso={node.lastShipAt} />
        </span>
      ) : null}
    </div>
  );
}

function Viewer({ target, onClose }: { target: Target; onClose: () => void }) {
  const query = useArchiveTranscriptQuery(target, 500);
  const body = query.data;
  const turns = body && "turns" in body.transcript ? (body.transcript as Transcript).turns : null;
  const raw = body && "raw" in body.transcript ? body.transcript.raw : null;
  return (
    <Card>
      <CardHeader className="flex flex-row items-center justify-between gap-2 space-y-0 pb-2">
        <div className="min-w-0 text-sm">
          <span className="font-medium">{target.tool}</span> · {target.identity} · <span className="text-muted-foreground">{target.node}</span>
          <div className="truncate text-xs text-muted-foreground">{target.sessionId}</div>
        </div>
        <Button variant="ghost" size="sm" aria-label="Close transcript" onClick={onClose}>
          <X className="size-4" />
        </Button>
      </CardHeader>
      <CardContent className="space-y-2">
        {query.isLoading ? <div className="h-24 animate-pulse rounded-md bg-muted" /> : null}
        {query.isError ? <ErrorBanner message={query.error.message} /> : null}
        {body?.archive.windowed ? <p className="text-xs text-muted-foreground">Only the newest part of this session is shown ({formatBytes(body.archive.bytes - body.archive.windowStart)} of {formatBytes(body.archive.bytes)}).</p> : null}
        <div className="max-h-[32rem] space-y-2 overflow-y-auto">
          {turns?.map((t, i) => (
            <div key={i} className="rounded-md border px-3 py-2 text-xs">
              <div className="mb-1 flex items-center gap-2 text-muted-foreground">
                <Badge variant="outline">{t.role}</Badge>
                {t.toolName ? <span>{t.toolName}</span> : null}
              </div>
              <pre className="whitespace-pre-wrap break-words font-sans">{t.text || t.argsPreview || ""}</pre>
            </div>
          ))}
          {raw?.map((line, i) => (
            <pre key={i} className="whitespace-pre-wrap break-all rounded-md border px-3 py-2 text-xs">
              {line}
            </pre>
          ))}
        </div>
      </CardContent>
    </Card>
  );
}

/**
 * Archive of every node's agent sessions, read from the Postgres index and the object store (never from a local folder),
 * joined with the gateway ledger. Shows "import x of y files" per node until its history is in.
 */
export function TranscriptArchivePanel({ tool, identity, days, match, cluster = false }: { tool: string; identity: string; days: number; match?: (provider: string, identity: string) => boolean; cluster?: boolean }) {
  const [searchParams, setSearchParams] = useSearchParams();
  const query = useArchiveSessionsQuery(tool, identity, days);
  const open = parseTarget(searchParams.get(PARAM));
  const setOpen = (t: Target | null) => {
    const next = new URLSearchParams(searchParams);
    if (t) next.set(PARAM, JSON.stringify([t.node, t.tool, t.identity, t.projectKey, t.sessionId, t.generation]));
    else next.delete(PARAM);
    setSearchParams(next);
  };
  const rows = useMemo(() => (query.data?.sessions ?? []).filter((s) => !match || match(s.tool, s.identity)), [query.data, match]);

  const notConfigured = query.isError && /not configured/.test(query.error.message);
  // A host install without the archive settings has no archive: the panel says nothing. A cluster console has no other
  // transcript source, so it says what is missing.
  if (notConfigured && !cluster) return null;
  const noShipper = cluster && query.data !== undefined && query.data.nodes.length === 0 && rows.length === 0;
  return (
    <Card>
      <CardHeader className="space-y-2 pb-2">
        <h2 className="text-sm font-semibold">Archive: all nodes, past and live</h2>
        <p className="text-xs text-muted-foreground">Sessions shipped from every agent node to the object store. Cost is an estimate from the gateway ledger.</p>
        <div className="min-h-4 space-y-1">{query.data?.nodes.map((n) => <NodeProgress key={n.node} node={n} />)}</div>
      </CardHeader>
      <CardContent className="space-y-3">
        {query.isError ? <ErrorBanner message={notConfigured ? `This console has no transcript archive yet: ${query.error.message}` : query.error.message} /> : null}
        {open ? <Viewer target={open} onClose={() => setOpen(null)} /> : null}
        {/* While the archive answers, the empty line holds the height of its "no sessions" sentence. */}
        {(query.data && rows.length === 0) || query.isPending ? (
          <p className={cluster ? "min-h-10 text-xs text-muted-foreground md:min-h-4" : "min-h-4 text-xs text-muted-foreground"} data-slot="archive-empty">
            {noShipper ? "No agent node has shipped transcripts yet. The shipper runs in the gateway pods of the agent nodes." : query.data ? "No archived sessions in this window yet." : ""}
          </p>
        ) : null}
        <ul className="divide-y text-xs">
          {rows.map((s) => (
            <li key={`${s.node}/${s.tool}/${s.identity}/${s.projectKey}/${s.sessionId}`}>
              <button type="button" className="flex w-full flex-wrap items-center gap-x-3 gap-y-1 px-1 py-2 text-left hover:bg-muted/50" onClick={() => setOpen(targetOf(s))}>
                <span className="font-medium">{s.tool}</span>
                <span>{s.identity}</span>
                <span className="text-muted-foreground">{s.node}</span>
                <span className="truncate text-muted-foreground">{s.projectKey === "_" ? "" : s.projectKey}</span>
                <span className="font-mono text-muted-foreground">{s.sessionId.slice(0, 8)}</span>
                {s.divergedGenerations > 0 ? <Badge variant="outline">rewritten</Badge> : null}
                <span className="ml-auto flex items-center gap-3 tabular-nums text-muted-foreground">
                  {s.ledger ? (
                    <span title="Estimate from the gateway ledger">
                      {s.ledger.turns} turns · {formatTokens(s.ledger.tokens)} tokens · ~${s.ledger.estCostUsd.toFixed(2)}
                    </span>
                  ) : null}
                  <span>{formatBytes(s.bytes)}</span>
                  {s.lastEventAt ? <RelativeTime iso={s.lastEventAt} /> : null}
                </span>
              </button>
            </li>
          ))}
        </ul>
      </CardContent>
    </Card>
  );
}
