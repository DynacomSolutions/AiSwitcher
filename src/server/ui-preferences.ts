import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Hono } from "hono";
import {
  cleanUiPages, parseUiFilters, UI_PREFERENCES_MAX_BYTES, UI_PREFERENCES_MAX_KEYS, UI_PREFERENCES_PAGE, type UiPreferencePages,
} from "../gateway/admin-ui-preferences.ts";
import { aisConfigDir } from "../shared/ais-home.ts";
import { gatewayAdminConfig } from "./gateway-apps.ts";
import { HttpError } from "./types.ts";

export interface UiPreferencesDeps {
  adminConfig?: typeof gatewayAdminConfig;
  fetch?: typeof fetch;
  /** The local file used without a gateway. Default `~/.ais/config/ui-preferences.json`. */
  file?: string;
}

const isRec = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const NO_STORE = { "cache-control": "no-store" };

let writeChain: Promise<unknown> = Promise.resolve();

async function readLocal(file: string): Promise<UiPreferencePages> {
  try {
    return cleanUiPages(JSON.parse(await readFile(file, "utf8")));
  } catch {
    return {};
  }
}

/** Merge one page into the local file. Writes run one at a time and land with a rename, so a reader never sees half a file. */
function mergeLocal(file: string, page: string, filters: Record<string, unknown>): Promise<UiPreferencePages> {
  const run = async (): Promise<UiPreferencePages> => {
    const current = await readLocal(file);
    const merged: UiPreferencePages = { ...current, [page]: { ...current[page], ...filters } as UiPreferencePages[string] };
    const text = JSON.stringify({ pages: merged }, null, 2);
    if (text.length > UI_PREFERENCES_MAX_BYTES) throw new HttpError(400, "the saved preferences would be too large");
    if (Object.keys(merged[page] ?? {}).length > UI_PREFERENCES_MAX_KEYS) throw new HttpError(400, `a page may hold at most ${UI_PREFERENCES_MAX_KEYS} keys`);
    await mkdir(dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    try {
      await writeFile(tmp, text, { mode: 0o600 });
      await rename(tmp, file);
    } catch (e) {
      await rm(tmp, { force: true }).catch(() => undefined);
      throw e;
    }
    return merged;
  };
  const next = writeChain.then(run, run);
  writeChain = next.catch(() => undefined);
  return next;
}

/**
 * GET and PATCH /api/preferences/filters: the saved filters and chart controls of the console pages.
 * With a gateway admin the console asks the gateway (`/ui-preferences`, durable in the KV). Without one it keeps a local file.
 * A gateway that fails on GET answers an empty set, so a page never breaks over a missing preference. A failed PATCH is an error.
 */
export function registerUiPreferences(app: Hono, deps: UiPreferencesDeps = {}): void {
  const file = () => deps.file ?? join(aisConfigDir(), "ui-preferences.json");
  const admin = () => (deps.adminConfig ?? gatewayAdminConfig)({});

  app.get("/api/preferences/filters", async (c) => {
    const cfg = await admin();
    if (!cfg) return c.json({ pages: await readLocal(file()) }, 200, NO_STORE);
    try {
      const res = await (deps.fetch ?? fetch)(`${cfg.url}/ui-preferences`, {
        headers: { authorization: `Bearer ${cfg.token}` },
        signal: AbortSignal.timeout(5_000),
        redirect: "error",
      });
      if (!res.ok) return c.json({ pages: {} }, 200, NO_STORE);
      return c.json({ pages: cleanUiPages(await res.json().catch(() => undefined)) }, 200, NO_STORE);
    } catch {
      return c.json({ pages: {} }, 200, NO_STORE);
    }
  });

  // Mutating, so consoleGuard already demands X-AIS-Console and a loopback or allowed Host.
  app.patch("/api/preferences/filters", async (c) => {
    const text = await c.req.text();
    if (text.length > UI_PREFERENCES_MAX_BYTES) throw new HttpError(400, "the body is too large");
    let body: unknown;
    try { body = JSON.parse(text); } catch { throw new HttpError(400, "the body must be JSON"); }
    if (!isRec(body) || typeof body.page !== "string" || !UI_PREFERENCES_PAGE.test(body.page) || body.page === "__proto__") throw new HttpError(400, "page must match [a-z0-9_-]{1,40}");
    const filters = parseUiFilters(body.filters);
    if (typeof filters === "string") throw new HttpError(400, filters);
    const cfg = await admin();
    if (!cfg) return c.json({ pages: await mergeLocal(file(), body.page, filters) }, 200, NO_STORE);
    let res: Response;
    try {
      res = await (deps.fetch ?? fetch)(`${cfg.url}/ui-preferences`, {
        method: "PATCH",
        headers: { authorization: `Bearer ${cfg.token}`, "content-type": "application/json" },
        body: JSON.stringify({ page: body.page, filters }),
        signal: AbortSignal.timeout(10_000),
        redirect: "error",
      });
    } catch {
      throw new HttpError(502, "gateway admin unreachable");
    }
    const answer = await res.json().catch(() => undefined) as { pages?: unknown; error?: unknown } | undefined;
    if (!res.ok) throw new HttpError(res.status === 400 ? 400 : 502, typeof answer?.error === "string" ? answer.error.slice(0, 300) : `gateway admin answered ${res.status}`);
    return c.json({ pages: cleanUiPages(answer) }, 200, NO_STORE);
  });
}
