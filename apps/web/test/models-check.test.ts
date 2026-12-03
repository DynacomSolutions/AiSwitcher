import { describe, expect, test } from "bun:test";
import {
  EMPTY_MODELS_FILTERS,
  MODELS_SCHEMA,
  modelsLinkSearch,
  type ModelsFilters,
  filterApps,
  filterIndexRows,
  hasModelsFilters,
  listSummary,
  modelsPath,
  appColumnNotes,
  unavailableNote,
  failureCause,
} from "../src/lib/models-check.ts";
import { parseUrlState, writeUrlState } from "../src/lib/url-state-core.ts";
import type { ModelsCheckApp, ModelsIndexRow, ModelsList } from "../src/types/api.ts";

const url = (s: string) => new URLSearchParams(s);

describe("models filters in the URL", () => {
  const read = (q: string) => parseUrlState(MODELS_SCHEMA, url(q));
  const write = (f: ModelsFilters) => writeUrlState(MODELS_SCHEMA, f).toString();

  test("a plain address means no filter", () => {
    expect(read("")).toEqual(EMPTY_MODELS_FILTERS);
    expect(hasModelsFilters(read(""))).toBe(false);
  });

  test("the URL alone reproduces the view and writes back in one sorted order", () => {
    const f = read("app=zai-eps-anthropic&diff=1&provider=zai,codex");
    expect(f).toEqual({ provider: ["codex", "zai"], diff: true, app: ["zai-eps-anthropic"] });
    expect(write(f)).toBe("app=zai-eps-anthropic&diff=1&provider=codex%2Czai");
    expect(read(write(f))).toEqual(f);
  });

  test("an old single provider value still reads, and a bad value is ignored", () => {
    expect(read("provider=kimi").provider).toEqual(["kimi"]);
    expect(read("provider=nope&diff=yes")).toEqual(EMPTY_MODELS_FILTERS);
  });

  test("the link between index and detail keeps the provider and the diff flag, not the app", () => {
    expect(modelsLinkSearch({ provider: ["kimi"], diff: true, app: ["x"] })).toBe("?diff=1&provider=kimi");
    expect(modelsLinkSearch(EMPTY_MODELS_FILTERS)).toBe("");
  });

  test("several providers and apps filter the rows", () => {
    const rows = [{ provider: "zai", mismatches: 0, upstreamOk: true }, { provider: "kimi", mismatches: 0, upstreamOk: true }, { provider: "codex", mismatches: 0, upstreamOk: true }] as unknown as ModelsIndexRow[];
    expect(filterIndexRows(rows, { ...EMPTY_MODELS_FILTERS, provider: ["zai", "codex"] }).map((r) => r.provider)).toEqual(["zai", "codex"]);
    const apps = [{ app: "a", verdict: "diff" }, { app: "b", verdict: "diff" }, { app: "c", verdict: "diff" }] as unknown as ModelsCheckApp[];
    expect(filterApps(apps, { ...EMPTY_MODELS_FILTERS, app: ["a", "c"] }).map((a) => a.app)).toEqual(["a", "c"]);
  });

  test("an identity or pool is one path segment", () => {
    expect(modelsPath("zai.eps")).toBe("/models/zai.eps");
    expect(modelsPath("pool.kimi")).toBe("/models/pool.kimi");
  });
});

const row = (over: Partial<ModelsIndexRow>): ModelsIndexRow => ({ id: "claude.a", provider: "claude", kind: "identity", name: "a", upstreamOk: true, upstreamCount: 2, apps: 1, mismatches: 0, ...over });
const appRow = (over: Partial<ModelsCheckApp>): ModelsCheckApp => ({ app: "x", style: "openai", state: "active", target: "pin", list: { ok: true, models: [], stages: [] }, verdict: "match", missing: [], extra: [], ...over });

