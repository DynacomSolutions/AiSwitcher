import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { planUpgrades, UPGRADE_SPECS } from "../../src/cli/upgrade.ts";
import { syncT3GatewayModels } from "../../src/identities/t3-gateway-models.ts";
import { isRelayAgent } from "../../src/identities/t3-acp-relay.ts";
import { AGY_PROXY_USER as GATEWAY_AGY_PROXY_USER } from "../../src/gateway/usage-proxy.ts";
import { auditLine, auditT3Instances } from "../../src/t3/instances/audit.ts";
import { AGY_PLACEHOLDER_REFRESH, AGY_PROXY_USER, agyNoProxy, agyNoProxyEntries, agyNoProxyRequired, agyPlaceholderLoginText, noProxyEntryMatchesHost, noProxyGoogleLeaks, noProxyNames, noProxyRefusedEntries, listHoldsAt, shown, shownIn, strictNoProxyEntry } from "../../src/t3/instances/agy.ts";
import { hasGeminiT3Instance } from "../../src/t3/instances/present.ts";
import { instanceIdsFor, instanceIdsForApp, isManagedInstanceId, parseInstanceId, planT3Instances, type GatewayApp } from "../../src/t3/instances/plan.ts";
import { syncT3Instances } from "../../src/t3/instances/sync.ts";

const APP_KEY = "aisg_SYNTHETIC_FIXTURE_gemini";
const ROTATED_KEY = "aisg_SYNTHETIC_FIXTURE_rotated";
const ROOT = "https://gw.example/gateway";
const PROXY = "http://gw.example:47132";
const PROXY_VALUE = "http://agy@gw.example:47132";
/** The cluster names of the gateway Services, built from parts (no host literal): `<service>.<ns>.svc.cluster.local` and `<service>.<ns>.svc` (the two-label form is not written: its last label can be a public TLD). */
const serviceNames = (ns: string): string[] => ["ais-gateway", "ais-gateway-connect"].flatMap((svc) => [[svc, ns, "svc", "cluster", "local"].join("."), [svc, ns, "svc"].join(".")]);
/** The `NO_PROXY` list of the app host `gw.example` with the default namespace. */
const NO_PROXY_VALUE = ["gw.example", "ais-gateway", "ais-gateway-connect", ".svc", ".cluster.local", "localhost", "127.0.0.1", "::1", ...serviceNames("dev")].join(",");
const ENV_NAMES = ["AGY_CLI_FORCE_FILE_TOKEN_STORAGE", "GEMINI_HOME", "HTTPS_PROXY", "NO_PROXY", "no_proxy"];
const GATEWAY_ENV_NAMES = ["AGY_ACP_FORCE_FILE_STORAGE", "AGY_LLM_GATEWAY_URL", "GEMINI_HOME"];
const GATE = "AIS_GATEWAY_AGY_PASSTHROUGH";
/** An IPv4 literal and a CIDR, built from parts (no address literal in the file). */
const IP4 = [10, 0, 0, 1].join(".");
const CIDR4 = `${[10, 0, 0, 0].join(".")}/8`;
/** The Google hosts of the CONNECT block list, built from parts. */
const G_WWW = ["www", "googleapis", "com"].join(".");
const G_SUFFIX = ["googleapis", "com"].join(".");
/** A synthetic password in a refused entry: it must never reach the audit or sync text. */
const PW = "SYNTHETIC_FIXTURE_entry_pw";
const G_TLD = "com";
const POD = { flavour: "pod" as const, binaryDir: "/opt/synthetic" };
const app = (name: string, target: GatewayApp["target"]): GatewayApp => ({ name, provider: "gemini", target, state: "active" });
// The 14 forms of the delta review of PR 1038. Each one holds a synthetic password or token in a pasted list. The text of no refused entry reaches the output.
const PASTES: Array<[string, string]> = [
  ["user and password", `u:${PW}@host.example`],
  ["url with userinfo", `https://u:${PW}@host.example/x`],
  ["slash in the password", `u:pa/${PW}@host.example`],
  ["at sign in the password", `u:p@${PW}@host.example`],
  ["token only, no scheme", `${PW}@host.example`],
  ["encoded colon", `u%3A${PW}@host.example`],
  ["comma in the password", `u:pa,${PW}@host.example`],
  ["comma in a url password", `https://u:pa,${PW}@host.example/x`],
  ["comma after the password", `u:${PW},x@host.example`],
  ["query token", `host.example?token=${PW}`],
  ["fragment", `host.example#${PW}`],
  ["port-less secret", `host.example:${PW}`],
  ["backslash", `host.example\\${PW}`],
  ["fullwidth at sign", `u:${PW}\uFF20host.example`],
];

const POOL = app("agents-gemini", { kind: "pool" });
const PIN = app("t3-gemini-org", { kind: "pin", identity: "org" });
const POOL_ID = "t3-gemini-pool-acp";
const PIN_ID = "t3-gemini-org-acp";
type EnvVar = { name: string; value: string; sensitive: boolean; valueRedacted?: boolean };
type Entry = { driver: string; displayName?: string; config: Record<string, unknown>; environment: EnvVar[] };
let home: string;
let store: string;
let settingsPath: string;
const settings = async () => JSON.parse(await readFile(settingsPath, "utf8"));
const entryOf = async (id: string): Promise<Entry> => (await settings()).providerInstances[id] as Entry;
const resetSettings = async (): Promise<void> => {
  await rm(join(home, ".t3"), { recursive: true, force: true });
  await mkdir(join(home, ".t3", "userdata"), { recursive: true });
  await writeFile(settingsPath, "{}\n", { mode: 0o600 });
};
const folderOf = (id: string) => join(home, ".t3", "gateway", id);
const settingsFileOf = (id: string) => join(folderOf(id), "antigravity-acp", "settings.json");
const loginFileOf = (id: string) => join(folderOf(id), "antigravity-cli", "antigravity-oauth-token");
const loginOf = async (id: string) => JSON.parse(await readFile(loginFileOf(id), "utf8"));
const argsOf = (app: string, folder: string): string[] => ["acp", "--disable-telemetry", `--cloud_code_endpoint=${ROOT}/${app}`, `--gemini-dir=${folder}`];
const envOf = (entry: Entry): Record<string, EnvVar> => Object.fromEntries(entry.environment.map((e) => [e.name, e]));
const podTokens = async (): Promise<string> => {
  const tokens = join(home, "mounted-tokens");
  await mkdir(tokens, { recursive: true });
  for (const name of ["agents-gemini", "t3-gemini-org"]) await writeFile(join(tokens, name), `${APP_KEY}\n`, { mode: 0o600 });
  return tokens;
};
/** Runs with no gate variable in the process environment, whatever the test machine holds. */
const withGate = async (fn: () => Promise<void>, value?: string): Promise<void> => {
  const saved = process.env[GATE];
  if (value === undefined) delete process.env[GATE];
  else process.env[GATE] = value;
  try {
    await fn();
  } finally {
    if (saved === undefined) delete process.env[GATE];
    else process.env[GATE] = saved;
  }
};
// Every run names the connect proxy, so the environment of the test machine changes nothing.
const run = (apps: GatewayApp[], extra: Partial<Parameters<typeof syncT3Instances>[0]> = {}) =>
  syncT3Instances({ apps, home, env: {}, secretsPath: store, gatewayRoot: ROOT, connectProxyUrl: PROXY, ...extra });
const audit = (apps: GatewayApp[], extra: Partial<Parameters<typeof auditT3Instances>[0]> = {}) =>
  auditT3Instances({ apps, gatewayRoot: ROOT, home, env: {}, ...extra });

