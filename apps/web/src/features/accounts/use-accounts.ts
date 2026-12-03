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
  /**
   * The pool list has answered (so a pool row cannot show as an account) and at least one source has named an account, or every
   * source has answered. A slow registry read then holds only the registry parts of a card (menu, colour), never the whole list.
   */
  ready: boolean;
  /** Every read has answered (data or error). Then a name in the URL that no account bears is known to be unknown. */
  settled: boolean;
  identitiesError: string | undefined;
  authError: string | undefined;
  autoResetError: string | undefined;
  /** The reset setting has not answered yet. A pool's control is then not known, and its frame holds the last visit's height. */
  autoResetPending: boolean;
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
  // The native usage read (a heavy scan on the server) only fills the token figures of pools. With no pool it is not asked.
  const hasPools = (pools.data?.pools.length ?? 0) > 0 || (settings.data?.configured === true && settings.data.providers.some((p) => p.supported && p.pools.length > 0));
  const usage = useUsageQuery(hasPools);

  const registries = identities.data?.registries;
  const authEntries = auth.data?.entries;
  const limitRows = limits.data?.results;
  const renewalRows = renewals.data?.rows;
  const usageRows = usage.data?.results;
  const autoReset = settings.data?.configured ? settings.data : undefined;
  const limitsState = sectionState(limits);
  const usageState = hasPools ? sectionState(usage) : "ready";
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
    ready: !pools.isPending && (model.accounts.length > 0 || model.pools.length > 0 || (!identities.isPending && !auth.isPending && !limits.isPending)),
    settled: !identities.isPending && !pools.isPending && login !== "loading" && limitsState !== "loading",
    identitiesError: identities.isError && !identities.data ? identities.error.message : undefined,
    authError: auth.isError ? auth.error.message : undefined,
    autoResetError: settings.isError ? settings.error.message : undefined,
    autoResetPending: settings.isPending,
    login,
    limits: limitsState,
    pool: limitsState,
    updatedAt: Math.max(identities.dataUpdatedAt, limits.dataUpdatedAt, auth.dataUpdatedAt),
  };
}
