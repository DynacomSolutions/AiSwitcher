import type { Identity } from "../../identities/types.ts";
import { loadGatewayLimits, type LoadGatewayLimitsDeps } from "../../identities/gateway-limits-reader.ts";
import type { ToolLimitResult } from "./types.ts";

/**
 * Google One AI Ultra (the gateway provider "gemini") has no wrapper tool and no local registry: its logins live in the
 * gateway, and the gateway reads their quota windows from Google (the Gemini CLI quota call and
 * `retrieveUserQuotaSummary`): the 5-hour limit and, when Google gives one, the monthly limit. So `ais limits` reads this provider from the gateway admin API only (`GET /limits?provider=gemini`).
 *
 * The windows are real readings from Google, never estimates. A failed read is an honest row with its reason, never a zero.
 * With no gateway admin configured there is nothing to read: no row unless `--tool=gemini` asked for it, then one row that says why.
 */

const placeholder = (name: string): Identity => ({ name, label: name, configDir: "" });

const failure = (name: string, error: string): ToolLimitResult => ({
  toolName: "gemini",
  provider: "google",
  identity: placeholder(name),
  windows: [],
  status: "unavailable",
  error,
});

export async function fetchGeminiLimits(identityFilter: string | undefined, explicitTool: boolean, deps: LoadGatewayLimitsDeps = {}): Promise<ToolLimitResult[]> {
  const view = await loadGatewayLimits({ ...deps, provider: "gemini", ...(identityFilter ? { identity: identityFilter } : {}) });
  if (!view.configured) {
    return explicitTool ? [failure(identityFilter ?? "gateway", "the gateway admin is not configured on this machine (AIS_GATEWAY_ADMIN_URL and AIS_GATEWAY_ADMIN_TOKEN), so the Google One AI limits cannot be read")] : [];
  }
  if (view.error) return [failure(identityFilter ?? "gateway", `the Google One AI limits could not be read from the gateway: ${view.error}`)];
  const rows = view.rows.filter((r) => r.toolName === "gemini");
  if (rows.length === 0 && explicitTool) return [failure(identityFilter ?? "gateway", identityFilter ? `the gateway holds no Google One AI login named "${identityFilter}"` : "the gateway holds no Google One AI login")];
  return rows;
}
