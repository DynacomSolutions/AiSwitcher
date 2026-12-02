import { useMemo } from "react";

import { buildAccountsModel, sectionState, type AccountsModel, type SectionState } from "@/features/accounts/model";
import {
  useAuthQuery, useAuthRefreshQuery, useAutoResetQuery, useIdentitiesQuery, useLimitsQuery, usePoolsUsageQuery, useUsageQuery,
} from "@/hooks/queries";
import type { AutoResetResponse, RegistryDto } from "@/types/api";

export interface AccountsData {
  model: AccountsModel;
  registries: RegistryDto[];
  autoReset: AutoResetResponse | undefined;
  /** The registries and the pool list have answered, so a pool row cannot show as an account. */
  ready: boolean;
  identitiesError: string | undefined;
  login: SectionState;
  limits: SectionState;
  /** The state of the reads that pool figures need. */
  pool: SectionState;
  updatedAt: number;
}

/** The seven reads of the page and their one join. Each read keeps its own state, so a slow one holds only its part of a card. */
export function useAccounts(): AccountsData {
  const identities = useIdentitiesQuery();
  const auth = useAuthQuery();
  const renewals = useAuthRefreshQuery();
  const limits = useLimitsQuery();
  const pools = usePoolsUsageQuery();
  const settings = useAutoResetQuery();
  const usage = useUsageQuery();

  const registries = identities.data?.registries;
  const authEntries = auth.data?.entries;
  const limitRows = limits.data?.results;
  const renewalRows = renewals.data?.rows;
  const usageRows = usage.data?.results;
  const autoReset = settings.data?.configured ? settings.data : undefined;
  const model = useMemo(
    () => buildAccountsModel(registries, authEntries, limitRows, pools.data, autoReset, { renewals: renewalRows, usage: usageRows }),
    [registries, authEntries, limitRows, pools.data, autoReset, renewalRows, usageRows],
  );
  const limitsState = sectionState(limits);
  const usageState = sectionState(usage);
  return {
    model,
    registries: registries ?? [],
    autoReset,
    ready: !identities.isPending && !pools.isPending,
    identitiesError: identities.isError && !identities.data ? identities.error.message : undefined,
    login: sectionState(auth),
    limits: limitsState,
    pool: limitsState === "error" || usageState === "error" ? "error" : limitsState === "loading" || usageState === "loading" ? "loading" : "ready",
    updatedAt: Math.max(identities.dataUpdatedAt, limits.dataUpdatedAt, auth.dataUpdatedAt),
  };
}
