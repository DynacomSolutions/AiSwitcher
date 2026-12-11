import { ApiError } from "@/lib/api";
import type { GeminiRoute, LoginFlow, LoginFlowsResponse, LoginStartResult } from "@/types/api";

export interface LoginStarter {
  startLogin: (tool: string, identity: string, route?: GeminiRoute) => Promise<LoginStartResult>;
  getLoginFlows: () => Promise<LoginFlowsResponse>;
}

/** The active flow of one account in a flow list: no `endedAt`, same tool and identity. */
export function findActiveFlow(flows: readonly LoginFlow[] | undefined, tool: string, identity: string): LoginFlow | undefined {
  return flows?.find((flow) => !flow.endedAt && flow.toolName === tool && flow.identity === identity);
}

/**
 * Starts a login. When the server answers 409 because a flow for this account already runs (for example after a page
 * refresh), it fetches the flows and answers the running one so the caller can resume it. Any other error is thrown.
 */
export async function startOrResumeLogin(client: LoginStarter, tool: string, identity: string, route?: GeminiRoute): Promise<LoginStartResult> {
  try {
    return await client.startLogin(tool, identity, route);
  } catch (error) {
    if (error instanceof ApiError && error.status === 409 && error.flowId) {
      const flows = await client.getLoginFlows().catch(() => null);
      const running = flows?.flows.find((flow) => flow.flowId === error.flowId && !flow.endedAt);
      if (running) return { kind: "managed", flow: running };
    }
    throw error;
  }
}
