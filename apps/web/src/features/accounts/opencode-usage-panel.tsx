import { useQuery } from "@tanstack/react-query";

import { GeminiUltraAllowance, RefreshButton } from "@/features/accounts/limit-parts";
import { useTicker } from "@/hooks/use-ticker";
import { api } from "@/lib/api";
import type { OpenCodeUsageLimitsResponse } from "@/types/api";

const POLL_MS = 60_000;
const MAX_AGE_MS = POLL_MS + 15_000;

function OpenCodeAllowance({ reading }: { reading: Extract<OpenCodeUsageLimitsResponse, { status: "available" }> }) {
  const now = useTicker();
  const { checkedAt, resetAt } = reading;
  if (now >= Math.min(checkedAt + MAX_AGE_MS, resetAt ?? Infinity)) {
    return <p role="status" className="text-sm text-muted-foreground">Usage reading expired</p>;
  }
  return <GeminiUltraAllowance usage={{ ...reading, capturedAt: checkedAt }} checked />;
}

export function OpenCodeUsagePanel() {
  const query = useQuery({
    queryKey: ["openCodeLocationUsage"],
    queryFn: ({ signal }) => api.getOpenCodeUsageLimits(signal),
    refetchInterval: POLL_MS,
    retry: false,
    gcTime: 0,
  });

  if (!query.data) return null;

  return (
    <section aria-labelledby="opencode-usage-heading" className="max-w-xl space-y-4 rounded-lg border bg-card p-4 md:p-5">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 id="opencode-usage-heading" className="font-semibold">Google AI Ultra</h2>
          <p className="text-xs text-muted-foreground">Active OpenCode location</p>
        </div>
        <RefreshButton label="Refresh OpenCode location usage" onClick={() => void query.refetch()} busy={query.isFetching} text="Refresh" />
      </div>
      {query.data.status === "available" && !query.isError
        ? <OpenCodeAllowance reading={query.data} />
        : <p role="status" className="text-sm text-muted-foreground">Usage unavailable</p>}
    </section>
  );
}
