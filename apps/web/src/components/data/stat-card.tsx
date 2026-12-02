import type * as React from "react";

import { Card, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";

export interface StatCardProps {
  label: string;
  value: React.ReactNode;
  sub?: React.ReactNode;
  className?: string;
  children?: React.ReactNode;
}

/** One figure with a label and an optional note. The one stat card of the console. */
export function StatCard({ label, value, sub, className, children }: StatCardProps) {
  return (
    <Card data-slot="stat-card" className={cn("gap-1 py-4 md:py-5", className)}>
      <CardHeader className="px-4 md:px-5">
        <CardDescription>{label}</CardDescription>
        <CardTitle className="text-section tabular-nums break-words [overflow-wrap:anywhere] sm:text-title">{value}</CardTitle>
        {sub ? <p className="text-caption text-muted-foreground [overflow-wrap:anywhere]">{sub}</p> : null}
      </CardHeader>
      {children ? <div className="px-4 md:px-5">{children}</div> : null}
    </Card>
  );
}

/** Same box as the loaded card, so the grid does not move when data arrives. */
function StatCardSkeleton({ className, withSub = true }: { className?: string; withSub?: boolean }) {
  return (
    <Card data-slot="stat-card-skeleton" aria-hidden className={cn("gap-1 py-4 md:py-5", className)}>
      <CardHeader className="px-4 md:px-5">
        <Skeleton className="h-5 w-24" />
        {/* The value line is 16 px (20 px from sm up) with no extra leading, so the skeleton matches it. */}
        <Skeleton className="h-4 w-32 sm:h-5" />
        {withSub ? <Skeleton className="h-4 w-40 max-w-full" /> : null}
      </CardHeader>
    </Card>
  );
}

StatCard.Skeleton = StatCardSkeleton;
