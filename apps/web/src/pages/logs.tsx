import { useEffect, useMemo, useState } from "react";
import { Navigate, useLocation } from "react-router-dom";

import { useSavedSearchParams } from "@/lib/filter-preferences";

import type { AccountTree } from "@/lib/account-tree";

import { DataTable, FilterBar, IdentityTreeSelect, MultiSelect, useAccountTree } from "@/components/data";
import { ToolBadge } from "@/components/badges";
import { EmptyState, ErrorBanner, PageHeader } from "@/components/page-header";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useResetLogQuery } from "@/hooks/queries";
import { relTime } from "@/lib/format";
import {
  afterView,
  hasLegacyIdentity,
  hasResetLogFilters,
  isCompleteDate,
  isoMs,
  mapLegacyResetLogIdentities,
  needsCanonicalSearch,
  percentText,
  readResetLogFilters,
  RESET_LOG_OUTCOME_LABELS,
  RESET_LOG_OUTCOMES,
  RESET_LOG_PATH,
  RESET_LOG_PROVIDER_LABELS,
  RESET_LOG_PROVIDERS,
  RESET_LOG_TRIGGER_LABELS,
  RESET_LOG_TRIGGERS,
  resetLogScope,
  resetLogSearch,
  windowName,
  withResetLogFilter,
  withResetLogFilters,
  type ResetLogFilterKey,
  type ResetLogFilters,
} from "@/lib/reset-log";
import { formatResetTimes } from "@/lib/reset-time";
import { cn } from "@/lib/utils";
import type { ResetLogRow, ResetLogWindow } from "@/types/api";

const PROVIDER_OPTIONS = RESET_LOG_PROVIDERS.map((value) => ({ value, label: RESET_LOG_PROVIDER_LABELS[value] }));
const TRIGGER_OPTIONS = RESET_LOG_TRIGGERS.map((value) => ({ value, label: RESET_LOG_TRIGGER_LABELS[value] }));
const OUTCOME_OPTIONS = RESET_LOG_OUTCOMES.map((value) => ({ value, label: RESET_LOG_OUTCOME_LABELS[value] }));

/** The tree of the reset log: only the providers that write a log row, and no retired identity. */
function logTree(tree: AccountTree): AccountTree {
  return {
    providers: tree.providers
      .filter((p) => (RESET_LOG_PROVIDERS as readonly string[]).includes(p.provider))
      .map((p) => ({ ...p, retired: [] }))
      .filter((p) => p.pools.length + p.direct.length > 0),
  };
}

/** `/logs` is not a page of its own: it opens the reset log and keeps the query string. */
export function LogsIndexRedirect() {
  const { search } = useLocation();
  return <Navigate to={{ pathname: RESET_LOG_PATH, search }} replace />;
}

function OutcomeBadge({ outcome }: { outcome: string }) {
  const label = (RESET_LOG_OUTCOME_LABELS as Record<string, string | undefined>)[outcome] ?? outcome;
  const variant = outcome === "reset" ? "success" : outcome === "error" ? "destructive" : outcome === "rejected" || outcome === "already_redeemed" ? "warning" : "muted";
  return <Badge variant={variant}>{label}</Badge>;
}

/** The ICT time first and the UK time alongside, with dates, as the Limits page shows reset times. Each zone has its own line. */
function Times({ iso, stacked = false }: { iso: string; stacked?: boolean }) {
  const ms = isoMs(iso);
  if (ms === null) return <>{iso}</>;
  const text = formatResetTimes(ms, { roundUp: false });
  if (!stacked) return <>{text}</>;
  return (
    <span title={text}>
      {text.split(", ").map((zone) => (
        <span key={zone} className="block whitespace-nowrap">
          {zone}
        </span>
      ))}
    </span>
  );
}

function WindowList({ windows, empty }: { windows: ResetLogWindow[]; empty: string }) {
  if (windows.length === 0) return <span className="text-muted-foreground">{empty}</span>;
  return (
    <ul className="space-y-1">
      {windows.map((w) => (
        <li key={w.key} className="min-w-0">
          <span className="font-medium">{windowName(w)}</span> <span className="tabular-nums">{percentText(w.percent)}</span>
          {w.resetsAt ? (
            <span className="block text-xs text-muted-foreground">
              resets <Times iso={w.resetsAt} />
            </span>
          ) : null}
        </li>
      ))}
    </ul>
  );
}

function AfterCell({ row }: { row: ResetLogRow }) {
  const view = afterView(row);
  if (view.kind === "waiting") return <span className="text-muted-foreground">Waiting for next reading</span>;
  if (view.kind === "none") return <span className="text-muted-foreground" title="This attempt did not reset any window, so no later reading is expected.">None expected</span>;
  return (
    <div className="space-y-1">
      <WindowList windows={view.windows} empty="No windows in the reading" />
      {view.at ? <div className="text-xs text-muted-foreground">read {relTime(view.at)}</div> : null}
    </div>
  );
}

/** The cell padding of the table: the log has many columns, so each one is tight. */
const CELL = "px-2 align-top";