/** The sync reads these two variables from the process environment when its own map lacks them: a test must not see the machine's values. */
const HERMETIC_VARS = ["AIS_GATEWAY_NO_PROXY_HOSTS", "AIS_GATEWAY_NAMESPACE"] as const;
const savedVars: Record<string, string | undefined> = {};

beforeEach(async () => {
  for (const name of HERMETIC_VARS) {
    savedVars[name] = process.env[name];
    delete process.env[name];
  }
  home = await mkdtemp(join(tmpdir(), "t3-gemini-"));
  store = join(home, "keys");
  settingsPath = join(home, ".t3", "userdata", "settings.json");
  await writeFile(store, `AIS_GATEWAY_APP_AGENTS_GEMINI_TOKEN=${APP_KEY}\nAIS_GATEWAY_APP_T3_GEMINI_ORG_TOKEN=${APP_KEY}\n`);
  await resetSettings();
});
afterEach(async () => {
  for (const name of HERMETIC_VARS) {
    if (savedVars[name] === undefined) delete process.env[name];
    else process.env[name] = savedVars[name];
  }
  await rm(home, { recursive: true, force: true });
});

describe("gemini plan", () => {
  test("a pool app and a pin app give ACP ids", () => {
    expect(planT3Instances([POOL, PIN]).map((p) => [p.id, p.kind])).toEqual([
      [PIN_ID, "acp-gemini"],
      [POOL_ID, "acp-gemini"],
    ]);
    // The lookup also lists the native id (no suffix): a node holds one of the two forms.
    expect(instanceIdsFor("gemini", "pool")).toEqual([POOL_ID, "t3-gemini-pool"]);
    expect(instanceIdsForApp(PIN)).toEqual([PIN_ID]);
    expect(parseInstanceId(PIN_ID)).toEqual({ provider: "gemini", who: "org" });
  });
  test("only the -acp id is managed (without the native switch), and both forms parse", () => {
    expect(isManagedInstanceId(POOL_ID)).toBe(true);
    expect(isManagedInstanceId("t3-gemini-pool")).toBe(false);
    expect(parseInstanceId("t3-gemini-pool")).toEqual({ provider: "gemini", who: "pool" });
  });
  test("a revoked app makes no instance", () => {
    expect(planT3Instances([{ ...POOL, state: "revoked" }])).toEqual([]);
  });
  test("the relay knows the gemini agent", () => {
    expect(isRelayAgent("gemini")).toBe(true);
  });
});

describe("agy login file", () => {
  test("the text is JSON: the app token is the access token, the marker is the refresh token, the expiry is far away", () => {
    expect(JSON.parse(agyPlaceholderLoginText(APP_KEY))).toEqual({
      token: { access_token: APP_KEY, token_type: "Bearer", refresh_token: AGY_PLACEHOLDER_REFRESH, expiry: "2099-12-31T23:59:59Z", expires_in: 2280000000 },
      auth_method: "consumer",
      id_token_email: "agy@ais-gateway.invalid",
    });
    expect(agyPlaceholderLoginText(APP_KEY).endsWith("\n")).toBe(true);
  });
});

describe("agy proxy user", () => {
  test("the gateway CONNECT proxy blocks the Google hosts only for this user, so both values are equal", () => {
    expect(AGY_PROXY_USER).toBe(GATEWAY_AGY_PROXY_USER);
    expect(AGY_PROXY_USER).toBe("agy");
  });
});

describe("agy NO_PROXY builder", () => {
  test("names the app host, the Service names in full and short form, the cluster suffixes and the loopback names, once each", () => {
    const names = noProxyNames(agyNoProxy("https://gw.example/gateway/agents-gemini"));
    expect(names).toEqual(["gw.example", "ais-gateway", "ais-gateway-connect", ".svc", ".cluster.local", "localhost", "127.0.0.1", "::1", ...serviceNames("dev")]);
    expect(new Set(names).size).toBe(names.length);
    for (const h of agyNoProxyRequired("gw.example")) expect(names).toContain(h);
  });

  test("the public host of the gateway base, a namespace and extra hosts come from options, never from a literal; the port stays with its host", () => {
    const value = agyNoProxy("http://app.example:8080/x", { gatewayRoot: "https://public.example/gateway", namespace: "stage", extra: " one.example, ,TWO.example " });
    const names = noProxyNames(value);
    expect(names.slice(0, 4)).toEqual(["app.example:8080", "app.example", "public.example", "ais-gateway"]);
    for (const h of [...serviceNames("stage"), "one.example", "two.example"]) expect(names).toContain(h);
    expect(names).not.toContain(serviceNames("dev")[0]!);
    // A gateway base that is no URL adds nothing and does not throw.
    expect(noProxyNames(agyNoProxy("http://app.example/x", { gatewayRoot: "not a url" }))[0]).toBe("app.example");
  });
});

