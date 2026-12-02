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
  /** Every read has answered (data or error). Then a name in the URL that no account bears is known to be unknown. */
  settled: boolean;
  identitiesError: string | undefined;
  login: SectionState;
  limits: SectionState;
  /** The state of the limits read, which the pool windows need. */
  pool: SectionState;
  updatedAt: number;
}

const NONE: never[] = [];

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
  const limitsState = sectionState(limits);
  const usageState = sectionState(usage);
  // A failed read counts as "no rows" for the pool figures, as the old pool cards did. Only a pending read holds them.
  // The windows need only the limits: the token figures wait for the usage read on their own.
  const limitsForPools = limitRows ?? (limitsState === "loading" ? undefined : NONE);
  const usageForPools = usageRows ?? (usageState === "loading" ? undefined : NONE);
  const model = useMemo(
    () => buildAccountsModel(registries, authEntries, limitsForPools, pools.data, autoReset, { renewals: renewalRows, usage: usageForPools }),
    [registries, authEntries, limitsForPools, pools.data, autoReset, renewalRows, usageForPools],
  );
  const authState = sectionState(auth);
  const renewalState = sectionState(renewals);
  const login: SectionState = authState === "loading" || renewalState === "loading" ? "loading" : authState === "error" ? "error" : "ready";
  return {
    model,
    registries: registries ?? [],
    autoReset,
    ready: !identities.isPending && !pools.isPending,
    settled: !identities.isPending && !pools.isPending && login !== "loading" && limitsState !== "loading",
    identitiesError: identities.isError && !identities.data ? identities.error.message : undefined,
    login,
    limits: limitsState,
    pool: limitsState,
    updatedAt: Math.max(identities.dataUpdatedAt, limits.dataUpdatedAt, auth.dataUpdatedAt),
  };
}