function ResetLogTableRow({ row }: { row: ResetLogRow }) {
  return (
    <TableRow data-slot="reset-log-row" data-id={row.id} className="align-top">
      <TableCell className={cn(CELL, "min-w-32 whitespace-normal")}>
        <time dateTime={row.at} className="block text-xs">
          <Times iso={row.at} stacked />
        </time>
        <span className="text-xs text-muted-foreground">{relTime(row.at)}</span>
      </TableCell>
      <TableCell className={cn(CELL, "max-w-36 whitespace-normal")}>
        <div className="flex flex-wrap items-center gap-1">
          <ToolBadge tool={row.provider} />
          <Badge variant={row.trigger === "auto" ? "secondary" : "outline"}>{RESET_LOG_TRIGGER_LABELS[row.trigger] ?? row.trigger}</Badge>
        </div>
        <div className="mt-1 break-words text-xs text-muted-foreground" title={`Actor: ${row.actor}`}>
          {row.actor}
        </div>
      </TableCell>
      <TableCell className={cn(CELL, "min-w-36 max-w-52 whitespace-normal")}>
        <div className="break-words font-medium" title={row.identity}>
          {row.identity}
        </div>
        {row.account ? <div className="break-all text-xs text-muted-foreground">{row.account}</div> : null}
        {row.pool ? <div className="break-words text-xs text-muted-foreground">pool {row.pool}</div> : null}
      </TableCell>
      <TableCell className={cn(CELL, "max-w-28 font-mono text-xs")}>
        {row.grantId ? <span className="block truncate" title={row.grantId}>{row.grantId}</span> : <span className="text-muted-foreground">-</span>}
      </TableCell>
      <TableCell className={cn(CELL, "min-w-44 whitespace-normal")}>
        <WindowList windows={row.before} empty="No windows read" />
      </TableCell>
      <TableCell className={cn(CELL, "min-w-28 max-w-56 whitespace-normal")}>
        <OutcomeBadge outcome={row.outcome} />
        {row.message ? <p className={cn("mt-1 break-words text-xs", row.outcome === "error" ? "text-red-600 dark:text-red-400" : "text-muted-foreground")}>{row.message}</p> : null}
      </TableCell>
      <TableCell className={cn(CELL, "tabular-nums")}>
        {row.resetsLeftAfter !== null ? row.resetsLeftAfter : <span className="text-muted-foreground" title="The provider did not report how many resets are left.">-</span>}
      </TableCell>
      <TableCell className={cn(CELL, "min-w-44 whitespace-normal")}>
        <AfterCell row={row} />
      </TableCell>
    </TableRow>
  );
}

/**
 * A date filter. The address changes only for a whole valid date, or when the field is emptied on purpose.
 * While the user types, a half-written date stays in the field and the address and the query keep the last good value.
 * Leaving the field drops a half-written date.
 */
function DateFilter({ label, value, min, max, onCommit }: { label: string; value: string; min?: string | undefined; max?: string | undefined; onCommit: (value: string) => void }) {
  const [draft, setDraft] = useState<string | null>(null);
  return (
    <label className="flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
      {label} (ICT)
      <Input
        type="date"
        value={draft ?? value}
        min={min}
        max={max}
        aria-label={`${label} date (ICT)`}
        className="h-8 w-36 text-xs"
        onChange={(e) => {
          const next = e.target.value;
          if (isCompleteDate(next) || (next === "" && !e.target.validity.badInput)) {
            setDraft(null);
            onCommit(next);
          } else setDraft(next);
        }}
        onBlur={() => setDraft(null)}
      />
    </label>
  );
}

/** The reset log keys that stick between visits. The From and To dates stay out. */
const RESET_LOG_SAVED_KEYS = ["identity", "pool", "provider", "trigger", "outcome"] as const;

