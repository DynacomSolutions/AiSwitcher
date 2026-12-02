import { createContext, useContext, type ReactNode } from "react";
import { toast } from "sonner";

import { useRefreshLimits, type LimitsRefreshTarget } from "@/hooks/queries";

interface RefreshApi {
  /** Reads the provider again for each target and toasts the failures. */
  run: (targets: LimitsRefreshTarget[]) => void;
  isRefreshing: (tool: string, identity: string) => boolean;
  anyRefreshing: boolean;
}

const RefreshContext = createContext<RefreshApi | null>(null);

/**
 * One refresh state for the whole page, so a section button and a card button share their spinners.
 * Each call has its own state: a card spins until every call that covers it ends, and each call reports its own failures.
 */
export function RefreshProvider({ children }: { children: (api: RefreshApi) => ReactNode }) {
  const { refresh, isRefreshing, anyRefreshing } = useRefreshLimits();
  const run = (targets: LimitsRefreshTarget[]) => {
    refresh(targets).then(
      ({ failures }) => {
        if (failures.length > 0) toast.error("Refresh failed", { description: failures.map((f) => `${f.target.identity ?? f.target.tool}: ${f.message}`).join("; ") });
      },
      (error: unknown) => toast.error("Refresh failed", { description: error instanceof Error ? error.message : String(error) }),
    );
  };
  const api: RefreshApi = { run, isRefreshing, anyRefreshing };
  return <RefreshContext.Provider value={api}>{children(api)}</RefreshContext.Provider>;
}

export function useAccountRefresh(): RefreshApi {
  const api = useContext(RefreshContext);
  if (!api) throw new Error("useAccountRefresh needs a RefreshProvider");
  return api;
}
