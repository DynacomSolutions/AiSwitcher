import { Bot, ChevronDown, ChevronRight, Circle, ListCollapse, ListTree } from "lucide-react";
import { useEffect, useMemo } from "react";
import { useLocation, useNavigate, useParams, useSearchParams } from "react-router-dom";

import { IdentityChip, ToolBadge } from "@/components/badges";
import { GATEWAY_MAX_DAYS, GatewaySessionsCard } from "@/components/gateway-sessions-card";
import { ErrorBanner, PageHeader } from "@/components/page-header";
import { SessionChat } from "@/components/session-chat";
import { TranscriptArchivePanel } from "@/components/transcript-archive";
import { RelativeTime } from "@/components/updated-ago";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardHeader,
} from "@/components/ui/card";
import { FilterBar, IdentityTreeSelect, MultiSelect, useAccountTree } from "@/components/data";
import { Skeleton } from "@/components/ui/skeleton";
import {
  archiveParam, chatSegment, flipAfterSetAll, gatewayCount, isFolded, normaliseSessions, parseChatSegment, SESSION_DAY_OPTIONS, SESSION_DEFAULT_DAYS, type SessionDays, SESSIONS_SCHEMA, serverLists, sessionMatcher, singleServerValue, sourceCountText, windowDisabledReason, type ArchiveRef,
} from "@/lib/sessions-view";
import { expandSelection } from "@/lib/account-tree";
import { usePageFilters } from "@/lib/filter-preferences";
import { useArchiveSessionsQuery, useGatewaySessionsQuery, useIdentitiesQuery, useSessionTreeQuery, useStatusQuery } from "@/hooks/queries";
import { autoIdentityColour } from "@/lib/colour";
import { shortId } from "@/lib/format";
import { cn } from "@/lib/utils";
import type { SessionTreeNode, ToolSessionTree } from "@/types/api";

/** Keys that stay out of the saved preferences (old keys and open rows). */
const SESSIONS_NO_SAVE = ["tool", "show", "flip"] as const;

const DAY_OPTIONS = SESSION_DAY_OPTIONS;

/** One rendered row of the tree: a node plus its attached children. */
interface TreeRow {
  node: SessionTreeNode;
  children: TreeRow[];
}

/** Links parents to children within one (tool, identity) slice. Orphans
 * (parentId set, parent missing, depth 0) intentionally render as roots,
 * matching the server contract. */
function buildTree(nodes: SessionTreeNode[]): TreeRow[] {
  const map = new Map<string, TreeRow>();
  for (const node of nodes) map.set(node.id, { node, children: [] });
  const roots: TreeRow[] = [];
  for (const row of map.values()) {
    const parent = row.node.parentId !== undefined ? map.get(row.node.parentId) : undefined;
    if (row.node.depth > 0 && parent) parent.children.push(row);
    else roots.push(row);
  }
  const byStart = (a: TreeRow, b: TreeRow) => Date.parse(a.node.startedAt) - Date.parse(b.node.startedAt);
  const sortChildren = (rows: TreeRow[]) => {
    rows.sort(byStart);
    for (const row of rows) sortChildren(row.children);
  };
  roots.sort((a, b) => Date.parse(b.node.updatedAt) - Date.parse(a.node.updatedAt));
  sortChildren(roots);
  return roots;
}

function collectRowsWithChildren(rows: TreeRow[], root = true): { row: TreeRow; root: boolean }[] {
  const out: { row: TreeRow; root: boolean }[] = [];
  for (const row of rows) {
    if (row.children.length > 0) out.push({ row, root });
    out.push(...collectRowsWithChildren(row.children, false));
  }
  return out;
}