function ResetLog({ filters }: { filters: ResetLogFilters }) {
  const [params, setParams, currentParams] = useSavedSearchParams("logs", RESET_LOG_SAVED_KEYS);
  const { tree: fullTree } = useAccountTree();
  const tree = useMemo(() => (fullTree ? logTree(fullTree) : undefined), [fullTree]);
  // Old links (`?identity=<name>`) become identity tokens once the tree is known, with history replace.
  useEffect(() => {
    const mapped = mapLegacyResetLogIdentities(params, tree);
    if (mapped) setParams(mapped);
  }, [params, setParams, tree]);
  const needsTree = filters.identity.length + filters.pool.length > 0 && tree === undefined;
  const scope = useMemo(() => resetLogScope(filters, tree), [filters, tree]);
  const legacy = hasLegacyIdentity(filters, tree);
  const query = useResetLogQuery(filters, tree, !scope.empty && !needsTree && !legacy);
  // Two edits can land before the next render (From, then To). The render's `params` would hold neither, so the second edit would
  // drop the first. The address bar is updated at once by the history call, so the next query is built from it.
  const setFilter = (key: ResetLogFilterKey, value: string | readonly string[]) => setParams(withResetLogFilter(currentParams(), key, value));

  const rows = useMemo(() => {
    // A disabled query keeps the previous answer: a selection that names no account must show nothing.
    if (scope.empty || legacy) return [];
    const seen = new Map<string, ResetLogRow>();
    // A refetch can move a cursor, so one row can come in two pages: keep the first.
    for (const page of query.data?.pages ?? []) for (const row of page.rows) if (!seen.has(row.id)) seen.set(row.id, row);
    return [...seen.values()];
  }, [query.data, scope.empty, legacy]);
  const filtered = hasResetLogFilters(filters);
  const activeFilters = (filters.identity.length + filters.pool.length > 0 ? 1 : 0) + [filters.provider, filters.trigger, filters.outcome].filter((l) => l.length > 0).length + [filters.from, filters.to].filter(Boolean).length;
  const loading = legacy || (!scope.empty && (query.isPending || needsTree));
  const stale = query.isPlaceholderData;
  const failedFirst = query.isError && !query.data;
  // No gateway admin: the log is unavailable. That is not the same as an empty log.
  const unavailable = query.data?.pages[0]?.configured === false;

  return (
    <div className="space-y-5">
      <PageHeader
        title="Reset log"
        description="Every reset credit that was used, by hand or by the automatic reset, newest first."
        updatedAt={query.dataUpdatedAt}
      />

      <FilterBar activeCount={activeFilters} onClear={() => setParams(new URLSearchParams())}>
        <IdentityTreeSelect
          tree={tree}
          selection={{ identity: filters.identity, pool: filters.pool }}
          onChange={(selection) => setParams(withResetLogFilters(currentParams(), { identity: selection.identity, pool: selection.pool }))}
        />
        <MultiSelect label="Provider" options={PROVIDER_OPTIONS} selected={filters.provider} onChange={(v) => setFilter("provider", v)} allLabel="All providers" />
        <MultiSelect label="Trigger" options={TRIGGER_OPTIONS} selected={filters.trigger} onChange={(v) => setFilter("trigger", v)} allLabel="All triggers" />
        <MultiSelect label="Outcome" options={OUTCOME_OPTIONS} selected={filters.outcome} onChange={(v) => setFilter("outcome", v)} allLabel="All outcomes" />
        <DateFilter label="From" value={filters.from} max={filters.to || undefined} onCommit={(v) => setFilter("from", v)} />
        <DateFilter label="To" value={filters.to} min={filters.from || undefined} onCommit={(v) => setFilter("to", v)} />
      </FilterBar>

      {failedFirst ? <ErrorBanner message={query.error.message} /> : null}
      {query.isError && query.data ? <ErrorBanner message={`The log could not be refreshed. ${query.error.message}`} /> : null}

      {loading ? (
        <DataTable.Skeleton rows={8} columns={8} />
      ) : failedFirst ? null : unavailable ? (
        <EmptyState title="Reset log unavailable: no gateway admin configured" description="The reset log lives in the gateway. Configure a gateway admin for the console to read it." />
      ) : rows.length === 0 ? (
        filtered ? (
          <EmptyState title="No resets match these filters" description="Change or clear the filters to see more of the log." />
        ) : (
          <EmptyState title="No resets logged yet" description="A reset appears here once it is used, by hand or by the automatic reset." />
        )
      ) : (
        <section aria-label="Resets" aria-busy={stale} className="space-y-3">
          <p role="status" className="text-xs text-muted-foreground">
            {rows.length} {rows.length === 1 ? "reset" : "resets"} shown{query.hasNextPage ? ", older resets are available" : ", end of the log"}
          </p>
          <div className={cn("overflow-hidden rounded-xl border", stale && "opacity-60")}>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="px-2">Time</TableHead>
                  <TableHead className="px-2">Provider, trigger, actor</TableHead>
                  <TableHead className="px-2">Identity</TableHead>
                  <TableHead className="px-2">Grant</TableHead>
                  <TableHead className="px-2">Before</TableHead>
                  <TableHead className="px-2">Outcome</TableHead>
                  <TableHead className="w-14 whitespace-normal px-2">Resets left</TableHead>
                  <TableHead className="px-2">After</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {rows.map((row) => (
                  <ResetLogTableRow key={row.id} row={row} />
                ))}
              </TableBody>
            </Table>
          </div>
          {query.hasNextPage ? (
            <div className="flex justify-center">
              <Button variant="outline" size="sm" disabled={query.isFetchingNextPage} onClick={() => void query.fetchNextPage()}>
                {query.isFetchingNextPage ? "Loading..." : "Load more"}
              </Button>
            </div>
          ) : null}
        </section>
      )}
    </div>
  );
}

/** The reset log. The filters live in the query string, written with history replace, so the address alone reproduces the view. */
export function ResetLogPage() {
  const [params] = useSavedSearchParams("logs", RESET_LOG_SAVED_KEYS);
  // An address with an invalid value, an unknown key or another order is rewritten to its canonical form, with history replace.
  if (needsCanonicalSearch(params)) {
    return <Navigate to={{ pathname: RESET_LOG_PATH, search: resetLogSearch(readResetLogFilters(params)).toString() }} replace />;
  }
  return <ResetLog filters={readResetLogFilters(params)} />;
}

export default ResetLogPage;