describe("models filtering", () => {
  test("provider and only-mismatches filter the index; a failed provider read counts as a problem", () => {
    const rows = [row({}), row({ id: "zai.b", provider: "zai", mismatches: 1 }), row({ id: "kimi.c", provider: "kimi", upstreamOk: false })];
    expect(filterIndexRows(rows, { provider: ["zai"], diff: false, app: [] }).map((r) => r.id)).toEqual(["zai.b"]);
    expect(filterIndexRows(rows, { provider: [], diff: true, app: [] }).map((r) => r.id)).toEqual(["zai.b", "kimi.c"]);
  });

  test("app and only-mismatches filter the apps of one entry; a revoked app is not a mismatch", () => {
    const apps = [appRow({ app: "ok" }), appRow({ app: "bad", verdict: "diff" }), appRow({ app: "old", verdict: "revoked" })];
    expect(filterApps(apps, { provider: [], diff: true, app: [] }).map((a) => a.app)).toEqual(["bad"]);
    expect(filterApps(apps, { provider: [], diff: false, app: ["old"] }).map((a) => a.app)).toEqual(["old"]);
  });

  test("the summary says where a list stops", () => {
    const ok: ModelsList = { ok: true, models: ["a"], stages: [{ stage: "route", ok: true, detail: "" }] };
    expect(listSummary(ok)).toBe("1 model");
    const bad: ModelsList = { ok: false, models: [], stages: [{ stage: "credential", ok: true, detail: "" }, { stage: "route", ok: false, detail: "", status: 403, errorClass: "forbidden" }] };
    expect(listSummary(bad)).toBe("App route: 403 forbidden");
  });
});

describe("a list that could not be read is unknown, not empty", () => {
  const known: ModelsList = { ok: true, models: ["a"], stages: [{ stage: "parse", ok: true, detail: "" }] };
  const noRoute: ModelsList = { ok: false, models: [], stages: [{ stage: "credential", ok: true, detail: "" }, { stage: "route", ok: false, detail: "", status: 403, errorClass: "forbidden" }] };
  const timedOut: ModelsList = { ok: false, models: [], stages: [{ stage: "upstream", ok: false, detail: "", errorClass: "timeout" }] };

  test("the note names the stage and the status, and a read list has none", () => {
    expect(unavailableNote(noRoute)).toBe("Not available: app route failed (403)");
    expect(unavailableNote(timedOut)).toBe("Not available: provider request failed (timeout)");
    expect(unavailableNote(known)).toBeUndefined();
    // An empty list that was read is a list: no note.
    expect(unavailableNote({ ok: true, models: [], stages: [] })).toBeUndefined();
  });

  test("a failed app route marks the gateway and the missing columns, and leaves the provider column known", () => {
    const app = appRow({ app: "x", verdict: "app_error", list: noRoute });
    expect(appColumnNotes(app, known)).toEqual({ gateway: "Not available: app route failed (403)", missing: "Not available: app route failed (403)" });
  });

  test("a failed provider list marks the provider and the missing columns", () => {
    const app = appRow({ app: "x", verdict: "upstream_error", list: known });
    expect(appColumnNotes(app, timedOut)).toEqual({ provider: "Not available: provider request failed (timeout)", missing: "Not available: provider request failed (timeout)" });
  });

  test("a match and a revoked app have no note, and a real empty difference stays a list", () => {
    expect(appColumnNotes(appRow({ list: known }), known)).toEqual({});
    expect(appColumnNotes(appRow({ verdict: "revoked", list: { ok: false, models: [], stages: [] } }), known)).toEqual({});
  });

  test("an app that failed counts as a problem in the index filter", () => {
    expect(filterIndexRows([row({ mismatches: 1 })], { provider: [], diff: true, app: [] })).toHaveLength(1);
    expect(filterApps([appRow({ verdict: "app_error", list: noRoute })], { provider: [], diff: true, app: [] })).toHaveLength(1);
  });
});

describe("failureCause", () => {
  test("names the status and the short cause of a failed provider read", () => {
    expect(failureCause({ upstreamFailedStage: "upstream", upstreamFailedStatus: 400, upstreamFailedDetail: "client_version is required" })).toBe("Provider request failed: HTTP 400: client_version is required");
    expect(failureCause({ upstreamFailedStage: "union", upstreamFailedDetail: "the gateway pool has no active member" })).toBe("No pool member answered: the gateway pool has no active member");
    expect(failureCause({})).toBe("Provider request failed");
  });
});
