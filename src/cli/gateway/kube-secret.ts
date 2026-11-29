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
): Promise<void> {
  const manifest = {
    apiVersion: "v1",
    kind: "Secret",
    type: "Opaque",
    metadata: { name: secretName(app), namespace: ns, labels: { "app.kubernetes.io/managed-by": "ais-gateway" } },
    stringData: { AIS_GATEWAY_URL: data.url, AIS_GATEWAY_USERNAME: data.username, AIS_GATEWAY_TOKEN: data.token },
  };
  const res = await kubectl(["apply", "--server-side", "--field-manager=ais-gateway", "--force-conflicts", KUBECTL_REQUEST_TIMEOUT, "-f", "-"], JSON.stringify(manifest));
  if (res.code !== 0) throw new Error(`kubectl apply of Secret ${secretName(app)} in ${ns} failed: ${(res.stderr || `exit ${res.code}`).split(data.token).join("[redacted]")}`);
}
