import { Navigate, useLocation } from "react-router-dom";

import { IDENTITIES_PATH, legacyRedirect } from "@/features/accounts/paths";

/** Old links to Limits and Auth open the Identities page. The redirect replaces the history entry, so Back skips the old address. */
export function LegacyRedirect() {
  const { pathname, search } = useLocation();
  return <Navigate to={legacyRedirect(pathname, search) ?? IDENTITIES_PATH} replace />;
}
