import type * as React from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Check, Copy, KeyRound, Search } from "lucide-react";
import { useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { toast } from "sonner";

import { EmptyState, ErrorBanner, PageHeader } from "@/components/page-header";
import { ProviderLabel } from "@/components/provider-icon";
import { RelativeTime } from "@/components/updated-ago";
import { useTicker } from "@/hooks/use-ticker";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { DataTable, FilterBar, MultiSelect, type DataColumn } from "@/components/data";
import {
  GATEWAY_SORTS,
  GATEWAY_SORT_LABELS,
  GATEWAY_STATES,
  GATEWAY_PATH,
  gatewaySchema,
  groupApps,
  keyExpiryText,
  parseConsumerInput,
  providerOptions,
  sortRows,
  targetHref,
  type AppRow,
  type GatewaySort,
} from "@/features/gateway/model";
import { usePageFilters } from "@/lib/filter-preferences";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { qk, useGatewayAppsQuery } from "@/hooks/queries";
import { api } from "@/lib/api";
import { formatTokens } from "@/lib/format";
import type { GatewayAppDto, GatewayAppPatch, GatewayRotateResult } from "@/types/api";

/** Keys that stay out of the saved preferences (a search text). */
const GATEWAY_NO_SAVE = ["q"] as const;

/** A time when the ledger has one. Without one the text says what the source knows: no use in 7 days, or unknown. It never says "never". */
function lastUseCell(lastUsedAt: string | undefined, usage7d: number | null) {
  if (lastUsedAt) return <RelativeTime iso={lastUsedAt} />;
  return <span className="text-muted-foreground">{usage7d === 0 ? "None in 7 days" : "Unknown"}</span>;
}

function usage(value: number | null): string {
  return value === null ? "-" : formatTokens(value);
}

function EditDialog({ app, defaultReserve, onClose }: { app: GatewayAppDto; defaultReserve: number; onClose: () => void }) {
  const qc = useQueryClient();
  const [consumer, setConsumer] = useState("");
  const consumerCheck = parseConsumerInput(consumer, app.consumer);
  const [reserve, setReserve] = useState(app.reservePercent !== undefined ? String(app.reservePercent) : "");
  const [models, setModels] = useState((app.models ?? []).join(", "));
  const [daily, setDaily] = useState(app.dailyTokens !== undefined ? String(app.dailyTokens) : "");
  const mutation = useMutation({
    mutationFn: (patch: GatewayAppPatch) => api.updateGatewayApp(app.name, patch),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.gatewayApps });
      toast.success("Key updated", { description: app.name });
      onClose();
    },
    onError: (error) => toast.error("Update failed", { description: error.message }),
  });
  const submit = () => {
    if (consumerCheck.error) return;
    const list = models
      .split(/[\s,]+/)
      .map((m) => m.trim())
      .filter(Boolean);
    mutation.mutate({
      ...(consumerCheck.value !== undefined ? { consumer: consumerCheck.value } : {}),
      reservePercent: reserve.trim() === "" ? null : Number(reserve),
      models: list.length === 0 ? null : list,
      dailyTokens: daily.trim() === "" ? null : Number(daily.replace(/[_,\s]/g, "")),
    });
  };
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Edit key {app.name}</DialogTitle>
          <DialogDescription>Leave a field empty to use the default (no model limit, no daily cap, reserve {defaultReserve}%).</DialogDescription>
        </DialogHeader>
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
        >
          <div className="space-y-1.5">
            <Label htmlFor="gw-consumer">App (the group this key belongs to)</Label>
            <Input id="gw-consumer" placeholder={`${app.consumer} (current)`} value={consumer} onChange={(e) => setConsumer(e.target.value)} aria-invalid={consumerCheck.error ? true : undefined} />
            <p className={consumerCheck.error ? "text-caption text-destructive" : "text-caption text-muted-foreground"}>
              {consumerCheck.error ?? "An app cannot be cleared, only replaced. Leave empty to keep the current app."}
            </p>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="gw-reserve">Reserve (% of each identity's limit apps may use, 1 to 100)</Label>
            <Input id="gw-reserve" inputMode="numeric" placeholder={`${defaultReserve} (default)`} value={reserve} onChange={(e) => setReserve(e.target.value)} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="gw-models">Models (exact ids, comma separated)</Label>
            <Input id="gw-models" placeholder="any model" value={models} onChange={(e) => setModels(e.target.value)} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="gw-daily">Daily token cap</Label>
            <Input id="gw-daily" inputMode="numeric" placeholder="no cap" value={daily} onChange={(e) => setDaily(e.target.value)} />
          </div>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={mutation.isPending || consumerCheck.error !== undefined}>
              {mutation.isPending ? "Saving..." : "Save"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function ConfirmDialog({
  title,
  description,
  action,
  destructive,
  pending,
  onConfirm,
  onClose,
}: {
  title: string;
  description: React.ReactNode;
  action: string;
  destructive?: boolean;
  pending: boolean;
  onConfirm: () => void;
  onClose: () => void;
}) {
  return (
    <AlertDialog open onOpenChange={(open) => !open && onClose()}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>{description}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction
            className={destructive ? "bg-destructive text-destructive-foreground hover:bg-destructive/90" : undefined}
            disabled={pending}
            onClick={(e) => {
              e.preventDefault();
              onConfirm();
            }}
          >
            {pending ? "Working..." : action}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

function RevokeDialog({ app, onClose }: { app: GatewayAppDto; onClose: () => void }) {
  const qc = useQueryClient();
  const mutation = useMutation({
    mutationFn: () => api.revokeGatewayApp(app.name),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.gatewayApps });
      toast.success("Key revoked", { description: app.name });
      onClose();
    },
    onError: (error) => toast.error("Revoke failed", { description: error.message }),
  });
  return (
    <ConfirmDialog
      title={`Revoke key ${app.name}?`}
      description={
        <>
          Every token of key <span className="font-mono text-xs">{app.name}</span> stops working at once and the app cannot be re-enabled. To
          use it again, add it anew with <span className="font-mono text-xs">ais gateway app add</span>.
        </>
      }
      action="Revoke"
      destructive
      pending={mutation.isPending}
      onConfirm={() => mutation.mutate()}
      onClose={onClose}
    />
  );
}

function RotateDialog({ app, onClose, onRotated }: { app: GatewayAppDto; onClose: () => void; onRotated: (r: GatewayRotateResult) => void }) {
  const qc = useQueryClient();
  const mutation = useMutation({
    mutationFn: () => api.rotateGatewayApp(app.name),
    onSuccess: (result) => {
      void qc.invalidateQueries({ queryKey: qk.gatewayApps });
      onRotated(result);
    },
    onError: (error) => toast.error("Rotate failed", { description: error.message }),
  });
  return (
    <ConfirmDialog
      title={`Rotate the token of key ${app.name}?`}
      description={
        <>
          A new token is minted and written to Secret <span className="font-mono text-xs">ais-gateway-{app.name}</span> in{" "}
          <span className="font-mono text-xs">{app.namespace}</span> and to the console host's secrets file, as{" "}
          <span className="font-mono text-xs">ais gateway app rotate</span> does. Earlier tokens keep working for the overlap window (24 hours by
          default) so pods can restart onto the new Secret.
        </>
      }
      action="Rotate"
      pending={mutation.isPending}
      onConfirm={() => mutation.mutate()}
      onClose={onClose}
    />
  );
}

function NewTokenDialog({ result, onClose }: { result: GatewayRotateResult; onClose: () => void }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(result.token);
      setCopied(true);
    } catch {
      toast.error("Copy failed", { description: "Select the token and copy it by hand." });
    }
  };
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>New token for {result.app}</DialogTitle>
          <DialogDescription>
            Shown once. The gateway stores only a prefix and a hash, so this token cannot be shown again; rotate again if it is lost.
          </DialogDescription>
        </DialogHeader>
        <div className="flex items-center gap-2">
          <Input readOnly value={result.token} className="font-mono text-xs" onFocus={(e) => e.currentTarget.select()} aria-label="New token" />
          <Button type="button" variant="outline" size="icon" onClick={() => void copy()} aria-label="Copy token">
            {copied ? <Check className="size-4" aria-hidden /> : <Copy className="size-4" aria-hidden />}
          </Button>
        </div>
        <div className="space-y-1 text-xs text-muted-foreground">
          <p>
            Base URL: <span className="font-mono">{result.url}</span>
          </p>
          {result.previousTokensExpireAt ? <p>Previous tokens keep working until {new Date(result.previousTokensExpireAt).toLocaleString()}.</p> : null}
          {result.messages.map((line) => (
            <p key={line} className="font-mono">
              {line}
            </p>
          ))}
        </div>
        {result.deliveryError ? <ErrorBanner message={`The token is valid, but delivery was incomplete: ${result.deliveryError}`} /> : null}
        <DialogFooter>
          <Button type="button" onClick={onClose}>
            Done
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