/** Pulsing live marker for in-progress sessions. */
function LiveDot({ className }: { className?: string }) {
  return (
    <span
      aria-label="In progress"
      title="In progress (file active in the last minute)"
      className={cn("relative inline-flex size-2 shrink-0", className)}
    >
      <Circle aria-hidden className="absolute inset-0 size-2 animate-ping text-emerald-500/70" />
      <Circle aria-hidden className="size-2 fill-emerald-500 text-emerald-500" />
    </span>
  );
}

function TreeNodeRows({
  rows,
  colour,
  collapsed,
  onToggle,
  onOpen,
}: {
  rows: TreeRow[];
  colour: string;
  collapsed: Set<string>;
  onToggle: (id: string) => void;
  onOpen: (node: SessionTreeNode) => void;
}) {
  return (
    <>
      {rows.map((row) => {
        const { node } = row;
        const hasChildren = row.children.length > 0;
        const isCollapsed = collapsed.has(node.id);
        return (
          <div key={node.id}>
            <div
              role="button"
              tabIndex={0}
              aria-label={`Open chat: ${node.title}`}
              onClick={() => onOpen(node)}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  onOpen(node);
                }
              }}
              className="group flex cursor-pointer items-center gap-1.5 rounded-md py-1 pr-2 hover:bg-accent/50 focus-visible:outline-2 focus-visible:outline-ring"
            >
              {hasChildren ? (
                <button
                  type="button"
                  aria-label={isCollapsed ? `Expand ${node.title}` : `Collapse ${node.title}`}
                  aria-expanded={!isCollapsed}
                  onClick={(e) => {
                    e.stopPropagation();
                    onToggle(node.id);
                  }}
                  className="flex size-5 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
                >
                  {isCollapsed ? (
                    <ChevronRight aria-hidden className="size-3.5" />
                  ) : (
                    <ChevronDown aria-hidden className="size-3.5" />
                  )}
                </button>
              ) : (
                <span aria-hidden className="flex size-5 shrink-0 items-center justify-center">
                  <span className="size-1 rounded-full bg-border" />
                </span>
              )}

              {node.inProgress ? <LiveDot /> : null}

              <span className={cn("min-w-0 flex-1 truncate text-sm", node.depth > 0 && "text-[13px] text-foreground/90")}>
                {node.title}
              </span>

              {node.depth > 0 && node.agentName ? (
                <Badge variant="muted" className="gap-1 px-1.5 font-mono text-caption" title={`Spawned agent: ${node.agentName}`}>
                  <Bot aria-hidden className="size-3" />
                  {node.agentName}
                </Badge>
              ) : null}
              {hasChildren && isCollapsed ? (
                <Badge variant="secondary" className="px-1.5 text-caption tabular-nums" title="Collapsed sub-sessions">
                  +{row.children.length}
                </Badge>
              ) : null}

              <span className="hidden shrink-0 items-center gap-2 text-caption text-muted-foreground tabular-nums sm:flex">
                {node.messageCount !== undefined ? <span>{node.messageCount.toLocaleString()} msgs</span> : null}
                <span className="hidden md:inline" title={`Started ${node.startedAt}`}>
                  <span className="hidden font-mono lg:inline">{shortId(node.id)} · </span>
                  started <RelativeInline iso={node.startedAt} />
                </span>
                <span title={`Last activity ${node.updatedAt}`}>
                  active <RelativeInline iso={node.updatedAt} />
                </span>
              </span>
              <span
                aria-hidden
                className="ml-0.5 h-4 w-0.5 shrink-0 rounded-full opacity-0 transition-opacity group-hover:opacity-100"
                style={{ backgroundColor: colour }}
              />
            </div>

            {hasChildren && !isCollapsed ? (
              <div className="ml-2.5 border-l pl-2" style={{ borderColor: `${colour}33` }}>
                <TreeNodeRows
                  rows={row.children}
                  colour={colour}
                  collapsed={collapsed}
                  onToggle={onToggle}
                  onOpen={onOpen}
                />
              </div>
            ) : null}
          </div>
        );
      })}
    </>
  );
}

