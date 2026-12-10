import { ArrowLeft } from "lucide-react";
import type * as React from "react";
import { Link, useParams } from "react-router-dom";

import { ToolBadge } from "@/components/badges";
import { EmptyState, ErrorBanner, PageHeader } from "@/components/page-header";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { DataTable, FilterBar, MultiSelect } from "@/components/data";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { usePageFilters } from "@/lib/filter-preferences";
import { useModelsDetailQuery, useModelsIndexQuery } from "@/hooks/queries";
import {
  filterApps,
  filterIndexRows,
  hasModelsFilters,
  listSummary,
  MODELS_PATH,
  MODELS_PROVIDER_LABELS,
  MODELS_PROVIDERS,
  modelsPath,
  MODELS_SCHEMA,
  type ModelsFilters,
  modelsLinkSearch,
  appColumnNotes,
  STAGE_FAILED_LABELS,
  failureCause,
  STAGE_LABELS,
  unavailableNote,
  VERDICT_LABELS,
} from "@/lib/models-check";
import type { ModelsCheckApp, ModelsCheckEntry, ModelsList, ModelsStage } from "@/types/api";

/** Keys that stay out of the saved preferences (a detail filter). */
const MODELS_NO_SAVE = ["app"] as const;

/** `/models` lists every identity and pool. `/models/:id` opens one. The filters live in the query string and replace history. */
export function ModelsPage() {
  const { id } = useParams<{ id: string }>();
  return id ? <ModelsDetail id={id} /> : <ModelsIndex />;
}

const PROVIDER_OPTIONS = MODELS_PROVIDERS.map((p) => ({ value: p, label: MODELS_PROVIDER_LABELS[p] }));

function useFilters() {
  const [filters, update] = usePageFilters("models", MODELS_SCHEMA, { canonical: true, exclude: MODELS_NO_SAVE });
  const set = (patch: Partial<ModelsFilters>) => update(patch);
  const clear = () => update({ provider: [], diff: false, app: [] });
  return { filters, set, clear };
}

function DiffToggle({ checked, onChange }: { checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <label className="flex items-center gap-2 text-sm">
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} className="size-4 accent-current" />
      Only mismatches
    </label>
  );
}

function ModelsFilterBar({ filters, set, clear, children }: { filters: ModelsFilters; set: (p: Partial<ModelsFilters>) => void; clear: () => void; children: React.ReactNode }) {
  const active = filters.provider.length + filters.app.length + (filters.diff ? 1 : 0);
  return (
    <FilterBar activeCount={active} onClear={clear}>
      {children}
      <DiffToggle checked={filters.diff} onChange={(v) => set({ diff: v })} />
    </FilterBar>
  );
}