type Pending = { kind: "edit" | "rotate" | "revoke"; app: GatewayAppDto } | null;

type Actions = { onAction: (kind: "edit" | "rotate" | "revoke", app: GatewayAppDto) => void };

/** The expiry of a key. It keeps itself fresh, and shows nothing when the key has no expiry. */
function KeyExpiry({ expiresAt }: { expiresAt: string | undefined }) {
  const now = useTicker(1000);
  const text = keyExpiryText(expiresAt, now);
  return text ? <span className="text-muted-foreground" title={expiresAt}>{text}</span> : null;
}

function TokenList({ app }: { app: GatewayAppDto }) {
  if (app.tokens.length === 0) return <span className="text-meta text-muted-foreground">none</span>;
  return (
    <ul className="space-y-0.5 text-left">
      {app.tokens.map((t) => (
        <li key={t.prefix} className="flex flex-wrap items-center gap-x-1.5 text-caption">
          <KeyRound className="size-3 shrink-0 text-muted-foreground" aria-hidden />
          <span className="font-mono">{t.prefix}…</span>
          {t.createdAt ? <RelativeTime iso={t.createdAt} className="text-muted-foreground" /> : null}
          <KeyExpiry expiresAt={t.expiresAt} />
        </li>
      ))}
    </ul>
  );
}

