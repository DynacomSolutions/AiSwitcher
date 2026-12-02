import { Check, ChevronRight, Minus } from "lucide-react";
import { useRef, useState } from "react";

import { navigateList, PickerSearch, PickerShell } from "@/components/data/picker-shell";
import {
  type AccountTree, type CheckState, checkState, expandSelection, identityToken, identityTokens, poolTokens, providerTokens,
  toggleTokens, type TreeIdentity, type TreePool, type TreeProvider, type TreeSelection,
} from "@/lib/account-tree";
import { cn } from "@/lib/utils";

interface Row {
  key: string;
  level: 1 | 2 | 3;
  label: string;
  tokens: string[];
  /** Present on a node with children. */
  expandable: boolean;
  open: boolean;
}

const matches = (i: TreeIdentity, needle: string): boolean => i.name.toLowerCase().includes(needle) || i.label.toLowerCase().includes(needle);

/** The visible rows of the tree. `flipped` holds keys whose open state differs from the default. A search opens every group. */
export function visibleRows(tree: AccountTree, needle: string, flipped: ReadonlySet<string>): Row[] {
  const rows: Row[] = [];
  const searching = needle !== "";
  const isOpen = (key: string, byDefault: boolean) => (searching ? true : flipped.has(key) ? !byDefault : byDefault);
  const identityRow = (i: TreeIdentity, level: 2 | 3): Row => ({ key: `i:${identityToken(i.provider, i.name)}:${level}`, level, label: i.label, tokens: [identityToken(i.provider, i.name)], expandable: false, open: false });
  for (const p of tree.providers) {
    const pools = p.pools.map((pool) => ({ pool, members: pool.members.filter((m) => !searching || matches(m, needle) || pool.name.toLowerCase().includes(needle)) }))
      .filter((x) => !searching || x.members.length > 0 || x.pool.name.toLowerCase().includes(needle));
    const direct = p.direct.filter((i) => !searching || matches(i, needle));
    const retired = p.retired.filter((i) => !searching || matches(i, needle));
    if (searching && pools.length + direct.length + retired.length === 0) continue;
    const pOpen = isOpen(`p:${p.provider}`, true);
    rows.push({ key: `p:${p.provider}`, level: 1, label: p.provider, tokens: providerTokens(p), expandable: true, open: pOpen });
    if (!pOpen) continue;
    for (const { pool, members } of pools) {
      const open = isOpen(`pool:${p.provider}.${pool.name}`, true);
      rows.push({ key: `pool:${p.provider}.${pool.name}`, level: 2, label: `Pool ${pool.name}`, tokens: poolTokens(pool), expandable: true, open });
      if (open) for (const m of members) rows.push({ ...identityRow(m, 3), key: `pm:${pool.name}:${identityToken(m.provider, m.name)}` });
    }
    if (direct.length > 0) {
      const open = isOpen(`d:${p.provider}`, true);
      rows.push({ key: `d:${p.provider}`, level: 2, label: "Direct", tokens: identityTokens(p.direct), expandable: true, open });
      if (open) for (const i of direct) rows.push(identityRow(i, 3));
    }
    if (retired.length > 0) {
      const open = isOpen(`r:${p.provider}`, false);
      rows.push({ key: `r:${p.provider}`, level: 2, label: "Retired", tokens: identityTokens(p.retired), expandable: true, open });
      if (open) for (const i of retired) rows.push({ ...identityRow(i, 3), key: `ri:${identityToken(i.provider, i.name)}` });
    }
  }
  return rows;
}

/** The trigger text: nothing selected is "All". */
export function treeSummary(tree: AccountTree, selection: TreeSelection): string {
  const count = expandSelection(tree, selection).size;
  if (count === 0) return "All";
  if (selection.pool.length === 1 && selection.identity.length === 0) return `Pool ${selection.pool[0]!.split(".").slice(1).join(".")}`;
  if (count === 1) return [...expandSelection(tree, selection)][0]!.split(".").slice(1).join(".");
  return `${count} identities`;
}

