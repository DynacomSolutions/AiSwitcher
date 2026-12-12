import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { ProjectSessionAmounts, ProjectSessionsFilter, ProjectSessionSlice } from "../../../../src/gateway/types.ts";

import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { api } from "@/lib/api";
import { formatCount } from "@/lib/format";
import type { UsageProjectRow } from "@/types/api";

const EMPTY: ProjectSessionAmounts = {
  requests: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0,
  estCostUsd: 0, unpricedRequests: 0,
};

function add(a: ProjectSessionAmounts, b: ProjectSessionAmounts, scale = 1): ProjectSessionAmounts {
  return {
    requests: a.requests + scale * b.requests,
    inputTokens: a.inputTokens + scale * b.inputTokens,
    outputTokens: a.outputTokens + scale * b.outputTokens,
    cacheReadTokens: a.cacheReadTokens + scale * b.cacheReadTokens,
    cacheWriteTokens: a.cacheWriteTokens + scale * b.cacheWriteTokens,
    estCostUsd: a.estCostUsd + scale * b.estCostUsd,
    unpricedRequests: a.unpricedRequests + scale * b.unpricedRequests,
  };
}

function reportTotal(rows: readonly UsageProjectRow[], project: string) {
  return rows.reduce((total, row) => (row.project ?? "") === project
    ? add(total, {
      requests: row.messages, inputTokens: row.input, outputTokens: row.output,
      cacheReadTokens: row.cacheRead, cacheWriteTokens: row.cacheWrite,
      estCostUsd: row.cost, unpricedRequests: row.unpriced ?? 0,
    })
    : total, EMPTY);
}

function hasUsage(amounts: ProjectSessionAmounts) {
  return amounts.requests !== 0 || amounts.inputTokens !== 0 || amounts.outputTokens !== 0 ||
    amounts.cacheReadTokens !== 0 || amounts.cacheWriteTokens !== 0 || amounts.unpricedRequests !== 0 ||
    Math.abs(amounts.estCostUsd) > 1e-8;
}

const formatSpend = new Intl.NumberFormat("en-US", {
  style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 8,
});

function Amounts({ amounts }: { amounts: ProjectSessionAmounts }) {
  const tokens = amounts.inputTokens + amounts.outputTokens + amounts.cacheReadTokens + amounts.cacheWriteTokens;
  return (
    <p className="break-words text-xs tabular-nums text-muted-foreground">
      {formatCount(amounts.requests)} {amounts.requests === 1 ? "request" : "requests"} · {formatCount(tokens)} tokens · {formatSpend.format(amounts.estCostUsd)} est. · {formatCount(amounts.unpricedRequests)} unpriced
      <span className="block">
        {formatCount(amounts.inputTokens)} input · {formatCount(amounts.outputTokens)} output · {formatCount(amounts.cacheReadTokens)} cache read · {formatCount(amounts.cacheWriteTokens)} cache write
      </span>
    </p>
  );
}

function groupSlices(slices: ProjectSessionSlice[]) {
  const groups = new Map<string, ProjectSessionSlice[]>();
  for (const slice of slices) {
    const key = JSON.stringify([slice.provider, slice.client, slice.sessionKey, slice.projectVerified, slice.app, slice.app === null ? slice.identity : null]);
    const existing = groups.get(key);
    if (existing) existing.push(slice);
    else groups.set(key, [slice]);
  }
  return groups;
}

type Filter = Omit<ProjectSessionsFilter, "offset">;