function TargetLink({ app }: { app: GatewayAppDto }) {
  const link = "underline-offset-2 hover:underline";
  if (app.target.kind === "pin") {
    return (
      <span className="text-meta">
        identity{" "}
        <Link to={targetHref(app)} className={`font-mono ${link}`} onClick={(e) => e.stopPropagation()}>
          {app.target.identity}
        </Link>
      </span>
    );
  }
  return (
    <span className="text-meta">
      pool:{" "}
      <Link to={targetHref(app)} className={`text-muted-foreground ${link}`} onClick={(e) => e.stopPropagation()}>
        all {app.provider} identities
      </Link>
    </span>
  );
}

function keyColumns({ onAction }: Actions): DataColumn<GatewayAppDto>[] {
  return [
    {
      key: "key",
      header: "Key",
      primary: true,
      className: "w-48",
      cell: (a) => (
        <div>
          <div className="font-mono text-meta">{a.name}</div>
          <div className="text-caption text-muted-foreground">
            ns <span className="font-mono">{a.namespace}</span>
            {a.owner ? ` · ${a.owner}` : ""}
          </div>
        </div>
      ),
    },
    { key: "provider", header: "Provider", className: "w-32", cell: (a) => <ProviderLabel provider={a.provider} /> },
    { key: "target", header: "Target", className: "w-56", cell: (a) => <TargetLink app={a} /> },
    { key: "tokens", header: "Tokens", className: "w-52", cell: (a) => <TokenList app={a} /> },
    {
      key: "reserve",
      header: "Reserve",
      numeric: true,
      className: "w-24",
      cell: (a) => (
        <>
          {a.effectiveReservePercent}%{a.reservePercent === undefined ? <span className="text-caption text-muted-foreground"> default</span> : null}
        </>
      ),
    },
    {
      key: "cap",
      header: "Daily cap",
      numeric: true,
      className: "w-24",
      cell: (a) => (a.dailyTokens !== undefined ? formatTokens(a.dailyTokens) : <span className="text-muted-foreground">none</span>),
    },
    { key: "u1", header: "1 day", numeric: true, className: "w-20", cell: (a) => usage(a.usage1d) },
    { key: "u7", header: "7 days", numeric: true, className: "w-20", cell: (a) => usage(a.usage7d) },
    {
      key: "state",
      header: "State",
      className: "w-24",
      cell: (a) => (a.state === "active" ? <Badge variant="success">Active</Badge> : <Badge variant="muted">Revoked</Badge>),
    },
    {
      key: "actions",
      header: <span className="sr-only">Actions</span>,
      cardLabel: null,
      className: "w-56",
      cell: (a) =>
        a.state === "active" ? (
          <div className="flex justify-end gap-1">
            <Button variant="ghost" size="sm" className="min-h-10 text-meta md:min-h-8" onClick={() => onAction("edit", a)}>
              Edit
            </Button>
            <Button variant="ghost" size="sm" className="min-h-10 text-meta md:min-h-8" onClick={() => onAction("rotate", a)}>
              Rotate
            </Button>
            <Button variant="ghost" size="sm" className="min-h-10 text-meta text-destructive md:min-h-8" onClick={() => onAction("revoke", a)}>
              Revoke
            </Button>
          </div>
        ) : null,
    },
  ];
}

