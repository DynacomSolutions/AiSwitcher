import { readFileSync } from "node:fs";
import { inClusterKube } from "../../gateway/chat/kube-http.ts";

export interface KubectlResult {
  code: number;
  stderr: string;
}

/** Runs kubectl with the given argv and stdin text. Secrets travel through stdin only. */
export type KubectlRunner = (args: string[], stdin: string) => Promise<KubectlResult>;

/** Each kubectl request gives up after 10 s, so a hung API server fails fast. */
export const KUBECTL_REQUEST_TIMEOUT = "--request-timeout=10s";
/** The whole kubectl process is killed after 20 s, so a hung call never stalls a serial queue. */
export const KUBECTL_PROCESS_LIMIT_MS = 20_000;

export const runKubectl: KubectlRunner = (args, stdin) => runKubectlWith("kubectl", args, stdin, KUBECTL_PROCESS_LIMIT_MS);

/** Runner body with the binary and the process limit as parameters (a test uses a fake binary and a short limit). */
export async function runKubectlWith(bin: string, args: string[], stdin: string, limitMs: number): Promise<KubectlResult> {
  const proc = Bun.spawn([bin, ...args], { stdin: new TextEncoder().encode(stdin), stdout: "ignore", stderr: "pipe", timeout: limitMs, killSignal: "SIGKILL" });
  const [stderr, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
  if (proc.signalCode) return { code: code || 1, stderr: `kubectl timed out after ${Math.round(limitMs / 1000)} s (i/o timeout)` };
  return { code, stderr: stderr.trim() };
}

/** Where the Kubernetes API is reached in a pod. Every field has a process default; a test injects fakes. */
export interface KubeApiOptions {
  env?: NodeJS.ProcessEnv;
  readFile?: (path: string) => string;
  fetch?: typeof fetch;
}

/** A Kubernetes API request gives up after 10 s. */
const KUBE_API_TIMEOUT_MS = 10_000;

interface PodKube {
  baseUrl: string;
  token: () => string;
  ca: string;
  fetch: typeof fetch;
}

/** In-cluster access (service host, port, token file and CA present), or undefined outside a pod. */
function podKube(api: KubeApiOptions | undefined): PodKube | undefined {
  const env = api?.env ?? process.env;
  if (!env.KUBERNETES_SERVICE_HOST) return undefined;
  try {
    return { ...inClusterKube(env, api?.readFile ?? ((p) => readFileSync(p, "utf8"))), fetch: api?.fetch ?? fetch };
  } catch {
    return undefined;
  }
}

const statusWord = (status: number): string => (status === 403 ? "Forbidden" : status === 401 ? "Unauthorized" : `status ${status}`);

/** One Kubernetes API call. The error never holds the request body or the bearer token; `redact` removes a value from any text. */
async function kubeCall(kube: PodKube, method: string, path: string, contentType: string, body: string, redact: string): Promise<Response> {
  const clean = (t: string): string => (redact === "" ? t : t.split(redact).join("[redacted]"));
  try {
    return await kube.fetch(`${kube.baseUrl}${path}`, {
      method,
      headers: { Authorization: `Bearer ${kube.token()}`, Accept: "application/json", "Content-Type": contentType },
      body,
      signal: AbortSignal.timeout(KUBE_API_TIMEOUT_MS),
      tls: { ca: kube.ca },
    } as RequestInit);
  } catch (e) {
    const timeout = e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError");
    throw new Error(timeout ? "request timed out (i/o timeout)" : clean(e instanceof Error ? e.message : String(e)));
  }
}

/**
 * True when the pod ServiceAccount may create Secret `name` in `namespace` (a SelfSubjectAccessReview with the name, because the
 * Role is name-scoped). Undefined outside a pod, so the caller uses kubectl. A failed or refused review gives false.
 */
export async function podCanCreateSecret(namespace: string, name: string, api?: KubeApiOptions): Promise<boolean | undefined> {
  const kube = podKube(api);
  if (!kube) return undefined;
  const review = { apiVersion: "authorization.k8s.io/v1", kind: "SelfSubjectAccessReview", spec: { resourceAttributes: { namespace, verb: "create", resource: "secrets", name } } };
  try {
    const res = await kubeCall(kube, "POST", "/apis/authorization.k8s.io/v1/selfsubjectaccessreviews", "application/json", JSON.stringify(review), "");
    if (!res.ok) {
      await res.body?.cancel();
      return false;
    }
    return ((await res.json()) as { status?: { allowed?: boolean } }).status?.allowed === true;
  } catch {
    return false;
  }
}

export const secretName = (app: string): string => `ais-gateway-${app}`;

/**
 * Applies Secret `ais-gateway-<app>` into `ns` with the caller's kube context. The manifest
 * (JSON, which is valid YAML) goes through stdin; the token never appears in argv.
 */
export async function writeAppSecret(
  ns: string,
  app: string,
  data: { url: string; username: string; token: string },
  kubectl: KubectlRunner = runKubectl,
  api?: KubeApiOptions,
): Promise<void> {
  const manifest = {
    apiVersion: "v1",
    kind: "Secret",
    type: "Opaque",
    metadata: { name: secretName(app), namespace: ns, labels: { "app.kubernetes.io/managed-by": "ais-gateway" } },
    stringData: { AIS_GATEWAY_URL: data.url, AIS_GATEWAY_USERNAME: data.username, AIS_GATEWAY_TOKEN: data.token },
  };
  // The API path runs for the default runner or an explicit `api`; a custom runner (a test, a wrapper) keeps kubectl.
  const kube = kubectl === runKubectl || api ? podKube(api) : undefined;
  if (kube) {
    // In a pod the ServiceAccount writes through the API (server-side apply). kubectl has no usable config there.
    const path = `/api/v1/namespaces/${encodeURIComponent(ns)}/secrets/${encodeURIComponent(secretName(app))}?fieldManager=ais-gateway&force=true`;
    const res = await kubeCall(kube, "PATCH", path, "application/apply-patch+yaml", JSON.stringify(manifest), data.token).catch((e: unknown) => {
      throw new Error(`kube apply of Secret ${secretName(app)} in ${ns} failed: ${e instanceof Error ? e.message : String(e)}`);
    });
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error(`kube apply of Secret ${secretName(app)} in ${ns} failed: ${statusWord(res.status)}`);
    }
    await res.body?.cancel();
    return;
  }
  const res = await kubectl(["apply", "--server-side", "--field-manager=ais-gateway", "--force-conflicts", KUBECTL_REQUEST_TIMEOUT, "-f", "-"], JSON.stringify(manifest));
  if (res.code !== 0) throw new Error(`kubectl apply of Secret ${secretName(app)} in ${ns} failed: ${(res.stderr || `exit ${res.code}`).split(data.token).join("[redacted]")}`);
}
