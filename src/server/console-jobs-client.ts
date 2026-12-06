import type { ConsoleJob, ConsoleJobReport } from "../gateway/console-jobs.ts";
import { gatewayAdminConfig } from "./gateway-apps.ts";

/**
 * Console side of the job leases (docs/agents/console-web.md, "Console jobs in the gateway"). It FAILS OPEN: a missing admin,
 * an unreachable or slow gateway, a 5xx, a bad body or a stale answer all say "allow", with a `degraded` reason for the log.
 * Only a clear grant of the lease to ANOTHER holder says "deny". Nothing here starts a job; PR 1 wires no caller.
 */

export type JobGate =
  | { allow: true; degraded?: string; generation?: number }
  | { allow: false; holder: string };

export interface ConsoleJobsClientDeps {
  adminConfig?: typeof gatewayAdminConfig;
  fetch?: typeof fetch;
  /** Longest one call waits. Default 3 s: a slow gateway must never hold a job back. */
  timeoutMs?: number;
  log?: (line: string) => void;
}

export class ConsoleJobsClient {
  constructor(private readonly holder: string, private readonly deps: ConsoleJobsClientDeps = {}) {}

  private async call(path: string, body: unknown): Promise<{ status: number; json: Record<string, unknown> } | { degraded: string }> {
    const admin = await (this.deps.adminConfig ?? gatewayAdminConfig)({}).catch(() => undefined);
    if (!admin) return { degraded: "no gateway admin" };
    try {
      const res = await (this.deps.fetch ?? fetch)(`${admin.url}${path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${admin.token}`, "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.deps.timeoutMs ?? 3_000),
        redirect: "error",
      });
      const json = (await res.json().catch(() => undefined)) as Record<string, unknown> | undefined;
      if (res.status >= 500) return { degraded: `gateway answered ${res.status}` };
      if (!json || typeof json !== "object") return { degraded: "gateway answer was not valid" };
      return { status: res.status, json };
    } catch {
      return { degraded: "gateway unreachable or slow" };
    }
  }

  private degrade(job: ConsoleJob, reason: string): JobGate {
    this.deps.log?.(`console job ${job}: degraded (${reason}); running anyway`);
    return { allow: true, degraded: reason };
  }

  /** Takes or renews the lease. Allow on grant and on any failure; deny only when another holder has a live lease. */
  async acquire(job: ConsoleJob, ttlMs: number): Promise<JobGate> {
    const r = await this.call(`/console-jobs/${job}/lease`, { holder: this.holder, ttlMs });
    if ("degraded" in r) return this.degrade(job, r.degraded);
    const { status, json } = r;
    if (status === 200 && json.granted === true && typeof json.generation === "number") return { allow: true, generation: json.generation };
    if (status === 200 && json.granted === false && typeof json.holder === "string" && json.holder && json.holder !== this.holder && Date.parse(String(json.leaseExpiresAt)) > Date.now()) {
      return { allow: false, holder: json.holder };
    }
    // 404 (no store), 4xx, an expired holder in the answer: all stale or unusable.
    return this.degrade(job, status === 200 ? "stale lease answer" : `gateway answered ${status}`);
  }

  /** Best-effort run report. Never throws; false when not recorded. */
  async report(job: ConsoleJob, generation: number, report: ConsoleJobReport): Promise<boolean> {
    const r = await this.call(`/console-jobs/${job}/report`, { holder: this.holder, generation, ...report });
    if ("degraded" in r) {
      this.deps.log?.(`console job ${job}: report not recorded (${r.degraded})`);
      return false;
    }
    return r.status === 200 && r.json.recorded === true;
  }

  async release(job: ConsoleJob, generation: number): Promise<boolean> {
    const r = await this.call(`/console-jobs/${job}/release`, { holder: this.holder, generation });
    return !("degraded" in r) && r.status === 200 && r.json.released === true;
  }
}
