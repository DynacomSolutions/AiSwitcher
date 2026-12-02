import { useMemo } from "react";

import { useIdentitiesQuery, usePoolsUsageQuery } from "@/hooks/queries";
import { type AccountTree, buildAccountTree } from "@/lib/account-tree";

/** The provider > pool > identity tree for every filter. `undefined` while the registries load. */
export function useAccountTree(): { tree: AccountTree | undefined; isPending: boolean; isError: boolean } {
  const identities = useIdentitiesQuery();
  const pools = usePoolsUsageQuery();
  const registries = identities.data?.registries;
  const poolList = pools.data?.pools;
  const tree = useMemo(() => (registries ? buildAccountTree(registries, poolList ?? []) : undefined), [registries, poolList]);
  return { tree, isPending: identities.isPending, isError: identities.isError };
}