function ModelsIndex() {
  const query = useModelsIndexQuery();
  const { filters, set, clear } = useFilters();
  const data = query.data;
  const rows = data ? filterIndexRows(data.rows, filters) : [];
  return (
    <div className="space-y-4">
      <PageHeader
        title="Models"
        description="The models each provider offers for a login, against the models each gateway app lists."
        updatedAt={query.dataUpdatedAt || undefined}
      />
      {query.error ? <ErrorBanner message={query.error instanceof Error ? query.error.message : "The model check failed."} /> : null}
      {data && !data.configured ? (
        <EmptyState title="The model check is unavailable" description="This console has no gateway admin address, so it cannot read the app model lists." />
      ) : (
        <>
          <ModelsFilterBar filters={filters} set={set} clear={clear}>
            <MultiSelect label="Provider" options={PROVIDER_OPTIONS} selected={filters.provider} onChange={(v) => set({ provider: v })} allLabel="All providers" />
          </ModelsFilterBar>
          {query.isPending ? (
            <div>
              <DataTable.Skeleton rows={5} columns={5} />
              <p className="mt-3 text-meta text-muted-foreground">Reading the model lists. This can take up to a minute.</p>
            </div>
          ) : !data ? null : rows.length === 0 ? (
            <EmptyState title="Nothing to show" description={hasModelsFilters(filters) ? "No identity or pool matches the filters." : "The gateway lists no identity or pool."} />
          ) : (
            <div className="overflow-x-auto rounded-lg border">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Provider</TableHead>
                    <TableHead>Identity or pool</TableHead>
                    <TableHead>Provider list</TableHead>
                    <TableHead className="text-right">Apps</TableHead>
                    <TableHead className="text-right">Mismatches</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {rows.map((r) => (
                    <TableRow key={r.id}>
                      <TableCell>
                        <ToolBadge tool={r.provider} />
                      </TableCell>
                      <TableCell>
                        <Link className="font-medium underline-offset-4 hover:underline" to={{ pathname: modelsPath(r.id), search: modelsLinkSearch(filters) }}>
                          {r.kind === "pool" ? `${r.provider} pool` : r.name}
                        </Link>
                        {r.kind === "pool" ? <span className="ml-2 text-xs text-muted-foreground">{r.members?.length ?? 0} members</span> : null}
                      </TableCell>
                      <TableCell>
                        {r.upstreamOk ? (
                          <span className="tabular-nums">{r.upstreamCount} models</span>
                        ) : (
                          <div className="space-y-1">
                            <Badge variant="destructive">{STAGE_FAILED_LABELS[r.upstreamFailedStage ?? "upstream"]}</Badge>
                            {r.upstreamFailedStatus !== undefined || r.upstreamFailedDetail ? (
                              <p className="max-w-md text-xs text-muted-foreground" title={failureCause(r)}>
                                {[r.upstreamFailedStatus !== undefined ? `HTTP ${r.upstreamFailedStatus}` : "", r.upstreamFailedDetail ?? ""].filter(Boolean).join(": ")}
                              </p>
                            ) : null}
                          </div>
                        )}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">{r.apps}</TableCell>
                      <TableCell className="text-right">
                        <Badge variant={r.mismatches > 0 ? "warning" : "success"}>{r.mismatches}</Badge>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </>
      )}
    </div>
  );
}

function StageTable({ stages }: { stages: ModelsStage[] }) {
  if (stages.length === 0) return <p className="text-xs text-muted-foreground">No stage ran.</p>;
  return (
    <ol className="space-y-1 text-xs" aria-label="Stages">
      {stages.map((s, i) => (
        <li key={`${s.stage}-${i}`} className="flex flex-wrap items-baseline gap-x-2">
          <Badge variant={s.ok ? "success" : "destructive"}>{STAGE_LABELS[s.stage]}</Badge>
          {s.status !== undefined ? <span className="font-mono tabular-nums">{s.status}</span> : null}
          {s.errorClass ? <span className="font-mono">{s.errorClass}</span> : null}
          {s.count !== undefined ? <span className="tabular-nums">{s.count} {s.count === 1 ? "model" : "models"}</span> : null}
          <span className="min-w-0 text-muted-foreground [overflow-wrap:anywhere]">{s.detail}</span>
        </li>
      ))}
    </ol>
  );
}

/** `unavailable` is set when the list could not be read: the column then says so, and shows no count and no "None". */
function ModelList({ title, models, tone, unavailable }: { title: string; models: string[]; tone?: "missing" | "extra"; unavailable?: string | undefined }) {
  return (
    <div className="min-w-0 space-y-1.5" data-column={title} {...(unavailable ? { "data-unavailable": "true" } : {})}>
      <h4 className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
        {title} <span className="tabular-nums">({unavailable ? "unknown" : models.length})</span>
      </h4>
      {unavailable ? (
        <p className="text-xs text-red-600 dark:text-red-400">{unavailable}</p>
      ) : models.length === 0 ? (
        <p className="text-xs text-muted-foreground">None</p>
      ) : (
        <ul className="space-y-0.5 font-mono text-xs">
          {models.map((m) => (
            <li key={m} className={tone === "missing" ? "text-red-600 dark:text-red-400" : tone === "extra" ? "text-amber-600 dark:text-amber-400" : undefined}>
              {m}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

const verdictVariant = (v: ModelsCheckApp["verdict"]) => (v === "match" ? "success" : v === "revoked" ? "muted" : v === "diff" ? "warning" : "destructive");

function AppCard({ app, upstream }: { app: ModelsCheckApp; upstream: ModelsList }) {
  const notes = appColumnNotes(app, upstream);
  return (
    <Card className="gap-3 py-4" data-app={app.app}>
      <CardHeader className="gap-1">
        <CardTitle className="flex flex-wrap items-center gap-2 text-sm">
          <span className="font-mono">{app.app}</span>
          <Badge variant={verdictVariant(app.verdict)}>{VERDICT_LABELS[app.verdict]}</Badge>
          <Badge variant="outline">{app.target}</Badge>
          <Badge variant="outline">{app.style}</Badge>
          <span className="text-xs font-normal text-muted-foreground">{listSummary(app.list)}</span>
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        {app.state === "revoked" ? (
          <p className="text-xs text-muted-foreground">The app is revoked, so the gateway does not read its list.</p>
        ) : (
          <>
            <StageTable stages={app.list.stages} />
            <div className="grid gap-4 sm:grid-cols-3">
              <ModelList title="Provider" models={upstream.models} unavailable={notes.provider} />
              <ModelList title="Gateway" models={app.list.models} unavailable={notes.gateway} />
              <ModelList title="Missing from gateway" models={app.missing} tone="missing" unavailable={notes.missing} />
            </div>
            {app.extra.length > 0 ? <ModelList title="Extra on gateway" models={app.extra} tone="extra" /> : null}
            {app.verdict === "upstream_error" ? <p className="text-xs text-muted-foreground">The provider list failed, so the two lists cannot be compared.</p> : null}
          </>
        )}
      </CardContent>
    </Card>
  );
}

function ModelsDetail({ id }: { id: string }) {
  const query = useModelsDetailQuery(id);
  const { filters, set, clear } = useFilters();
  const entry: ModelsCheckEntry | undefined = query.data?.entry;
  const apps = entry ? filterApps(entry.apps, filters) : [];
  return (
    <div className="space-y-4">
      <div>
        <Button asChild variant="ghost" size="sm" className="-ml-2">
          <Link to={{ pathname: MODELS_PATH, search: modelsLinkSearch(filters) }}>
            <ArrowLeft aria-hidden className="size-4" /> All identities and pools
          </Link>
        </Button>
      </div>
      <PageHeader
        title={entry ? (entry.kind === "pool" ? `${entry.provider} pool` : entry.name) : "Models"}
        description={entry ? (entry.kind === "pool" ? `The pool of ${entry.members?.length ?? 0} members: ${(entry.members ?? []).join(", ")}` : `Login fingerprint ${entry.fingerprint ?? "not found"}`) : undefined}
        updatedAt={query.dataUpdatedAt || undefined}
      />
      {query.error ? <ErrorBanner message={query.error instanceof Error ? query.error.message : "The model check failed."} /> : null}
      {query.data && !query.data.configured ? (
        <EmptyState title="The model check is unavailable" description="This console has no gateway admin address, so it cannot read the app model lists." />
      ) : null}
      <ModelsFilterBar filters={filters} set={set} clear={clear}>
        <MultiSelect label="App" options={(entry?.apps ?? []).map((a) => ({ value: a.app, label: a.app }))} selected={filters.app} onChange={(v) => set({ app: v })} allLabel="All apps" />
      </ModelsFilterBar>
      {query.isPending ? (
        <div className="space-y-4" aria-hidden>
          <Skeleton className="h-56 w-full" />
          <Skeleton className="h-72 w-full" />
        </div>
      ) : null}
      {entry ? (
        <>
          <Card className="gap-3 py-4">
            <CardHeader className="gap-1">
              <CardTitle className="flex flex-wrap items-center gap-2 text-sm">
                <ToolBadge tool={entry.provider} />
                Provider list
                <Badge variant={entry.upstream.ok ? "success" : "destructive"}>{listSummary(entry.upstream)}</Badge>
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-3">
              <StageTable stages={entry.upstream.stages} />
              <ModelList title="Provider" models={entry.upstream.models} unavailable={unavailableNote(entry.upstream)} />
            </CardContent>
          </Card>
          {entry.apps.length === 0 ? (
            <EmptyState title="No gateway app" description="No gateway app is bound to this login or pool." />
          ) : apps.length === 0 ? (
            <EmptyState title="Nothing to show" description="No app matches the filters." />
          ) : (
            apps.map((a) => <AppCard key={a.app} app={a} upstream={entry.upstream} />)
          )}
        </>
      ) : null}
    </div>
  );
}