function ProjectSessions({ filter, reportRows }: { filter: Filter; reportRows: readonly UsageProjectRow[] }) {
  const [offset, setOffset] = useState(0);
  const query = useQuery({
    queryKey: ["project-session-slices", filter, offset],
    queryFn: ({ signal }) => api.getProjectSessions({ ...filter, offset }, signal),
    refetchOnWindowFocus: false,
    retry: false,
  });
  const data = query.data;
  if (query.isError) return (
    <div role="alert" className="space-y-2 text-sm">
      <p>{query.error.message}</p>
      <Button variant="outline" size="sm" onClick={() => void query.refetch()}>Try again</Button>
    </div>
  );
  if (!data) return <p role="status" className="text-sm text-muted-foreground">Loading imported session spend…</p>;

  const imported = add(add(data.totals.sessions, data.totals.withoutSession), data.totals.unverifiedProject);
  const ledger = add(imported, data.totals.other);
  const snapshot = reportTotal(reportRows, filter.project);
  const difference = add(snapshot, ledger, -1);

  return (
    <>
      <dl className="grid gap-3 rounded-md border p-3 sm:grid-cols-2">
        {([
          ["Imported total", imported],
          ["Imported with sessions", data.totals.sessions],
          ["Imported without a session ID", data.totals.withoutSession],
          ["Imported with unverified project attribution", data.totals.unverifiedProject],
          ["Other project usage", data.totals.other],
          ["Project report total", snapshot],
        ] as const).map(([label, amounts]) => (
          <div key={label}>
            <dt className="text-sm font-medium">{label}</dt>
            <dd><Amounts amounts={amounts} /></dd>
          </div>
        ))}
        {hasUsage(difference) && (
          <div className="sm:col-span-2">
            <dt className="text-sm font-medium">Project report minus current ledger</dt>
            <dd><Amounts amounts={difference} /></dd>
          </div>
        )}
      </dl>
      {data.slices.length === 0 && <p className="text-sm text-muted-foreground">No imported session slices in this range.</p>}
      <ul className="space-y-3">
        {[...groupSlices(data.slices)].map(([key, slices]) => {
          const first = slices[0]!;
          return (
            <li key={key} className="rounded-md border p-3">
              <p className="break-all font-mono text-xs" title={first.sessionKey}>{first.sessionKey}</p>
              <p className="break-words text-xs text-muted-foreground">
                {[first.provider, first.client !== first.provider ? first.client : "", first.app, first.projectVerified ? "" : "Project attribution unverified"].filter(Boolean).join(" · ")}
              </p>
              {first.accountCount > 1 && (
                <div className="mt-2">
                  <p className="text-sm font-medium">Session total · {formatCount(first.accountCount)} accounts</p>
                  <Amounts amounts={first.sessionTotal} />
                </div>
              )}
              <ul className="mt-2 space-y-2">
                {slices.map((slice) => (
                  <li key={slice.identity} className="border-l pl-3">
                    <p className="break-words text-sm font-medium">{slice.identity || "Unknown account"}</p>
                    <Amounts amounts={slice} />
                  </li>
                ))}
              </ul>
            </li>
          );
        })}
      </ul>
      {(offset > 0 || data.nextOffset !== null) && (
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="outline" disabled={offset === 0} onClick={() => setOffset((value) => Math.max(0, value - 50))}>Previous accounts</Button>
          <Button size="sm" variant="outline" disabled={data.nextOffset === null} onClick={() => setOffset(data.nextOffset ?? 0)}>Next accounts</Button>
        </div>
      )}
    </>
  );
}

export function ProjectSessionsLink({ label, filter, reportRows }: { label: string; filter: Filter; reportRows: readonly UsageProjectRow[] }) {
  return (
    <Dialog>
      <DialogTrigger asChild>
        <button type="button" className="min-w-0 cursor-pointer truncate text-left font-mono text-xs underline decoration-muted-foreground underline-offset-2" title={label}>
          {label}
        </button>
      </DialogTrigger>
      <DialogContent className="grid-rows-[auto_minmax(0,1fr)] overflow-hidden sm:max-w-3xl">
        <DialogHeader className="pr-6">
          <DialogTitle className="break-all">{label}</DialogTitle>
          <DialogDescription>Imported session spend · {filter.from === filter.to ? filter.from : `${filter.from} to ${filter.to}`} · {filter.zone}</DialogDescription>
        </DialogHeader>
        <div className="min-h-0 space-y-4 overflow-y-auto pe-1">
          <ProjectSessions key={JSON.stringify(filter)} filter={filter} reportRows={reportRows} />
        </div>
      </DialogContent>
    </Dialog>
  );
}