/** Self-freshing relative timestamp (thin wrapper over RelativeTime). */
function RelativeInline({ iso }: { iso: string }) {
  return <RelativeTime iso={iso} className="whitespace-nowrap" />;
}

/** Rows that start folded: the roots with children, in a big section. Small trees start open. */
const startsFolded = (slice: ToolSessionTree, root: boolean): boolean => slice.nodes.length > 60 && root;

function TreeSection({
  slice,
  colour,
  onOpen,
  flip,
  onFlip,
}: {
  slice: ToolSessionTree;
  colour: string;
  onOpen: (node: SessionTreeNode) => void;
  /** Ids whose fold differs from the default. They live in the URL. */
  flip: ReadonlySet<string>;
  onFlip: (next: (current: string[]) => string[]) => void;
}) {
  const tree = useMemo(() => buildTree(slice.nodes), [slice.nodes]);
  const inProgress = slice.nodes.filter((n) => n.inProgress).length;
  const children = slice.nodes.filter((n) => n.depth > 0).length;
  const withChildren = useMemo(() => collectRowsWithChildren(tree).map(({ row, root }) => ({ id: row.node.id, folded: startsFolded(slice, root) })), [tree, slice]);
  const collapsed = useMemo(() => new Set(withChildren.filter((r) => isFolded(r.id, r.folded, flip)).map((r) => r.id)), [withChildren, flip]);

  const toggle = (id: string) => onFlip((cur) => (cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id]));
  const setAll = (fold: boolean) => onFlip((cur) => flipAfterSetAll(cur, withChildren, fold));

  return (
    <Card className="gap-3 py-4" style={{ borderLeft: `3px solid ${colour}` }}>
      <CardHeader>
        <div className="flex flex-wrap items-center gap-2">
          <ToolBadge tool={slice.tool} />
          <IdentityChip name={slice.identity} colour={colour} />
          <Badge variant="secondary" className="tabular-nums">
            {slice.nodes.length - children} session{slice.nodes.length - children === 1 ? "" : "s"}
            {children > 0 ? `, ${children} agent${children === 1 ? "" : "s"}` : ""}
          </Badge>
          {inProgress > 0 ? (
            <Badge variant="success" className="gap-1 tabular-nums">
              <LiveDot />
              {inProgress} live
            </Badge>
          ) : null}
          {slice.unavailable ? (
            <Badge variant="muted">Tree unavailable</Badge>
          ) : null}
          <div className="ml-auto flex items-center gap-1">
            <Button variant="ghost" size="icon-sm" aria-label="Expand all" onClick={() => setAll(false)}>
              <ListTree aria-hidden />
            </Button>
            <Button variant="ghost" size="icon-sm" aria-label="Collapse all" onClick={() => setAll(true)}>
              <ListCollapse aria-hidden />
            </Button>
          </div>
        </div>
        {slice.error ? (
          <p className="text-xs text-muted-foreground">Read error: {slice.error}</p>
        ) : null}
      </CardHeader>
      <CardContent>
        {slice.unavailable ? (
          <p className="rounded-lg border border-dashed px-3 py-4 text-center text-xs text-muted-foreground">
            {slice.unavailable}
          </p>
        ) : tree.length === 0 ? (
          <p className="rounded-lg border border-dashed px-3 py-4 text-center text-xs text-muted-foreground">
            No sessions in this window.
          </p>
        ) : (
          <TreeNodeRows
            rows={tree}
            colour={colour}
            collapsed={collapsed}
            onToggle={toggle}
            onOpen={onOpen}
          />
        )}
      </CardContent>
    </Card>
  );
}

const pickDays = (raw: string | undefined): SessionDays => DAY_OPTIONS.find((d) => String(d) === raw) ?? SESSION_DEFAULT_DAYS;

const PROVIDER_FILTER_LABEL = "Provider";