describe("agy NO_PROXY strict entries", () => {
  test("a name, a .suffix and an IP literal stay, each with an optional port", () => {
    for (const ok of ["host.example", ".suffix.example", "host.example:8080", IP4, `${IP4}:80`, "::1", "[::1]:80", "localhost", "a-b.example"]) expect(strictNoProxyEntry(ok)).toBe(ok);
    expect(strictNoProxyEntry(" HOST.Example ")).toBe("host.example");
  });
  test("a wildcard, a CIDR, a list, a space, a path, a bad port and an odd bracket are no entries", () => {
    for (const bad of ["*", "*.example", "a*.example", CIDR4, "a,b", "a b", "host.example/x", "host.example:0", "host.example:70000", "host.example:x", "[host.example]", "[::1", "::1]", "-a.example", "a..example", "", "  "]) expect(strictNoProxyEntry(bad)).toBeUndefined();
  });

  test("the builder drops each loose entry from the extra hosts, the namespace and the URL hosts, and names it", () => {
    const r = agyNoProxyEntries("http://app.example/x", { namespace: "stage", extra: `good.example,*,*.bad.example, ${CIDR4} ,a b` });
    const names = noProxyNames(r.value);
    expect(names).toContain("good.example");
    for (const bad of ["*", "*.bad.example", CIDR4, "a b"]) expect(names).not.toContain(bad);
    expect(r.dropped).toEqual(['"*"', '"*.bad.example"', `"${CIDR4.split("/")[0]}..."`, '"a b"']);
    // A namespace that is no DNS label gives the default and is named.
    const ns = agyNoProxyEntries("http://app.example/x", { namespace: "x,*,y" });
    expect(noProxyNames(ns.value)).toEqual(noProxyNames(agyNoProxy("http://app.example/x")));
    expect(ns.value).not.toContain("*");
    expect(ns.dropped).toEqual(['namespace "x,*,y" (not a DNS label; dev used)']);
    // A URL host with a comma or a star adds no entry.
    const url = agyNoProxyEntries("http://app.example/x", { gatewayRoot: "http://a,*,b.example/gateway" });
    expect(url.value.split(",")).not.toContain("*");
    expect(url.dropped.length).toBeGreaterThan(0);
    // A clean input drops nothing; the two-label Service form is not written.
    const clean = agyNoProxyEntries("http://app.example/x");
    expect(clean.dropped).toEqual([]);
    expect(noProxyNames(clean.value)).not.toContain(["ais-gateway", "dev"].join("."));
    expect(noProxyNames(clean.value)).not.toContain(["ais-gateway-connect", "dev"].join("."));
  });

  test("a dropped entry is cut at the first `/`, `?`, `#` or `\\`, and after a `:` that digits do not follow", () => {
    const pathForm = "host.example/secret-path";
    const r = agyNoProxyEntries("http://app.example/x", { extra: [pathForm, `host.example?token=${PW}`, `host.example#${PW}`, `host.example\\${PW}`, `host.example:${PW}`, "host.example:8443/x"].join(",") });
    // Each cut gives the same text, and the builder names a text once.
    expect(r.dropped).toEqual(['"host.example..."', '"host.example:..."', '"host.example:8443..."']);
    expect(r.dropped.join(" ")).not.toContain(PW);
    // A long entry is cut at 64 characters; a plain entry is shown whole.
    expect(shown("a".repeat(70))).toBe(`"${"a".repeat(64)}..."`);
    expect(shown("host.example")).toBe('"host.example"');
  });

  test("no refused entry of a pasted list shows a password, a token or a fragment (builder)", () => {
    for (const [name, paste] of PASTES) {
      const r = agyNoProxyEntries("http://app.example/x", { extra: paste });
      const text = r.dropped.join(" ");
      expect(text.toLowerCase(), name).not.toContain("synthetic");
      expect(text.toLowerCase(), name).not.toContain("fixture");
    }
  });

  test("a list that holds an `@` shows the position of each refused entry and no text", () => {
    const r = agyNoProxyEntries("http://app.example/x", { extra: `ok.example, u:pa,${PW}@host.example,*` });
    expect(r.dropped).toEqual(['entry 2 (not shown: the list holds "@")', 'entry 3 (not shown: the list holds "@")', 'entry 4 (not shown: the list holds "@")']);
    expect(r.value.split(",")).toContain("ok.example");
    // Every form of the at sign counts, also fullwidth (U+FF20), small (U+FE6B), `%40` in any case and `%2540`.
    for (const at of ["@", "\uFF20", "\uFE6B", "%40", "%2540"]) expect(listHoldsAt(`a${at}b`), at).toBe(true);
    expect(listHoldsAt("host.example:8443,*.bad.example")).toBe(false);
    expect(shownIn("a,b", "b", 2)).toBe('"b"');
  });

  test("a list without an `@` keeps a cut, useful text of a refused entry", () => {
    const r = agyNoProxyEntries("http://app.example/x", { extra: `*.bad.example,${CIDR4},a b,host.example:` });
    expect(r.dropped).toEqual(['"*.bad.example"', `"${CIDR4.split("/")[0]}..."`, '"a b"', '"host.example:"']);
  });

  test("a sync detail holds no password of a refused extra entry", async () => {
    const [item] = await syncT3Instances({ apps: [POOL], home, env: { AIS_GATEWAY_NO_PROXY_HOSTS: `https://u:${PW}@host.example/x,u:${PW}@host.example` }, secretsPath: store, gatewayRoot: ROOT, connectProxyUrl: PROXY });
    expect(item!.detail).toContain('NO_PROXY dropped: entry 1 (not shown: the list holds "@"), entry 2 (not shown: the list holds "@")');
    expect(item!.detail).not.toContain(PW);
  });

  test("the builder also drops an entry that Go matches to a Google host of the block list", () => {
    const r = agyNoProxyEntries("http://app.example/x", { extra: [G_TLD, `.${G_SUFFIX}`, G_WWW, `${G_WWW}:443`, "keep.example"].join(",") });
    expect(noProxyNames(r.value)).toContain("keep.example");
    for (const bad of [G_TLD, `.${G_SUFFIX}`, G_WWW]) expect(noProxyNames(r.value)).not.toContain(bad);
    expect(r.dropped).toHaveLength(4);
    for (const d of r.dropped) expect(d).toContain("matches a Google host");
  });

  test("Go rules: the host itself and a suffix on a label boundary match, `*` matches all, a neighbour name does not", () => {
    for (const e of ["*", G_TLD, `.${G_TLD}`, G_SUFFIX, `.${G_SUFFIX}`, `*.${G_SUFFIX}`, G_WWW, `${G_WWW}:443`]) expect(noProxyEntryMatchesHost(e, G_WWW)).toBe(true);
    for (const e of [`x.${G_SUFFIX}`, `my${G_SUFFIX}`, `.o${G_SUFFIX.slice(1)}`, "gw.example", "localhost", ".svc"]) expect(noProxyEntryMatchesHost(e, G_WWW)).toBe(false);
    expect(noProxyGoogleLeaks(NO_PROXY_VALUE)).toEqual([]);
    expect(noProxyGoogleLeaks(`a.example, *, ${G_TLD}`)).toEqual(["*", G_TLD]);
  });

  test("a sync writes only strict entries and names the dropped ones in the detail", async () => {
    const [item] = await syncT3Instances({ apps: [POOL], home, env: { AIS_GATEWAY_NO_PROXY_HOSTS: `extra.example,*,${G_TLD}`, AIS_GATEWAY_NAMESPACE: "x,*,y" }, secretsPath: store, gatewayRoot: ROOT, connectProxyUrl: PROXY });
    expect(item!.detail).toContain("agy form: google");
    expect(item!.detail).toContain('NO_PROXY dropped: namespace "x,*,y" (not a DNS label; dev used), "*"');
    expect(item!.detail).toContain(`"${G_TLD}" (matches a Google host)`);
    const env = envOf(await entryOf(POOL_ID));
    expect(noProxyNames(env.NO_PROXY!.value)).toEqual(noProxyNames(["gw.example", "ais-gateway", "ais-gateway-connect", ".svc", ".cluster.local", "localhost", "127.0.0.1", "::1", ...serviceNames("dev"), "extra.example"].join(",")));
    expect(env.no_proxy!.value).toBe(env.NO_PROXY!.value);
    expect((await audit([POOL]))[0]!.verdict).toBe("pass");
  });
});

