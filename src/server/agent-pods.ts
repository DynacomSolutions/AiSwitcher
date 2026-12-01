import { readFileSync } from "node:fs";
import { inClusterKube, reasonCode } from "../gateway/chat/kube-http.ts";

/**
 * The running agent pods of the cluster, read as METADATA only. The gateway ledgers (`gateway-agents.ts`) list only agents that
 * sent a request in the last 10 minutes. An agent that waits for its owner sends none, but its pod still runs and holds a seat.
 * So the console also lists the pods and counts each running pod as one agent (see `mergeAgentPods`).
 *
 * The read asks the Kubernetes API for a `PartialObjectMetadataList`: the answer holds no spec, no env and no status. Only the
 * labels and annotations below are read, and no other field leaves this module. The server filters on the label and on
 * `status.phase=Running`. A pod that is being deleted (`deletionTimestamp`) is skipped: it is leaving.
 *
 * Names (verified on a live agent pod, 1 Dec 2026): the label `app.kubernetes.io/name=agent` marks an agent-run pod. The constants
 * below name the provider label and the gateway-app and identity annotations that the agent runtime sets on each pod.
 */
export const AGENT_POD_NAMESPACE = "agents";
export const AGENT_POD_LABEL_SELECTOR = "app.kubernetes.io/name=agent";
export const POD_PROVIDER_LABEL = "agents.dynacom.dev/provider";
export const POD_APP_ANNOTATION = "agents.dynacom.dev/gateway-app";
export const POD_IDENTITY_ANNOTATION = "agents.dynacom.dev/identity";
const METADATA_ACCEPT = "application/json;as=PartialObjectMetadataList;g=meta.k8s.io;v=v1, application/json";
/** One page. A larger answer sets `cut`: the console never reads the next page. A cut list is noted, never silently smaller. */
const PAGE_LIMIT = 500;
const REQUEST_TIMEOUT_MS = 8_000;

/** One running agent pod, with only the fields the count needs. */
export interface AgentPod {
  /** The gateway app of the pod; "" when the pod has no such annotation. */
  app: string;
  provider: string;
  /** The identity the pod was started with; "" when the annotation is missing. */
  identity: string;
  /** The creation time of the pod, ISO 8601 UTC. */
  startedAt: string;
}

/**
 * `configured: false`: the console does not run in a cluster, so no read was tried.
 * `error`: the read failed (no RBAC, an unreachable API). A short code only, never a token, an address or a body.
 */
export type AgentPodsView = { configured: false } | { configured: true; pods: AgentPod[]; cut: boolean; error?: string };

export interface AgentPodsReaderDeps {
  env?: NodeJS.ProcessEnv;
  readFile?: (path: string) => string;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
}

/** Maps the items of a metadata list to pods. Items without a name or with a deletion time are dropped. Exported for tests. */
export function podsFromMetadataList(body: unknown): { pods: AgentPod[]; cut: boolean } {
  const list = (body ?? {}) as { metadata?: { continue?: unknown }; items?: unknown };
  const items = Array.isArray(list.items) ? list.items : [];
  const pods: AgentPod[] = [];
  for (const item of items) {
    const meta = ((item ?? {}) as { metadata?: Record<string, unknown> }).metadata;
    if (!meta || typeof meta.name !== "string" || meta.deletionTimestamp !== undefined) continue;
    const labels = (meta.labels ?? {}) as Record<string, unknown>;
    const annotations = (meta.annotations ?? {}) as Record<string, unknown>;
    const text = (v: unknown): string => (typeof v === "string" ? v : "");
    pods.push({
      app: text(annotations[POD_APP_ANNOTATION]),
      provider: text(labels[POD_PROVIDER_LABEL]),
      identity: text(annotations[POD_IDENTITY_ANNOTATION]),
      startedAt: text(meta.creationTimestamp),
    });
  }
  // A stable order, so the pods that a merge lists as idle do not change between two reads.
  pods.sort((a, b) => a.startedAt.localeCompare(b.startedAt) || a.app.localeCompare(b.app) || a.identity.localeCompare(b.identity));
  return { pods, cut: typeof list.metadata?.continue === "string" && list.metadata.continue !== "" };
}

/**
 * A reader of the running agent pods. It works only in a cluster (the service account files exist). Elsewhere it answers
 * `configured: false` without a request. A failed request is an `error` view, never a throw.
 */
export function createAgentPodsReader(deps: AgentPodsReaderDeps = {}): () => Promise<AgentPodsView> {
  const env = deps.env ?? process.env;
  const readFile = deps.readFile ?? ((p: string): string => readFileSync(p, "utf8"));
  const doFetch = deps.fetch ?? ((url: string, init: RequestInit) => fetch(url, init));
  return async () => {
    let kube: ReturnType<typeof inClusterKube>;
    try {
      kube = inClusterKube(env, readFile);
    } catch {
      return { configured: false };
    }
    try {
      const query = new URLSearchParams({ labelSelector: AGENT_POD_LABEL_SELECTOR, fieldSelector: "status.phase=Running", limit: String(PAGE_LIMIT) });
      const init = {
        method: "GET",
        headers: { Authorization: `Bearer ${kube.token()}`, Accept: METADATA_ACCEPT },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        tls: { ca: kube.ca },
      } as RequestInit;
      const res = await doFetch(`${kube.baseUrl}/api/v1/namespaces/${AGENT_POD_NAMESPACE}/pods?${query}`, init);
      if (!res.ok) {
        await res.body?.cancel().catch(() => undefined);
        return { configured: true, pods: [], cut: false, error: res.status === 403 || res.status === 401 ? "access denied by the cluster" : `HTTP ${res.status}` };
      }
      const { pods, cut } = podsFromMetadataList(await res.json());
      return { configured: true, pods, cut };
    } catch (e) {
      return { configured: true, pods: [], cut: false, error: reasonCode((e as { name?: string })?.name) === "TimeoutError" ? "timeout" : "unreachable" };
    }
  };
}