const APP_COLUMNS: DataColumn<AppRow>[] = [
  {
    key: "app",
    header: "App",
    primary: true,
    cell: (r) => <span className="font-mono text-body">{r.name}</span>,
  },
  { key: "keys", header: "Keys", numeric: true, className: "w-20", cell: (r) => r.keys.length },
  {
    key: "providers",
    header: "Providers",
    className: "w-56",
    cell: (r) => (
      <div className="flex flex-wrap justify-end gap-x-3 gap-y-1 md:justify-start">
        {r.providers.map((p) => (
          <ProviderLabel key={p} provider={p} />
        ))}
      </div>
    ),
  },
  { key: "u1", header: "1 day", numeric: true, className: "w-24", cell: (r) => usage(r.usage1d) },
  { key: "u7", header: "7 days", numeric: true, className: "w-24", cell: (r) => usage(r.usage7d) },
  {
    key: "last",
    header: "Last use",
    className: "w-32",
    cell: (r) => lastUseCell(r.lastUsedAt, r.usage7d),
  },
];

const STATE_OPTIONS = GATEWAY_STATES.map((value) => ({ value, label: value === "active" ? "Active" : "Revoked" }));

export function GatewayPage() {
  const query = useGatewayAppsQuery();
  const { app: openApp } = useParams<{ app?: string }>();
  const navigate = useNavigate();
  const [search] = useSearchParams();
  const [filters, setFilters] = usePageFilters("gateway", gatewaySchema, { canonical: true, exclude: GATEWAY_NO_SAVE });
  const [pending, setPending] = useState<Pending>(null);
  const [rotated, setRotated] = useState<GatewayRotateResult | null>(null);
  const data = query.data;
  const defaultReserve = data?.defaultReservePercent ?? 100;
  const ready = data !== undefined && data.configured && !data.error && data.apps.length > 0;
  const rows = ready ? sortRows(groupApps(data.apps, data.consumers, filters), filters.sort) : [];
  const open = openApp === undefined ? undefined : rows.find((r) => r.name === openApp);
  const activeCount = (filters.provider.length > 0 ? 1 : 0) + (filters.state.length > 0 ? 1 : 0) + (filters.q.trim() !== "" ? 1 : 0);
  const suffix = search.toString() === "" ? "" : `?${search.toString()}`;
  const toggle = (name: string) => navigate(`${GATEWAY_PATH}${name === openApp ? "" : `/${encodeURIComponent(name)}`}${suffix}`);
  const columns = keyColumns({ onAction: (kind, app) => setPending({ kind, app }) });
  const appColumns: DataColumn<AppRow>[] = [
    {
      ...APP_COLUMNS[0]!,
      cell: (r) => (
        <Link
          to={`${GATEWAY_PATH}${r.name === openApp ? "" : `/${encodeURIComponent(r.name)}`}${suffix}`}
          aria-expanded={r.name === openApp}
          className="font-mono text-body underline-offset-2 hover:underline"
          onClick={(e) => e.stopPropagation()}
        >
          {r.name}
        </Link>
      ),
    },
    ...APP_COLUMNS.slice(1),
  ];

  return (
    <div className="space-y-5">
      <PageHeader
        title="Gateway"
        description="Apps that reach providers through the AIS gateway. Each app has keys: targets, limits, tokens and usage."
        updatedAt={query.dataUpdatedAt}
      />

      <p className="text-meta text-muted-foreground">
        Existing tokens cannot be shown: the gateway keeps only each token's prefix and a hash. Rotate a key to get a new token, shown once.
      </p>

      <FilterBar
        activeCount={activeCount}
        onClear={() => setFilters({ provider: [], state: [], q: "" })}
      >
        <div className="relative w-56 shrink-0">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
          <Input
            aria-label="Search apps and keys"
            placeholder="Search"
            className="h-10 pl-8 md:h-9"
            value={filters.q}
            disabled={!ready}
            onChange={(e) => setFilters({ q: e.target.value })}
          />
        </div>
        <MultiSelect label="Provider" options={ready ? providerOptions(data.apps) : []} selected={filters.provider} onChange={(provider) => setFilters({ provider })} disabled={!ready} />
        <MultiSelect label="State" allLabel="Active" options={STATE_OPTIONS} selected={filters.state} onChange={(state) => setFilters({ state })} disabled={!ready} />
        <Select value={filters.sort} onValueChange={(sort) => setFilters({ sort: sort as GatewaySort })} disabled={!ready}>
          <SelectTrigger className="h-10 w-48 text-meta md:h-8" aria-label="Sort by">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {GATEWAY_SORTS.map((key) => (
              <SelectItem key={key} value={key} className="text-meta">{GATEWAY_SORT_LABELS[key]}</SelectItem>
            ))}
          </SelectContent>
        </Select>
      </FilterBar>

      {query.isLoading ? (
        <DataTable.Skeleton rows={5} columns={APP_COLUMNS.length} />
      ) : query.isError && !data ? (
        <ErrorBanner message={query.error.message} />
      ) : !data?.configured ? (
        <EmptyState
          title="Gateway admin not configured"
          description="Set AIS_GATEWAY_ADMIN_URL and AIS_GATEWAY_ADMIN_TOKEN in the console's ~/.secrets or environment."
        />
      ) : data.error ? (
        <ErrorBanner message={`Gateway apps could not be loaded: ${data.error}`} />
      ) : data.apps.length === 0 ? (
        <EmptyState title="No gateway apps" description="Add one with ais gateway app add <name> --namespace=<ns> --provider=<provider> --pool." />
      ) : (
        <>
          {data.usageError ? <ErrorBanner message={`Usage figures unavailable: ${data.usageError}`} /> : null}
          <div className="text-caption text-muted-foreground tabular-nums">
            {rows.length} apps, {rows.reduce((n, r) => n + r.keys.length, 0)} of {data.apps.length} keys
          </div>
          <Card className="py-0">
            <CardContent className="px-0 md:px-0">
              <DataTable
                columns={appColumns}
                rows={rows}
                rowKey={(r) => r.name}
                onRowClick={(r) => toggle(r.name)}
                empty="No app matches these filters."
              />
            </CardContent>
          </Card>
          {openApp !== undefined && !open ? (
            <ErrorBanner message={`No app "${openApp}" matches the current filters. Clear the filters or pick another app.`} />
          ) : null}
          {open ? (
            <Card>
              <CardHeader>
                <CardTitle className="flex flex-wrap items-center justify-between gap-2 text-base">
                  <span>
                    Keys of <span className="font-mono">{open.name}</span>
                  </span>
                  <Button asChild variant="ghost" size="sm" className="min-h-10 text-meta md:min-h-8">
                    <Link to={`${GATEWAY_PATH}${suffix}`}>Close</Link>
                  </Button>
                </CardTitle>
              </CardHeader>
              <CardContent>
                <DataTable columns={columns} rows={open.keys} rowKey={(k) => k.name} />
              </CardContent>
            </Card>
          ) : null}
        </>
      )}

      {pending?.kind === "edit" ? <EditDialog app={pending.app} defaultReserve={defaultReserve} onClose={() => setPending(null)} /> : null}
      {pending?.kind === "revoke" ? <RevokeDialog app={pending.app} onClose={() => setPending(null)} /> : null}
      {pending?.kind === "rotate" ? (
        <RotateDialog
          app={pending.app}
          onClose={() => setPending(null)}
          onRotated={(r) => {
            setPending(null);
            setRotated(r);
          }}
        />
      ) : null}
      {rotated ? <NewTokenDialog result={rotated} onClose={() => setRotated(null)} /> : null}
    </div>
  );
}

export default GatewayPage;
