import type * as React from "react";

import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { cn } from "@/lib/utils";

export interface DataColumn<R> {
  key: string;
  header: React.ReactNode;
  cell: (row: R) => React.ReactNode;
  /** Right-aligned, tabular figures. */
  numeric?: boolean;
  /** Fixed width class, so a refresh does not move columns. */
  className?: string;
  /** The label in the card form. Defaults to the header. Use `null` to hide it. */
  cardLabel?: React.ReactNode | null;
  /** The column that heads each card. */
  primary?: boolean;
}

/** A table from `md` up and a stack of cards below it. */
export function DataTable<R>({
  columns,
  rows,
  rowKey,
  empty = "Nothing to show.",
  className,
  onRowClick,
}: {
  columns: readonly DataColumn<R>[];
  rows: readonly R[];
  rowKey: (row: R) => string;
  empty?: React.ReactNode;
  className?: string;
  onRowClick?: (row: R) => void;
}) {
  if (rows.length === 0) return <p className="py-6 text-center text-secondary text-muted-foreground">{empty}</p>;
  const primary = columns.find((c) => c.primary) ?? columns[0];
  return (
    <div className={className}>
      <div className="hidden md:block">
        <Table>
          <TableHeader>
            <TableRow>
              {columns.map((c) => (
                <TableHead key={c.key} className={cn(c.numeric && "text-right", c.className)}>{c.header}</TableHead>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((row) => (
              <TableRow key={rowKey(row)} onClick={onRowClick ? () => onRowClick(row) : undefined} className={onRowClick ? "cursor-pointer" : undefined}>
                {columns.map((c) => (
                  <TableCell key={c.key} className={cn(c.numeric && "text-right tabular-nums", c.className)}>{c.cell(row)}</TableCell>
                ))}
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
      <ul className="flex flex-col gap-3 md:hidden">
        {rows.map((row) => (
          <li
            key={rowKey(row)}
            onClick={onRowClick ? () => onRowClick(row) : undefined}
            className="flex flex-col gap-2 rounded-lg border bg-card p-4"
          >
            {primary ? <div className="text-body font-medium">{primary.cell(row)}</div> : null}
            <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-secondary">
              {columns.filter((c) => c !== primary).map((c) => (
                <div key={c.key} className="contents">
                  <dt className="text-muted-foreground">{c.cardLabel === undefined ? c.header : c.cardLabel}</dt>
                  <dd className="text-right tabular-nums [overflow-wrap:anywhere]">{c.cell(row)}</dd>
                </div>
              ))}
            </dl>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Same frame as a loaded table: header row plus `rows` body rows, and the same card form below `md`. */
function DataTableSkeleton({ rows = 5, columns = 4, className }: { rows?: number; columns?: number; className?: string }) {
  return (
    <div aria-hidden data-slot="data-table-skeleton" className={className}>
      <div className="hidden md:block">
        <Table>
          <TableHeader>
            <TableRow>
              {Array.from({ length: columns }, (_, i) => (
                <TableHead key={i}><Skeleton className="h-4 w-20" /></TableHead>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody>
            {Array.from({ length: rows }, (_, r) => (
              <TableRow key={r}>
                {Array.from({ length: columns }, (_, c) => (
                  <TableCell key={c}><Skeleton className="h-4 w-full max-w-32" /></TableCell>
                ))}
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
      <ul className="flex flex-col gap-3 md:hidden">
        {Array.from({ length: rows }, (_, r) => (
          <li key={r} className="flex flex-col gap-2 rounded-lg border bg-card p-4">
            <Skeleton className="h-5 w-32" />
            <Skeleton className="h-4 w-full" />
            <Skeleton className="h-4 w-3/4" />
          </li>
        ))}
      </ul>
    </div>
  );
}

DataTable.Skeleton = DataTableSkeleton;