function Box({ state }: { state: CheckState }) {
  return (
    <span className={cn("flex size-4 shrink-0 items-center justify-center rounded border", state === "unchecked" ? "border-input" : "border-primary bg-primary text-primary-foreground")} aria-hidden>
      {state === "checked" ? <Check className="size-3" /> : state === "mixed" ? <Minus className="size-3" /> : null}
    </span>
  );
}

/** A checkbox tree: provider, then pools and "Direct", then identities. A pool tick selects all its members. */
export function IdentityTreeSelect({ tree, selection, onChange, disabled, label = "Identity" }: {
  tree: AccountTree | undefined;
  selection: TreeSelection;
  onChange: (selection: TreeSelection) => void;
  disabled?: boolean;
  label?: string;
}) {
  const [query, setQuery] = useState("");
  const [flipped, setFlipped] = useState<ReadonlySet<string>>(() => new Set());
  const root = useRef<HTMLDivElement>(null);
  const safe: AccountTree = tree ?? { providers: [] };
  const selected = expandSelection(safe, selection);
  const rows = visibleRows(safe, query.trim().toLowerCase(), flipped);
  const flip = (key: string) => setFlipped((cur) => {
    const next = new Set(cur);
    if (!next.delete(key)) next.add(key);
    return next;
  });
  return (
    <PickerShell
      label={label}
      title={`Select ${label.toLowerCase()}`}
      summary={treeSummary(safe, selection)}
      active={selected.size > 0}
      disabled={disabled || tree === undefined}
    >
      <PickerSearch value={query} onChange={setQuery} label={`Search ${label.toLowerCase()}`} onArrowDown={() => root.current?.querySelector<HTMLElement>("[data-nav]")?.focus()} />
      <div
        ref={root}
        role="tree"
        aria-label={label}
        aria-multiselectable="true"
        className="flex min-h-0 flex-col overflow-y-auto"
        onKeyDown={(e) => {
          if (navigateList(e, root.current)) return;
          if (e.key.length === 1 && e.key !== " ") root.current?.parentElement?.querySelector<HTMLElement>("[data-picker-search]")?.focus();
        }}
      >
        {rows.length === 0 ? <p className="p-3 text-secondary text-muted-foreground">No match.</p> : null}
        {rows.map((r) => {
          const state = checkState(r.tokens, selected);
          const toggle = () => onChange(toggleTokens(safe, selection, r.tokens));
          return (
            <div
              key={r.key}
              role="treeitem"
              aria-level={r.level}
              aria-checked={state === "mixed" ? "mixed" : state === "checked"}
              aria-expanded={r.expandable ? r.open : undefined}
              data-nav
              tabIndex={-1}
              onClick={toggle}
              onKeyDown={(e) => {
                if (e.key === " " || e.key === "Enter") {
                  e.preventDefault();
                  toggle();
                } else if (r.expandable && ((e.key === "ArrowRight" && !r.open) || (e.key === "ArrowLeft" && r.open))) {
                  e.preventDefault();
                  flip(r.key);
                }
              }}
              style={{ paddingLeft: `${(r.level - 1) * 16 + 4}px` }}
              className={cn("flex min-h-10 cursor-pointer items-center gap-2 rounded-md pr-2 text-body outline-none hover:bg-accent focus-visible:bg-accent md:min-h-8", r.level === 1 && "font-medium")}
            >
              {r.expandable ? (
                <button
                  type="button"
                  tabIndex={-1}
                  aria-label={r.open ? "Collapse" : "Expand"}
                  onClick={(e) => {
                    e.stopPropagation();
                    flip(r.key);
                  }}
                  className="flex size-6 shrink-0 items-center justify-center rounded text-muted-foreground"
                >
                  <ChevronRight className={cn("size-4 transition-transform", r.open && "rotate-90")} aria-hidden />
                </button>
              ) : <span className="size-6 shrink-0" aria-hidden />}
              <Box state={state} />
              <span className="truncate">{r.label}</span>
            </div>
          );
        })}
      </div>
      {selected.size > 0 ? (
        <button type="button" onClick={() => onChange({ identity: [], pool: [] })} className="min-h-10 self-start rounded-md px-2 text-secondary text-muted-foreground hover:text-foreground md:min-h-8">
          Clear selection
        </button>
      ) : null}
    </PickerShell>
  );
}

export type { TreeIdentity, TreePool, TreeProvider };