describe("gemini sync, google form (a host, or a pod behind the gate)", () => {
  test("a host writes a local agy command with four arguments, four environment variables and the placeholder login file", async () => {
    // The host has no gate: the variable changes nothing there.
    await withGate(async () => {
      expect(await run([POOL])).toEqual([{ id: POOL_ID, status: "created", detail: "agy form: google" }]);
    }, "0");
    const entry = await entryOf(POOL_ID);
    const folder = folderOf(POOL_ID);
    expect(entry.driver).toBe("acpRegistry");
    expect(entry.config).toEqual({ source: "local", commandPath: join(home, ".ais", "npm", "bin", "agy"), commandArgs: argsOf("agents-gemini", folder) });
    const env = envOf(entry);
    expect(env.GEMINI_HOME).toEqual({ name: "GEMINI_HOME", value: folder, sensitive: false });
    expect(env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toEqual({ name: "AGY_CLI_FORCE_FILE_TOKEN_STORAGE", value: "1", sensitive: false });
    expect(env.HTTPS_PROXY).toEqual({ name: "HTTPS_PROXY", value: PROXY_VALUE, sensitive: false });
    expect(env.NO_PROXY).toEqual({ name: "NO_PROXY", value: NO_PROXY_VALUE, sensitive: false });
    expect(env.no_proxy).toEqual({ name: "no_proxy", value: NO_PROXY_VALUE, sensitive: false });
    // No gateway variable of agy (agy then uses its gateway mode), no Gemini CLI variable, no vendor key.
    expect(Object.keys(env).sort()).toEqual(ENV_NAMES);
    expect(await readFile(loginFileOf(POOL_ID), "utf8")).toBe(agyPlaceholderLoginText(APP_KEY));
    expect((await stat(loginFileOf(POOL_ID))).mode & 0o777).toBe(0o600);
    // agy needs no settings file in the google form.
    await expect(readFile(settingsFileOf(POOL_ID), "utf8")).rejects.toThrow();
    await expect(readFile(join(home, ".gemini"), "utf8")).rejects.toThrow();
  });

  test("a second run changes nothing; a changed app token or mode rewrites the login file", async () => {
    await run([POOL]);
    expect(await run([POOL])).toEqual([{ id: POOL_ID, status: "current", detail: "agy form: google" }]);
    const file = loginFileOf(POOL_ID);
    const before = await readFile(file, "utf8");
    await chmod(file, 0o644);
    expect(await run([POOL])).toEqual([{ id: POOL_ID, status: "updated", detail: "agy form: google" }]);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(await readFile(file, "utf8")).toBe(before);
    await writeFile(store, `AIS_GATEWAY_APP_AGENTS_GEMINI_TOKEN=${ROTATED_KEY}\n`);
    expect(await run([POOL])).toEqual([{ id: POOL_ID, status: "updated", detail: "agy form: google" }]);
    expect((await loginOf(POOL_ID)).token.access_token).toBe(ROTATED_KEY);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(await run([POOL])).toEqual([{ id: POOL_ID, status: "current", detail: "agy form: google" }]);
  });

  test("HTTPS_PROXY is the connect proxy URL with the user agy; the option wins over the variable, the variable over the gateway base", async () => {
    await run([POOL], { connectProxyUrl: "http://user:pass@proxy.example:47132/" });
    expect(envOf(await entryOf(POOL_ID)).HTTPS_PROXY!.value).toBe("http://agy@proxy.example:47132");
    const saved = process.env.AIS_GATEWAY_CONNECT_PROXY_URL;
    try {
      await resetSettings();
      process.env.AIS_GATEWAY_CONNECT_PROXY_URL = "http://env.example:47132";
      await syncT3Instances({ apps: [POOL], home, env: {}, secretsPath: store, gatewayRoot: ROOT });
      expect(envOf(await entryOf(POOL_ID)).HTTPS_PROXY!.value).toBe("http://agy@env.example:47132");
      await resetSettings();
      await syncT3Instances({ apps: [POOL], home, env: { AIS_GATEWAY_CONNECT_PROXY_URL: "http://map.example:47132" }, secretsPath: store, gatewayRoot: ROOT });
      expect(envOf(await entryOf(POOL_ID)).HTTPS_PROXY!.value).toBe("http://agy@map.example:47132");
      await resetSettings();
      delete process.env.AIS_GATEWAY_CONNECT_PROXY_URL;
      // No option and no variable: the gateway base on the CONNECT port.
      await syncT3Instances({ apps: [POOL], home, env: {}, secretsPath: store, gatewayRoot: ROOT });
      const derived = envOf(await entryOf(POOL_ID));
      expect(derived.HTTPS_PROXY!.value).toBe(PROXY_VALUE);
      expect(derived.NO_PROXY!.value).toBe(NO_PROXY_VALUE);
      expect(derived.no_proxy!.value).toBe(NO_PROXY_VALUE);
      await resetSettings();
      // A gateway base that is no URL gives no proxy URL: no HTTPS_PROXY, and the item says why.
      const [item] = await syncT3Instances({ apps: [POOL], home, env: {}, secretsPath: store, gatewayRoot: "not a url" });
      expect(item!.status).toBe("created");
      expect(item!.detail).toContain("agy form: google");
      expect(item!.detail).toContain("no connect proxy URL known");
      expect(Object.keys(envOf(await entryOf(POOL_ID))).sort()).toEqual(["AGY_CLI_FORCE_FILE_TOKEN_STORAGE", "GEMINI_HOME"]);
    } finally {
      if (saved === undefined) delete process.env.AIS_GATEWAY_CONNECT_PROXY_URL;
      else process.env.AIS_GATEWAY_CONNECT_PROXY_URL = saved;
    }
  });

  test("NO_PROXY and no_proxy carry the public host of the gateway base, the namespace variable and the extra hosts of the sync environment", async () => {
    await syncT3Instances({ apps: [POOL], home, env: { AIS_GATEWAY_NAMESPACE: "stage", AIS_GATEWAY_NO_PROXY_HOSTS: "extra.example" }, secretsPath: store, gatewayRoot: "https://public.example/gateway" });
    const env = envOf(await entryOf(POOL_ID));
    expect(env.NO_PROXY!.value).toBe(env.no_proxy!.value);
    const names = noProxyNames(env.NO_PROXY!.value);
    for (const h of ["public.example", "extra.example", ...serviceNames("stage")]) expect(names).toContain(h);
  });

  test("a pod behind the gate uses the pod binary, the same argument list and environment names, and writes no login file and no key", async () => {
    const tokens = await podTokens();
    expect(await run([PIN], { ...POD, tokenDir: tokens, env: { [GATE]: "1" } })).toEqual([{ id: PIN_ID, status: "created", detail: "agy form: google" }]);
    const entry = await entryOf(PIN_ID);
    expect(entry.config).toEqual({ source: "local", commandPath: "/opt/synthetic/agy", commandArgs: argsOf("t3-gemini-org", folderOf(PIN_ID)) });
    expect(Object.keys(envOf(entry)).sort()).toEqual(ENV_NAMES);
    expect(envOf(entry).HTTPS_PROXY!.value).toBe(PROXY_VALUE);
    await expect(readFile(loginFileOf(PIN_ID), "utf8")).rejects.toThrow();
    expect(JSON.stringify(entry)).not.toContain(APP_KEY);
    expect(await readFile(settingsPath, "utf8")).not.toContain(APP_KEY);
  });

  test("a pod entry names the app in its endpoint argument and its folder in GEMINI_HOME (adapter contract); settings and argv hold no key", async () => {
    // Model of the .cluster t3-agent-adapter: the app is the last path segment of the endpoint argument, the token is the mounted
    // file of that app, and GEMINI_HOME is the folder where the pod shim writes the placeholder login file.
    const tokens = await podTokens();
    await run([PIN], { ...POD, tokenDir: tokens, env: { [GATE]: "1" } });
    const entry = await entryOf(PIN_ID);
    const endpoint = (entry.config.commandArgs as string[]).find((a) => a.startsWith("--cloud_code_endpoint="))!;
    expect(endpoint.replace(/\/+$/, "").split("/").pop()).toBe("t3-gemini-org");
    expect((await readFile(join(tokens, "t3-gemini-org"), "utf8")).trim()).toBe(APP_KEY);
    expect(envOf(entry).GEMINI_HOME!.value).toBe(folderOf(PIN_ID));
    expect(JSON.stringify(entry.config)).not.toContain(APP_KEY);
  });

  test("the endpoint argument is <gateway root>/<app>, with no trailing slash, for an http root and for an https root", async () => {
    for (const root of ["http://gateway.internal.example/gateway/", "https://gw.example/gateway"]) {
      await resetSettings();
      await rm(join(home, ".t3", "gateway"), { recursive: true, force: true });
      await syncT3Instances({ apps: [POOL], home, env: {}, secretsPath: store, gatewayRoot: root, connectProxyUrl: PROXY });
      const args = (await entryOf(POOL_ID)).config.commandArgs as string[];
      expect(args[2]).toBe(`--cloud_code_endpoint=${root.replace(/\/+$/, "")}/agents-gemini`);
    }
  });

  test("a stale .gemini/.env and the settings file of the gateway form are removed on a host and on a pod behind the gate; another settings file stays", async () => {
    for (const pod of [false, true]) {
      const folder = folderOf(PIN_ID);
      const envFile = join(folder, ".gemini", ".env");
      const old = settingsFileOf(PIN_ID);
      await mkdir(join(folder, ".gemini"), { recursive: true });
      await mkdir(join(folder, "antigravity-acp"), { recursive: true });
      await writeFile(envFile, `GEMINI_API_KEY=${APP_KEY}\n`, { mode: 0o600 });
      await writeFile(old, JSON.stringify({ auth: { type: "gateway" }, ui: { theme: "x" } }), { mode: 0o600 });
      const extra = pod ? { ...POD, tokenDir: await podTokens(), env: { [GATE]: "1" } } : {};
      const check = await run([PIN], { ...extra, check: true });
      expect(check[0]!.status).not.toBe("current");
      expect(await readFile(envFile, "utf8")).toContain(APP_KEY);
      expect(JSON.parse(await readFile(old, "utf8")).auth.type).toBe("gateway");
      await run([PIN], extra);
      await expect(readFile(envFile, "utf8")).rejects.toThrow();
      await expect(readFile(old, "utf8")).rejects.toThrow();
      // Only the file of the gateway form goes: a settings file with another auth type is not ours.
      await writeFile(old, JSON.stringify({ auth: { type: "oauth-personal" } }), { mode: 0o600 });
      await run([PIN], extra);
      expect(JSON.parse(await readFile(old, "utf8")).auth.type).toBe("oauth-personal");
      await rm(folder, { recursive: true, force: true });
      await resetSettings();
    }
  });

  test("an entry of the Gemini CLI loses its registry agent id and its gateway variables", async () => {
    const s = await settings();
    s.providerInstances = {
      [POOL_ID]: { driver: "acpRegistry", displayName: "Mine", enabled: true, config: { source: "registry", agentId: "gemini", commandPath: "/old/launcher" }, environment: [{ name: "AGY_LLM_GATEWAY_URL", value: `${ROOT}/agents-gemini`, sensitive: false }, { name: "AGY_LLM_GATEWAY_API_KEY", value: "", sensitive: true, valueRedacted: true }] },
    };
    await writeFile(settingsPath, JSON.stringify(s));
    expect((await run([POOL]))[0]!.status).toBe("updated");
    const entry = await entryOf(POOL_ID);
    expect(entry.displayName).toBe("Mine");
    expect(entry.config).toEqual({ source: "local", commandPath: join(home, ".ais", "npm", "bin", "agy"), commandArgs: argsOf("agents-gemini", folderOf(POOL_ID)) });
    expect(Object.keys(envOf(entry)).sort()).toEqual(ENV_NAMES);
  });

  test("an app with no key is skipped", async () => {
    await writeFile(store, "");
    expect(await run([POOL])).toEqual([{ id: POOL_ID, status: "skipped", detail: "no gateway token for app agents-gemini" }]);
  });

  test("the model sync leaves a Gemini folder alone (agy lists the models itself)", async () => {
    await run([POOL]);
    const seen: string[] = [];
    const results = await syncT3GatewayModels({ home, env: {}, fetch: (async (url: string) => { seen.push(url); return Response.json({}); }) as unknown as typeof fetch });
    expect(results).toEqual([]);
    expect(seen).toEqual([]);
  });
});

describe("gemini sync, gateway form (a pod with no gate: v0.5.144)", () => {
  test("a pod without AIS_GATEWAY_AGY_PASSTHROUGH gets the gateway form: the acp argument, three environment variables, the settings file and no login file", async () => {
    await withGate(async () => {
      const tokens = await podTokens();
      expect(await run([PIN], { ...POD, tokenDir: tokens })).toEqual([{ id: PIN_ID, status: "created", detail: `agy form: gateway (${GATE} is not set)` }]);
      const entry = await entryOf(PIN_ID);
      const folder = folderOf(PIN_ID);
      expect(entry.config).toEqual({ source: "local", commandPath: "/opt/synthetic/agy", commandArgs: ["acp"] });
      const env = envOf(entry);
      expect(Object.keys(env).sort()).toEqual(GATEWAY_ENV_NAMES);
      expect(env.GEMINI_HOME).toEqual({ name: "GEMINI_HOME", value: folder, sensitive: false });
      expect(env.AGY_LLM_GATEWAY_URL).toEqual({ name: "AGY_LLM_GATEWAY_URL", value: `${ROOT}/t3-gemini-org`, sensitive: false });
      expect(env.AGY_ACP_FORCE_FILE_STORAGE).toEqual({ name: "AGY_ACP_FORCE_FILE_STORAGE", value: "1", sensitive: false });
      expect(JSON.parse(await readFile(settingsFileOf(PIN_ID), "utf8"))).toEqual({ auth: { type: "gateway" } });
      expect((await stat(settingsFileOf(PIN_ID))).mode & 0o777).toBe(0o600);
      await expect(readFile(loginFileOf(PIN_ID), "utf8")).rejects.toThrow();
      expect(JSON.stringify(entry)).not.toContain(APP_KEY);
      expect(await readFile(settingsPath, "utf8")).not.toContain(APP_KEY);
    });
  });

  test("the settings file of the gateway form keeps unknown keys, and a second run changes nothing", async () => {
    await withGate(async () => {
      await run([PIN], POD);
      await writeFile(settingsFileOf(PIN_ID), JSON.stringify({ auth: { type: "oauth-personal", extra: 1 }, ui: { theme: "x" } }), { mode: 0o600 });
      expect((await run([PIN], POD))[0]!.status).toBe("updated");
      expect(JSON.parse(await readFile(settingsFileOf(PIN_ID), "utf8"))).toEqual({ auth: { type: "gateway", extra: 1 }, ui: { theme: "x" } });
      expect(await run([PIN], POD)).toEqual([{ id: PIN_ID, status: "current", detail: `agy form: gateway (${GATE} is not set)` }]);
    });
  });

  test("the gate reads the env map first, then the process environment; only the value 1 opens it", async () => {
    await withGate(async () => {
      const tokens = await podTokens();
      for (const value of ["true", "0", "yes"]) {
        await resetSettings();
        await run([PIN], { ...POD, tokenDir: tokens, env: { [GATE]: value } });
        expect((await entryOf(PIN_ID)).config.commandArgs).toEqual(["acp"]);
      }
      await resetSettings();
      await run([PIN], { ...POD, tokenDir: tokens, env: { [GATE]: "1" } });
      expect((await entryOf(PIN_ID)).config.commandArgs).toEqual(argsOf("t3-gemini-org", folderOf(PIN_ID)));
    });
    await withGate(async () => {
      await resetSettings();
      const tokens = await podTokens();
      const [item] = await run([PIN], { ...POD, tokenDir: tokens });
      expect(item!.detail).toBe("agy form: google");
      expect((await entryOf(PIN_ID)).config.commandArgs).toEqual(argsOf("t3-gemini-org", folderOf(PIN_ID)));
    }, "1");
  });

  test("when the gate opens, a pod entry moves from the gateway form to the google form: arguments, environment and files", async () => {
    await withGate(async () => {
      await run([PIN], POD);
      expect(JSON.parse(await readFile(settingsFileOf(PIN_ID), "utf8")).auth.type).toBe("gateway");
      const [item] = await run([PIN], { ...POD, env: { [GATE]: "1" } });
      expect(item!).toEqual({ id: PIN_ID, status: "updated", detail: "agy form: google" });
      const entry = await entryOf(PIN_ID);
      expect(entry.config.commandArgs).toEqual(argsOf("t3-gemini-org", folderOf(PIN_ID)));
      expect(Object.keys(envOf(entry)).sort()).toEqual(ENV_NAMES);
      await expect(readFile(settingsFileOf(PIN_ID), "utf8")).rejects.toThrow();
      await expect(readFile(loginFileOf(PIN_ID), "utf8")).rejects.toThrow();
    });
  });
});

describe("T3 instance audit, gemini", () => {
  const one = async (extra: Partial<Parameters<typeof auditT3Instances>[0]> = {}) => (await audit([POOL], extra))[0]!;
  /** Changes the entry, audits it, then lets the sync write it again. */
  const withEntry = async (change: (entry: Entry, s: { providerInstances: Record<string, Entry> }) => void): Promise<Awaited<ReturnType<typeof one>>> => {
    const s = await settings();
    change(s.providerInstances[POOL_ID]!, s);
    await writeFile(settingsPath, JSON.stringify(s));
    const row = await one();
    await run([POOL]);
    return row;
  };
  const writeLogin = (value: unknown): Promise<void> => writeFile(loginFileOf(POOL_ID), JSON.stringify(value));
  /** A pod in the gateway form, its token in the token folder. */
  const gatewayPod = async (): Promise<string> => {
    const tokens = await podTokens();
    await withGate(async () => {
      await run([POOL], { ...POD, tokenDir: tokens });
    });
    return tokens;
  };

  test("passes for a pool instance and a pin instance on a host (google form), and prints no key", async () => {
    await run([POOL, PIN]);
    const rows = await audit([POOL, PIN]);
    expect(rows.map((r) => [r.id, r.verdict, r.host, r.tokenSource])).toEqual([
      [PIN_ID, "pass", "gw.example", "gateway app t3-gemini-org"],
      [POOL_ID, "pass", "gw.example", "gateway app agents-gemini"],
    ]);
    expect(rows.find((r) => r.id === POOL_ID)!.fingerprint).toHaveLength(6);
    const text = rows.map(auditLine).join("\n");
    expect(text).not.toContain(APP_KEY);
    expect(text).toContain("driver=acpRegistry");
  });

  test("the placeholder alone is the token evidence of a host instance", async () => {
    await run([POOL]);
    expect(await one()).toMatchObject({ verdict: "pass", tokenSource: "gateway app agents-gemini" });
    await rm(loginFileOf(POOL_ID));
    const row = await one();
    expect(row).toMatchObject({ verdict: "fail", tokenSource: "none" });
    expect(row.reason).toContain("no gateway token");
  });

  test("a pod instance without a placeholder takes its token evidence from the token folder", async () => {
    const tokens = await podTokens();
    await run([POOL], { ...POD, tokenDir: tokens, env: { [GATE]: "1" } });
    expect(await one({ tokenDir: tokens })).toMatchObject({ verdict: "pass", tokenSource: "gateway app agents-gemini" });
    expect(await one()).toMatchObject({ verdict: "fail", tokenSource: "none" });
  });

  test("fails for a Google-shaped token in the login file", async () => {
    await run([POOL]);
    const good = await loginOf(POOL_ID);
    for (const token of [{ ...good.token, access_token: "ya29.SYNTHETIC_FIXTURE_access" }, { ...good.token, refresh_token: "1//SYNTHETIC_FIXTURE_refresh" }]) {
      await writeLogin({ ...good, token });
      const row = await one();
      expect(row.verdict).toBe("fail");
      expect(row.reason).toContain("the login file holds a Google token");
      expect(row.reason).not.toContain("SYNTHETIC_FIXTURE");
    }
  });

  test("fails when the login file is not the gateway placeholder", async () => {
    await run([POOL]);
    const good = await loginOf(POOL_ID);
    await writeLogin({ ...good, token: { ...good.token, refresh_token: "SYNTHETIC_FIXTURE_other_refresh" } });
    expect((await one()).reason).toContain("the login file is not the gateway placeholder");
    await writeLogin({ ...good, token: { ...good.token, access_token: "SYNTHETIC_FIXTURE_vendor_key" } });
    const row = await one();
    expect(row.reason).toContain("a key without the gateway prefix");
    expect(row.reason).toContain("the login file is not the gateway placeholder");
    expect(row.tokenSource).toBe("none");
  });

  test("fails for another login file in an agy folder or the legacy Gemini CLI folder", async () => {
    await run([POOL]);
    const root = folderOf(POOL_ID);
    for (const other of [join(root, "antigravity-cli", "oauth_creds.json"), join(root, "antigravity-acp", "credentials.json"), join(root, ".gemini", "oauth_creds.json")]) {
      await mkdir(join(other, ".."), { recursive: true });
      await writeFile(other, "{}");
      const row = await one();
      expect(row.verdict).toBe("fail");
      expect(row.reason).toContain("another Google login file");
      await rm(other);
    }
    expect((await one()).verdict).toBe("pass");
  });

  test("fails while the settings file of the gateway form selects the gateway auth type", async () => {
    await run([POOL]);
    await mkdir(join(settingsFileOf(POOL_ID), ".."), { recursive: true });
    await writeFile(settingsFileOf(POOL_ID), JSON.stringify({ auth: { type: "gateway" } }));
    const row = await one();
    expect(row.verdict).toBe("fail");
    expect(row.reason).toContain("antigravity-acp/settings.json selects the gateway auth type");
    await writeFile(settingsFileOf(POOL_ID), JSON.stringify({ auth: { type: "oauth-personal" } }));
    expect((await one()).verdict).toBe("pass");
  });

  test("fails for wrong arguments (a mix of the two forms fails here)", async () => {
    await run([POOL]);
    const folder = folderOf(POOL_ID);
    const expected = "acp --disable-telemetry --cloud_code_endpoint=<URL> --gemini-dir=<instance folder>";
    for (const commandArgs of [["acp", "--disable-telemetry"], argsOf("agents-gemini", folder).slice(0, 3), ["acp", "--cloud_code_endpoint=" + ROOT + "/agents-gemini", "--disable-telemetry", `--gemini-dir=${folder}`], argsOf("agents-gemini", join(home, "elsewhere"))]) {
      const row = await withEntry((entry) => {
        entry.config = { ...entry.config, commandArgs };
      });
      expect(row.verdict).toBe("fail");
      expect(row.reason).toContain(`commandArgs is not ${expected}`);
    }
    expect((await one()).verdict).toBe("pass");
  });

  test("fails for a missing file-storage variable, a gateway variable, no HTTPS_PROXY, a proxy URL without the user agy, or no NO_PROXY", async () => {
    await run([POOL]);
    const without = (name: string) => (entry: Entry): void => {
      entry.environment = entry.environment.filter((e) => e.name !== name);
    };
    let row = await withEntry(without("AGY_CLI_FORCE_FILE_TOKEN_STORAGE"));
    expect(row.reason).toContain("AGY_CLI_FORCE_FILE_TOKEN_STORAGE is not set");
    row = await withEntry((entry) => {
      entry.environment.push({ name: "AGY_LLM_GATEWAY_URL", value: `${ROOT}/agents-gemini`, sensitive: false });
    });
    expect(row.reason).toContain("the entry holds AGY_LLM_GATEWAY_URL (agy then uses its gateway mode)");
    row = await withEntry((entry) => {
      entry.environment.push({ name: "AGY_LLM_GATEWAY_API_KEY", value: "", sensitive: true, valueRedacted: true });
    });
    expect(row.reason).toContain("the entry holds AGY_LLM_GATEWAY_API_KEY (agy then uses its gateway mode)");
    row = await withEntry((entry) => {
      entry.environment = entry.environment.map((e) => (e.name === "HTTPS_PROXY" ? { ...e, value: PROXY } : e));
    });
    expect(row.reason).toContain("HTTPS_PROXY has no user agy");
    // Without the proxy, agy sends the app token to Google with its own calls. NO_PROXY keeps the calls to the gateway app direct.
    row = await withEntry(without("HTTPS_PROXY"));
    expect(row.verdict).toBe("fail");
    expect(row.reason).toContain("HTTPS_PROXY is not set");
    row = await withEntry(without("NO_PROXY"));
    expect(row.verdict).toBe("fail");
    expect(row.reason).toContain("NO_PROXY is not set");
    row = await withEntry(without("no_proxy"));
    expect(row.verdict).toBe("fail");
    expect(row.reason).toContain("no_proxy is not set");
  });

  test("fails when NO_PROXY or no_proxy lacks a required name: the gateway host, a Service name, a cluster suffix or a loopback name", async () => {
    await run([POOL]);
    const setValue = (name: string, value: string) => (entry: Entry): void => {
      entry.environment = entry.environment.map((e) => (e.name === name ? { ...e, value } : e));
    };
    // The earlier value: the gateway app host only.
    let row = await withEntry(setValue("NO_PROXY", "gw.example"));
    expect(row.verdict).toBe("fail");
    expect(row.reason).toContain("NO_PROXY lacks ais-gateway, ais-gateway-connect, .svc, .cluster.local, localhost, 127.0.0.1, ::1");
    expect(row.reason).not.toContain("no_proxy lacks");
    row = await withEntry(setValue("no_proxy", NO_PROXY_VALUE.replace("localhost,", "").replace("gw.example,", "")));
    expect(row.reason).toContain("no_proxy lacks gw.example, localhost");
    // Case and spaces do not matter; an extra name does not fail.
    row = await withEntry(setValue("NO_PROXY", ` ${NO_PROXY_VALUE.toUpperCase()}, extra.example `));
    expect(row.verdict).toBe("pass");
  });

  test("fails when NO_PROXY or no_proxy holds `*` or an entry that matches a Google host of the CONNECT block list", async () => {
    await run([POOL]);
    const setValue = (name: string, value: string) => (entry: Entry): void => {
      entry.environment = entry.environment.map((e) => (e.name === name ? { ...e, value } : e));
    };
    for (const bad of ["*", G_TLD, `.${G_SUFFIX}`, G_SUFFIX, `*.${G_SUFFIX}`, G_WWW, `${G_WWW}:443`]) {
      let row = await withEntry(setValue("NO_PROXY", `${NO_PROXY_VALUE},${bad}`));
      expect(row.verdict).toBe("fail");
      expect(row.reason).toContain(`NO_PROXY holds ${bad} (agy would then call Google direct`);
      expect(row.reason).not.toContain("no_proxy holds");
      row = await withEntry(setValue("no_proxy", `${NO_PROXY_VALUE},${bad}`));
      expect(row.verdict).toBe("fail");
      expect(row.reason).toContain(`no_proxy holds ${bad}`);
    }
    // Names next to a Google host, and the other Google names, do not fail.
    const row = await withEntry(setValue("NO_PROXY", `${NO_PROXY_VALUE},x.${G_SUFFIX},my${G_SUFFIX}`));
    expect(row.verdict).toBe("pass");
  });

  test("fails when NO_PROXY or no_proxy holds an entry that is not strict, and names it cut and escaped", async () => {
    await run([POOL]);
    const setValue = (name: string, value: string) => (entry: Entry): void => {
      entry.environment = entry.environment.map((e) => (e.name === name ? { ...e, value } : e));
    };
    // Go reads each of these in a way that the strict model does not: an empty port, a bracketed name, U+0085 (Go trims it), a fullwidth name (Go maps it with IDNA).
    const fullwidth = (s: string): string => [...s].map((c) => (c === "." ? "\uFF0E" : String.fromCharCode(c.charCodeAt(0) + 0xfee0))).join("");
    for (const bad of [`${G_SUFFIX}:`, `[${G_SUFFIX}]:`, "\u0085*", fullwidth(`.${G_SUFFIX}`)]) {
      let row = await withEntry(setValue("NO_PROXY", `${NO_PROXY_VALUE},${bad}`));
      expect(row.verdict).toBe("fail");
      expect(row.reason).toContain("NO_PROXY holds ");
      expect(row.reason).toContain("(not a strict entry");
      expect(row.reason).toContain(shown(bad));
      expect(row.reason).not.toContain("no_proxy holds");
      row = await withEntry(setValue("no_proxy", `${bad},${NO_PROXY_VALUE}`));
      expect(row.verdict).toBe("fail");
      expect(row.reason).toContain("no_proxy holds ");
    }
    // A non-ASCII entry is written as an escape, never raw.
    expect(shown("\u0085*")).toBe('"\\u0085*"');
    // A clean synced value, also with extra strict entries, still passes.
    let row = await withEntry(setValue("NO_PROXY", `${NO_PROXY_VALUE},extra.example,${IP4}:80,[::1]:80`));
    expect(row.verdict).toBe("pass");
    row = await withEntry(setValue("NO_PROXY", NO_PROXY_VALUE));
    expect(row.verdict).toBe("pass");
    // An entry with a password is cut before the audit prints it.
    row = await withEntry(setValue("NO_PROXY", `${NO_PROXY_VALUE},u:${PW}@host.example/x`));
    expect(row.verdict).toBe("fail");
    expect(row.reason).toContain("(not a strict entry");
    expect(row.reason).not.toContain(PW);
  });

  test("the audit reason shows no password, token or fragment of a pasted NO_PROXY entry", async () => {
    await run([POOL]);
    const setValue = (name: string, value: string) => (entry: Entry): void => {
      entry.environment = entry.environment.map((e) => (e.name === name ? { ...e, value } : e));
    };
    for (const [name, paste] of PASTES) {
      for (const spelling of ["NO_PROXY", "no_proxy"]) {
        const row = await withEntry(setValue(spelling, `${NO_PROXY_VALUE},${paste}`));
        expect(row.verdict, name).toBe("fail");
        const reason = (row.reason ?? "").toLowerCase();
        expect(reason, name).not.toContain("synthetic");
        expect(reason, name).not.toContain("fixture");
      }
    }
    // The position stands in for the text when the list holds an `@`; a list without one keeps the cut text.
    let row = await withEntry(setValue("NO_PROXY", `${NO_PROXY_VALUE},u:pa,${PW}@host.example`));
    expect(row.reason).toContain('(not shown: the list holds "@")');
    expect(row.reason).toMatch(/entry \d+ \(not shown/);
    row = await withEntry(setValue("NO_PROXY", `${NO_PROXY_VALUE},host.example:${PW}`));
    expect(row.reason).toContain('NO_PROXY holds "host.example:..."');
    expect((await one()).verdict).toBe("pass");
  });

  test("fails when NO_PROXY or no_proxy has a value that is not a string, and says so", async () => {
    await run([POOL]);
    for (const name of ["NO_PROXY", "no_proxy"]) {
      for (const value of [42, ["x"], undefined]) {
        const row = await withEntry((entry) => {
          entry.environment = entry.environment.map((e) => (e.name === name ? ({ name, value, sensitive: false } as unknown as EnvVar) : e));
        });
        expect(row.verdict).toBe("fail");
        expect(row.reason).toContain(`${name} is not a string, the audit cannot check it`);
        expect(row.reason).not.toContain(`${name} is redacted`);
      }
    }
    expect((await one()).verdict).toBe("pass");
  });

  test("fails when an entry names HTTPS_PROXY or https_proxy twice", async () => {
    await run([POOL]);
    for (const name of ["HTTPS_PROXY", "https_proxy"]) {
      // An empty value first and the synced value last: the audit reads the last one, so the entry fails on the repeat.
      const row = await withEntry((entry) => {
        entry.environment = [{ name, value: "", sensitive: false }, ...entry.environment, ...(name === "https_proxy" ? [{ name, value: PROXY_VALUE, sensitive: false }] : [])];
      });
      expect(row.verdict).toBe("fail");
      expect(row.reason).toContain(`${name} is set more than once`);
    }
    expect((await one()).verdict).toBe("pass");
  });

  test("fails when NO_PROXY or no_proxy is redacted: the audit cannot check it", async () => {
    await run([POOL]);
    for (const name of ["NO_PROXY", "no_proxy"]) {
      const row = await withEntry((entry) => {
        entry.environment = entry.environment.map((e) => (e.name === name ? ({ name, value: "", sensitive: true, valueRedacted: true } as EnvVar) : e));
      });
      expect(row.verdict).toBe("fail");
      expect(row.reason).toContain(`${name} is redacted, the audit cannot check it`);
      expect(row.reason).not.toContain(`${name} is not set`);
    }
    expect((await one()).verdict).toBe("pass");
  });

  test("fails when an entry names NO_PROXY or no_proxy twice", async () => {
    await run([POOL]);
    for (const name of ["NO_PROXY", "no_proxy"]) {
      // `*` first and the clean synced value last: the audit reads the last one, so the entry fails on the repeat.
      const row = await withEntry((entry) => {
        entry.environment = [{ name, value: "*", sensitive: false }, ...entry.environment];
      });
      expect(row.verdict).toBe("fail");
      expect(row.reason).toContain(`${name} is set more than once`);
    }
    expect((await one()).verdict).toBe("pass");
  });

  test("fails for a direct instance: another host in the endpoint argument and a vendor key in the login file", async () => {
    await run([POOL]);
    const entry = await entryOf(POOL_ID);
    const s = await settings();
    s.providerInstances[POOL_ID] = { ...entry, config: { ...entry.config, commandArgs: ["acp", "--disable-telemetry", "--cloud_code_endpoint=https://vendor.example/v1beta", `--gemini-dir=${folderOf(POOL_ID)}`] } };
    await writeFile(settingsPath, JSON.stringify(s));
    await writeLogin({ token: { access_token: "SYNTHETIC_FIXTURE_vendor_key", refresh_token: AGY_PLACEHOLDER_REFRESH }, auth_method: "consumer" });
    const row = await one();
    expect(row).toMatchObject({ verdict: "fail", host: "vendor.example", tokenSource: "none" });
    expect(row.reason).toContain("base URL host is not the gateway host (vendor.example)");
    expect(row.reason).toContain("a key without the gateway prefix");
  });

  test("fails when the endpoint argument names another app of the gateway", async () => {
    await run([POOL]);
    const row = await withEntry((entry) => {
      entry.config = { ...entry.config, commandArgs: argsOf("another-app", folderOf(POOL_ID)) };
    });
    expect(row.reason).toContain("base URL does not name app agents-gemini");
  });

  test("passes the gateway form of a pod: the URL variable names the app, the settings select gateway, no login file", async () => {
    const tokens = await gatewayPod();
    expect(await one({ tokenDir: tokens })).toMatchObject({ verdict: "pass", host: "gw.example", tokenSource: "gateway app agents-gemini" });
    expect(await auditLine(await one({ tokenDir: tokens }))).not.toContain(APP_KEY);
    // Without the token folder the instance has no token evidence.
    expect(await one()).toMatchObject({ verdict: "fail", tokenSource: "none" });
  });

  test("fails the gateway form without the gateway auth type, with a login file (the placeholder path included), with a variable of the google form, or with another app in its URL", async () => {
    const tokens = await gatewayPod();
    const again = () => run([POOL], { ...POD, tokenDir: tokens });
    const settingsFile = settingsFileOf(POOL_ID);
    await writeFile(settingsFile, JSON.stringify({ auth: { type: "oauth-personal" } }));
    let row = await one({ tokenDir: tokens });
    expect(row.verdict).toBe("fail");
    expect(row.reason).toContain("auth type is not gateway (oauth-personal)");
    await again();
    for (const login of [loginFileOf(POOL_ID), join(folderOf(POOL_ID), "antigravity-acp", "oauth_creds.json")]) {
      await mkdir(join(login, ".."), { recursive: true });
      await writeFile(login, agyPlaceholderLoginText(APP_KEY));
      row = await one({ tokenDir: tokens });
      expect(row.verdict).toBe("fail");
      expect(row.reason).toContain("a login file exists (the gateway form holds none)");
      expect(row.reason).not.toContain("another Google login file");
      await rm(login);
    }
    await again();
    const s = await settings();
    const entry = s.providerInstances[POOL_ID] as Entry;
    s.providerInstances[POOL_ID] = { ...entry, environment: [...entry.environment, { name: "AGY_CLI_FORCE_FILE_TOKEN_STORAGE", value: "1", sensitive: false }, { name: "HTTPS_PROXY", value: PROXY_VALUE, sensitive: false }] };
    await writeFile(settingsPath, JSON.stringify(s));
    row = await one({ tokenDir: tokens });
    expect(row.verdict).toBe("fail");
    expect(row.reason).toContain("the gateway form holds variables of the google form (AGY_CLI_FORCE_FILE_TOKEN_STORAGE, HTTPS_PROXY)");
    await again();
    row = await withEntry((e) => {
      e.environment = e.environment.map((v) => (v.name === "AGY_LLM_GATEWAY_URL" ? { ...v, value: `${ROOT}/another-app` } : v));
    });
    expect(row.reason).toContain("base URL does not name app agents-gemini");
    expect(await one({ tokenDir: tokens })).toMatchObject({ verdict: "pass" });
  });

  test("fails for an instance that is missing", async () => {
    expect(await one()).toMatchObject({ verdict: "fail", reason: "instance is not in settings.json" });
  });
});

describe("agy upgrade", () => {
  test("UPGRADE_SPECS has the pinned agy tarball and no npm package", () => {
    const spec = UPGRADE_SPECS.find((s) => s.cfg.toolName === "agy");
    expect(spec).toMatchObject({ installer: "agy-tarball", cfg: { realBinaryName: "agy" } });
    expect(spec?.npmPackage).toBeUndefined();
    expect(UPGRADE_SPECS.some((s) => s.npmPackage === "@google/gemini-cli")).toBe(false);
  });
  test("it is planned with a gemini T3 instance and skipped without one", async () => {
    const spec = UPGRADE_SPECS.find((s) => s.cfg.toolName === "agy")!;
    const none = await planUpgrades([spec], async () => false);
    expect(none.planned).toEqual([]);
    expect(await hasGeminiT3Instance({ home, env: {} })).toBe(false);
    await run([POOL]);
    expect(await hasGeminiT3Instance({ home, env: {} })).toBe(true);
    const plan = await planUpgrades([{ ...spec, presence: () => hasGeminiT3Instance({ home, env: {} }) }], async () => false);
    expect(plan.planned.map((p) => p.spec.cfg.toolName)).toEqual(["agy"]);
  });
  test("a host whose T3 settings hold a native gemini instance counts the same as one with an -acp instance", async () => {
    const w = async (ids: string[]) => writeFile(settingsPath, JSON.stringify({ providerInstances: Object.fromEntries(ids.map((id) => [id, { driver: "antigravity" }])) }));
    await w(["t3-gemini-pool"]);
    expect(await hasGeminiT3Instance({ home, env: {} })).toBe(true);
    await w(["t3-gemini-org"]);
    expect(await hasGeminiT3Instance({ home, env: {} })).toBe(true);
    await w(["t3-gemini-org-acp"]);
    expect(await hasGeminiT3Instance({ home, env: {} })).toBe(true);
    // Not Gemini instances: a usage twin and other tools.
    await w(["t3-gemini-org-usage", "t3-kimi-org-acp", "t3-kimi-org"]);
    expect(await hasGeminiT3Instance({ home, env: {} })).toBe(false);
  });
});