export function SessionsPage() {
  const { chat: chatParam } = useParams<{ chat?: string }>();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const routeLocation = useLocation();
  const [raw, update] = usePageFilters("sessions", SESSIONS_SCHEMA, { canonical: true, exclude: SESSIONS_NO_SAVE });
  const state = useMemo(() => normaliseSessions(raw), [raw]);
  const { tree: accounts } = useAccountTree();

  // An old address (`?tool=`, `?show=all`, `?chat=`) is rewritten once, in place.
  const oldChat = searchParams.get("chat");
  const needsRewrite = raw.tool.length > 0 || raw.show !== "" || oldChat !== null;
  useEffect(() => {
    if (!needsRewrite) return;
    const next = new URLSearchParams(searchParams);
    next.delete("chat");
    next.delete("tool");
    next.delete("show");
    if (state.provider.length > 0) next.set("provider", state.provider.join(","));
    if (state.view === "all") next.set("view", "all");
    const target = parseChatSegment(oldChat);
    const path = target ? `/sessions/${chatSegment(target.tool, target.identity, target.id)}` : "/sessions";
    const search = next.toString();
    navigate({ pathname: path, search: search ? `?${search}` : "" }, { replace: true });
  }, [needsRewrite, navigate, searchParams, state.provider, state.view, oldChat]);

  const showAll = state.view === "all";
  const days = state.days;
  const chat = parseChatSegment(chatParam);
  const match = useMemo(() => sessionMatcher(state, accounts), [state, accounts]);
  const filtering = state.provider.length + state.identity.length + state.pool.length > 0;

  // The server reads take one provider and one identity name. With several chosen, read all and filter here.
  const picked = useMemo(() => {
    const out = new Set(state.identity);
    if (accounts) for (const t of expandSelection(accounts, { identity: [], pool: state.pool })) out.add(t);
    return [...out];
  }, [state.identity, state.pool, accounts]);
  const tokenProviders = new Set(picked.filter((t) => t.includes(".")).map((t) => t.slice(0, t.indexOf("."))));
  const tool = singleServerValue(state.provider.length > 0 ? state.provider : [...tokenProviders]);
  const identity = picked.length === 1 ? picked[0]!.slice(picked[0]!.indexOf(".") + 1) : "";

  // A cluster console has no transcript files: it shows the gateway table and the archive, and reads no host tree.
  // The status says which one this is. A status that fails leaves the host sections on.
  const status = useStatusQuery();
  const cluster = status.data?.sessionsSource === "store";
  const treeQuery = useSessionTreeQuery(tool, identity, days, !showAll, status.isSuccess ? !cluster : status.isError);
  // The gateway read takes comma lists, so a choice of several providers or accounts is filtered on the server. A pool
  // tick needs the account tree to name its members: the read waits for it.
  const lists = serverLists(state.provider, picked);
  const gatewayQuery = useGatewaySessionsQuery(lists.provider, lists.identity, Math.min(days, GATEWAY_MAX_DAYS), !showAll, state.pool.length === 0 || accounts !== undefined);
  const gatewayRows = useMemo(() => gatewayQuery.data?.sessions.filter((s) => match(s.provider, s.identity)), [gatewayQuery.data, match]);
  // The sections below the table join the page once the table has its final height. The skeleton cannot know how many rows
  // the ledger holds, and the archive note under the table cannot know its length. Both would push these sections down by
  // their difference when the answers come. The queries still run (the sections stay mounted, only hidden), and the card reads
  // the same archive query, so a section shows the moment it joins.
  const archiveWatch = useArchiveSessionsQuery("", "", Math.min(days, GATEWAY_MAX_DAYS));
  const tableSettled = (!gatewayQuery.isPending || gatewayQuery.fetchStatus === "idle") && !archiveWatch.isPending;
  const identitiesQuery = useIdentitiesQuery();

  const openArchive = (target: ArchiveRef) => {
    const next = new URLSearchParams(searchParams);
    next.set("archive", archiveParam(target));
    navigate({ pathname: routeLocation.pathname, search: `?${next.toString()}` });
    requestAnimationFrame(() => document.getElementById("transcript-archive")?.scrollIntoView({ block: "start" }));
  };
  const openChat = (node: SessionTreeNode) => navigate({ pathname: `/sessions/${chatSegment(node.tool, node.identity, node.id)}`, search: searchParams.toString() ? `?${searchParams.toString()}` : "" });
  const closeChat = () => navigate({ pathname: "/sessions", search: searchParams.toString() ? `?${searchParams.toString()}` : "" });
  const flip = useMemo(() => new Set(state.flip), [state.flip]);
  const onFlip = (next: (current: string[]) => string[]) => update((cur) => ({ flip: next(cur.flip) }));

  const slices = useMemo(() => (treeQuery.data?.tools ?? []).filter((x) => match(x.tool, x.identity)), [treeQuery.data, match]);
  // An identity with no local transcript in the window gets no card (a pod has dozens): one line counts them.
  const quiet = slices.filter((x) => x.nodes.length === 0 && !x.unavailable && !x.error).length;
  const visible = useMemo(
    () =>
      slices.filter((x) => x.nodes.length > 0 || x.unavailable || x.error).sort((a, b) => {
        const aLive = a.nodes.some((n) => n.inProgress) ? 1 : 0;
        const bLive = b.nodes.some((n) => n.inProgress) ? 1 : 0;
        if (aLive !== bLive) return bLive - aLive;
        const aLast = a.nodes.reduce((max, n) => Math.max(max, Date.parse(n.updatedAt)), 0);
        const bLast = b.nodes.reduce((max, n) => Math.max(max, Date.parse(n.updatedAt)), 0);
        return bLast - aLast;
      }),
    [slices],
  );

  const effectiveColours = identitiesQuery.data?.registries ?? [];
  const colourFor = (t: string, name: string): string => {
    for (const registry of effectiveColours) {
      if (registry.toolName !== t) continue;
      const hit = registry.identities.find((i) => i.name === name);
      if (hit?.effectiveColour) return hit.effectiveColour;
    }
    return autoIdentityColour(t, name);
  };

  const toolOptions = useMemo(() => {
    const names = new Set<string>();
    for (const registry of effectiveColours) names.add(registry.toolName);
    for (const slice of slices) names.add(slice.tool);
    return [...names].sort();
  }, [effectiveColours, slices]);

  const treeSessions = slices.reduce((sum, s) => sum + s.nodes.filter((n) => n.depth === 0).length, 0);
  const treeLive = slices.reduce((sum, s) => sum + s.nodes.filter((n) => n.inProgress).length, 0);
  const gatewaySource = gatewayCount(gatewayRows, gatewayQuery.data?.truncated === true, gatewayQuery.data?.error != null || (gatewayQuery.isError && !gatewayQuery.data));
  const localSource = cluster
    ? { loaded: false, total: 0, live: 0 }
    : treeQuery.data
      ? { loaded: true, total: treeSessions, live: treeLive }
      : { loaded: treeQuery.isError, failed: true, total: 0, live: 0 };
  const windowReason = windowDisabledReason(state.view);

  return (
    <div className="space-y-5">
      <PageHeader
        title="Sessions"
        description="Agent sessions of every node from the gateway, then the archive of their transcripts. A host console adds the session trees of its own transcripts. Click a session to read its chat."
        updatedAt={gatewayQuery.dataUpdatedAt || treeQuery.dataUpdatedAt}
        reserveUpdated
      />

      <FilterBar
        activeCount={state.provider.length + state.identity.length + state.pool.length + (showAll ? 1 : 0) + (days !== SESSION_DEFAULT_DAYS ? 1 : 0)}
        onClear={() => update({ provider: [], tool: [], identity: [], pool: [], view: "active", show: "", days: SESSION_DEFAULT_DAYS })}
      >
        <MultiSelect label={PROVIDER_FILTER_LABEL} options={toolOptions.map((n) => ({ value: n, label: n }))} selected={state.provider} onChange={(v) => update({ provider: v, tool: [] })} allLabel="All providers" />
        <IdentityTreeSelect tree={accounts} selection={{ identity: state.identity, pool: state.pool }} onChange={(sel) => update({ identity: sel.identity, pool: sel.pool })} />
        <Button
          variant={showAll ? "outline" : "default"}
          size="sm"
          className="h-10 text-meta md:h-9"
          aria-pressed={!showAll}
          onClick={() => update({ view: showAll ? "active" : "all", show: "" })}
        >
          {showAll ? "Show active only" : "Active only"}
        </Button>
        <span title={windowReason ?? undefined} data-window-reason={windowReason ? "inactive" : "active"}>
          <MultiSelect
            label="Window"
            options={DAY_OPTIONS.map((d) => ({ value: String(d), label: `Last ${d} day${d === 1 ? "" : "s"}` }))}
            selected={days === SESSION_DEFAULT_DAYS ? [] : [String(days)]}
            onChange={(v) => update({ days: pickDays(v[v.length - 1]) })}
            disabled={windowReason !== null}
            allLabel={windowReason ? "Not used" : `Last ${SESSION_DEFAULT_DAYS} days`}
          />
        </span>
      </FilterBar>
      {/* Its own line, wrapping, with reserved height: readable in full on a phone and no shift when it fills. */}
      <p data-slot="source-count" className="-mt-3 min-h-10 text-meta text-muted-foreground tabular-nums md:min-h-5" aria-live="polite">
        {sourceCountText(gatewaySource, localSource)}
      </p>

      <GatewaySessionsCard query={gatewayQuery} rows={gatewayRows} days={days} activeOnly={!showAll} onOpenArchive={openArchive} />

      <div id="transcript-archive" hidden={!tableSettled} data-settled={tableSettled ? "true" : "false"}>
        <TranscriptArchivePanel tool={tool} identity={identity} days={days} match={filtering ? match : undefined} cluster={cluster} />
      </div>

      {cluster ? null : <section aria-labelledby="local-trees" className="space-y-3" hidden={!tableSettled}>
        <h2 id="local-trees" className="text-sm font-medium text-muted-foreground">Session trees on this node (local transcripts)</h2>
        {treeQuery.isPending ? (
          <Skeleton className="h-14 w-full rounded-xl" aria-busy="true" />
        ) : treeQuery.isError && !treeQuery.data ? (
          <ErrorBanner message={treeQuery.error.message} />
        ) : (
          <>
            {visible.length === 0 ? (
              <p className="flex min-h-14 items-center rounded-xl border border-dashed px-4 text-xs text-muted-foreground">
                {showAll
                  ? `No local transcripts in the last ${days} day${days === 1 ? "" : "s"} for this filter.`
                  : "No local transcripts changed in the last 15 minutes. Agents that run in pods are listed above."}
              </p>
            ) : (
              <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
                {visible.map((slice) => (
                  <TreeSection
                    key={`${slice.tool}/${slice.identity}`}
                    slice={slice}
                    colour={colourFor(slice.tool, slice.identity)}
                    onOpen={openChat}
                    flip={flip}
                    onFlip={onFlip}
                  />
                ))}
              </div>
            )}
            {quiet > 0 && visible.length > 0 ? (
              <p className="text-xs text-muted-foreground">
                {quiet} other identit{quiet === 1 ? "y has" : "ies have"} no local transcript in this window.
              </p>
            ) : null}
          </>
        )}
      </section>}

      {chat ? (
        <SessionChat
          target={chat}
          colour={colourFor(chat.tool, chat.identity)}
          onClose={closeChat}
        />
      ) : null}
    </div>
  );
}

export default SessionsPage;
