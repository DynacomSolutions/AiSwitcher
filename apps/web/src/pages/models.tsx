import { ArrowLeft } from "lucide-react";
import { useEffect } from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";

import { ToolBadge } from "@/components/badges";
import { EmptyState, ErrorBanner, PageHeader } from "@/components/page-header";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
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
  needsCanonicalModelsSearch,
  readModelsFilters,
  appColumnNotes,
  STAGE_FAILED_LABELS,
  failureCause,
  STAGE_LABELS,
  unavailableNote,
  VERDICT_LABELS,
  withModelsFilter,
} from "@/lib/models-check";
import type { ModelsCheckApp, ModelsCheckEntry, ModelsList, ModelsStage } from "@/types/api";

// An app may be named "all", so the "no filter" item uses a value that no app name can have.
const ALL = "__all__";

/** `/models` lists every identity and pool. `/models/:id` opens one. The filters live in the query string and replace history. */
export function ModelsPage() {
  const { id } = useParams<{ id: string }>();
  return id ? <ModelsDetail id={id} /> : <ModelsIndex />;
}

function useFilters() {
  const [params, setParams] = useSearchParams();
  const filters = readModelsFilters(params);
  // An old or hand-made address is rewritten once, in place, so that the URL alone gives the view.
  useEffect(() => {
    if (needsCanonicalModelsSearch(params)) setParams(withModelsFilter(params, "diff", filters.diff), { replace: true });
  }, [params, setParams, filters.diff]);
  const set = (key: "provider" | "diff" | "app", value: string | boolean) => setParams(withModelsFilter(params, key, value), { replace: true });
  const clear = () => setParams(new URLSearchParams(), { replace: true });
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
          <div className="flex flex-wrap items-center gap-3">
            <Select value={filters.provider || ALL} onValueChange={(v) => set("provider", v === ALL ? "" : v)}>
              <SelectTrigger className="w-40" aria-label="Provider">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={ALL}>All providers</SelectItem>
                {MODELS_PROVIDERS.map((p) => (
                  <SelectItem key={p} value={p}>
                    {MODELS_PROVIDER_LABELS[p]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <DiffToggle checked={filters.diff} onChange={(v) => set("diff", v)} />
            {hasModelsFilters(filters) ? (
              <Button variant="outline" size="sm" onClick={clear}>
                Clear filters
              </Button>
            ) : null}
          </div>
          {query.isPending ? (
            <p className="text-sm text-muted-foreground">Reading the model lists. This can take up to a minute.</p>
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
                        <Link className="font-medium underline-offset-4 hover:underline" to={{ pathname: modelsPath(r.id), search: filters.diff ? "?diff=1" : "" }}>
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
          <Link to={{ pathname: MODELS_PATH, search: filters.diff ? "?diff=1" : "" }}>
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
      {query.isPending ? <p className="text-sm text-muted-foreground">Reading the model lists.</p> : null}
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
          <div className="flex flex-wrap items-center gap-3">
            <Select value={filters.app || ALL} onValueChange={(v) => set("app", v === ALL ? "" : v)}>
              <SelectTrigger className="w-64" aria-label="App">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={ALL}>All apps</SelectItem>
                {entry.apps.map((a) => (
                  <SelectItem key={a.app} value={a.app}>
                    {a.app}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <DiffToggle checked={filters.diff} onChange={(v) => set("diff", v)} />
            {hasModelsFilters(filters) ? (
              <Button variant="outline" size="sm" onClick={clear}>
                Clear filters
              </Button>
            ) : null}
          </div>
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
