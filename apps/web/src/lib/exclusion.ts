import type { Identity } from "../types/api";

/** The badge of an identity that is left out of selection: a retirement, or one of the reasons a gateway-only login is excluded. */
export interface ExclusionBadge {
  label: string;
  title: string;
}

export function exclusionBadge(identity: Pick<Identity, "retired" | "retiredAt" | "excluded">): ExclusionBadge | undefined {
  switch (identity.excluded) {
    case "pool":
      return { label: "Pool only", title: "Only a swap pool holds this name, so the login takes no gateway app" };
    case "unknown":
      return { label: "No registry", title: "No registry holds this name, so the login is left alone" };
    case "unreadable":
      return { label: "Unreadable", title: "The registries could not be read, so the login is left alone for now" };
    default:
      if (identity.retired || identity.excluded === "retired") return { label: "Retired", title: identity.retiredAt ? `Retired ${identity.retiredAt}` : "Retired" };
      return undefined;
  }
}

/** True for an identity that selection lists must leave out (retired or excluded for any reason). */
export const isLeftOut = (identity: Pick<Identity, "retired" | "excluded">): boolean => identity.retired === true || identity.excluded !== undefined;
