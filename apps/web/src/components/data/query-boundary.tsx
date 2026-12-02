import type * as React from "react";

import { type BoundaryQuery, boundaryState } from "@/lib/data-parts";
import { cn } from "@/lib/utils";

export { boundaryState };



const messageOf = (error: unknown): string => (error instanceof Error ? error.message : "The request failed.");

/**
 * Four fixed states for one region: skeleton (no data yet), data, data with a small
 * "updating" mark (it takes no layout space), and error (the last data stays on screen).
 */
export function QueryBoundary<T>({
  query,
  skeleton,
  children,
  className,
  errorLabel = "This section could not load.",
}: {
  query: BoundaryQuery<T>;
  skeleton: React.ReactNode;
  children: (data: T) => React.ReactNode;
  className?: string;
  errorLabel?: string;
}) {
  const state = boundaryState(query);
  if (state === "skeleton") return <>{skeleton}</>;
  if (state === "error" && query.data === undefined) {
    return (
      <div role="alert" className={cn("rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-secondary", className)}>
        {errorLabel} <span className="text-muted-foreground">{messageOf(query.error)}</span>
      </div>
    );
  }
  const data = query.data as T;
  return (
    <div className={cn("relative", className)} data-state={state}>
      {state === "updating" ? (
        <span
          role="status"
          aria-label="Updating"
          className="pointer-events-none absolute top-0 right-0 z-10 flex items-center gap-1 rounded-full bg-muted/90 px-2 py-0.5 text-caption text-muted-foreground"
        >
          <span className="size-1.5 animate-pulse rounded-full bg-primary" aria-hidden />
          Updating
        </span>
      ) : null}
      {state === "error" ? (
        <div role="alert" className="mb-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-1.5 text-caption">
          Showing the last data. {messageOf(query.error)}
        </div>
      ) : null}
      {children(data)}
    </div>
  );
}
