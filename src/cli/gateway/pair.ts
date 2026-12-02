import http from "node:http";
import net from "node:net";
import { boolFlag, stringFlag, type ParsedArgs } from "../args.ts";
import { CliUsageError } from "../errors.ts";
import { openGrant, generateKeyPair, keyText, newNonce, lanSasCode, PairCryptoError, sasCode, type DeviceKeyPair, type SealedGrant } from "../../pair/crypto.ts";
import { LAN_PUSH_PATH, PAIR_CGNAT_ENV, pickLanAddresses } from "../../pair/lan-target.ts";
import { encodePayload, LAN_PORT_MAX, LAN_PORT_MIN, validGatewayUrl } from "../../pair/payload.ts";
import { parseToken } from "../../gateway/tokens.ts";
import { appendSecretsFile, defaultSecretsPath, readSecretsKey } from "./secrets-file.ts";
import { renderQr } from "./qr-terminal.ts";

/** `ais gateway pair`: pairs this machine with a gateway without any setup on the gateway side (docs/agents/gateway.md, "Device pairing"). */

export const PROXY_URL_KEY = "AIS_GATEWAY_PROXY_URL";
export const DEVICE_TOKEN_KEY = "AIS_GATEWAY_DEVICE_TOKEN";
const DEFAULT_TIMEOUT_S = 300;
const MIN_TIMEOUT_S = 30;
const MAX_TIMEOUT_S = 600;
const POLL_MS = 2000;
const MAX_PUSH_BYTES = 16 * 1024;

export interface PairCliDeps {
  fetch: typeof fetch;
  out: (line: string) => void;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /** Asks the person to type one of `accepted` (compared without case and outer spaces). True only on such an answer; an empty line, anything else and a closed input refuse. */
  confirm: (question: string, accepted: readonly string[]) => Promise<boolean>;
  /** The gateway URL and device token that this machine already holds (the secrets file, else the environment). */
  existing: () => Promise<{ proxyUrl?: string; deviceToken?: string }>;
  /** Writes the two secrets (mode 0600). Returns the file path. */
  save: (proxyUrl: string, deviceToken: string) => Promise<string>;
  /** The private LAN addresses of this machine that may go in a QR. */
  addresses: () => string[];
  /** Opens the LAN listener. */
  listen: (ips: string[], port: number, handler: PushHandler) => Promise<LanListener>;
}

export interface LanListener {
  port: number;
  /** The addresses that bound. */
  ips: string[];
  close(): Promise<void>;
}

/** Answers one push: a status and a JSON body. */
export type PushHandler = (bodyText: string) => { status: number; body: unknown };

export async function defaultSave(proxyUrl: string, deviceToken: string, secretsPath?: string): Promise<string> {
  const path = secretsPath ?? defaultSecretsPath();
  await appendSecretsFile(PROXY_URL_KEY, proxyUrl, path);
  await appendSecretsFile(DEVICE_TOKEN_KEY, deviceToken, path);
  return path;
}

/** True only when the typed line is one of `accepted`: Enter alone never confirms. */
export const acceptsAnswer = (typed: string, accepted: readonly string[]): boolean => {
  const t = typed.trim().toLowerCase();
  return t !== "" && accepted.some((a) => a.toLowerCase() === t);
};

function readLine(question: string, accepted: readonly string[]): Promise<boolean> {
  process.stdout.write(`${question} `);
  return new Promise((resolve) => {
    const onData = (chunk: Buffer): void => {
      process.stdin.off("data", onData);
      process.stdin.pause();
      resolve(acceptsAnswer(chunk.toString("utf8").split("\n")[0] ?? "", accepted));
    };
    process.stdin.once("end", () => resolve(false));
    process.stdin.on("data", onData);
    process.stdin.resume();
  });
}

/** One HTTP server per address on one port (a socket per LAN address, never a wildcard bind). */
export async function listenOnAddresses(ips: string[], port: number, handler: PushHandler): Promise<LanListener> {
  const servers: http.Server[] = [];
  const bound: string[] = [];
  let chosen = port;
  const serve = (): http.Server =>
    http.createServer((req, res) => {
      const reply = (status: number, body: unknown): void => {
        res.writeHead(status, { "content-type": "application/json", connection: "close" });
        res.end(JSON.stringify(body));
      };
      if (req.method !== "POST" || req.url !== LAN_PUSH_PATH) return reply(404, { ok: false });
      const chunks: Buffer[] = [];
      let size = 0;
      req.on("data", (c: Buffer) => {
        size += c.length;
        if (size > MAX_PUSH_BYTES) {
          reply(413, { ok: false });
          req.destroy();
          return;
        }
        chunks.push(c);
      });
      req.on("end", () => {
        if (size > MAX_PUSH_BYTES) return;
        const r = handler(Buffer.concat(chunks).toString("utf8"));
        reply(r.status, r.body);
      });
    });
  for (const ip of ips) {
    const server = serve();
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen({ host: ip, port: chosen }, () => {
          server.off("error", reject);
          resolve();
        });
      });
    } catch {
      server.close();
      continue;
    }
    chosen = (server.address() as net.AddressInfo).port;
    servers.push(server);
    bound.push(ip);
  }
  return {
    port: chosen,
    ips: bound,
    close: () => Promise.all(servers.map((s) => new Promise<void>((r) => s.close(() => r())))).then(() => undefined),
  };
}

/** What this machine holds already: the secrets file, then (for the default file only) the environment that loaded it. */
export async function readExisting(secretsPath?: string): Promise<{ proxyUrl?: string; deviceToken?: string }> {
  const env = secretsPath === undefined ? process.env : {};
  const path = secretsPath ?? defaultSecretsPath();
  const proxyUrl = (await readSecretsKey(PROXY_URL_KEY, path)) ?? env[PROXY_URL_KEY];
  const deviceToken = (await readSecretsKey(DEVICE_TOKEN_KEY, path)) ?? env[DEVICE_TOKEN_KEY];
  return { ...(proxyUrl ? { proxyUrl } : {}), ...(deviceToken ? { deviceToken } : {}) };
}

const defaultDeps = (): PairCliDeps => ({
  fetch,
  out: (line) => console.info(line),
  now: () => Date.now(),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  confirm: readLine,
  save: defaultSave,
  existing: () => readExisting(),
  addresses: () => pickLanAddresses(process.env[PAIR_CGNAT_ENV]?.trim() === "1"),
  listen: listenOnAddresses,
});

interface Grant {
  gateway: string;
  token: string;
  device: string;
}

/** Reads the opened grant text. Throws a short message for anything that is not a usable grant. */
function parseGrant(plaintext: Uint8Array): Grant {
  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder().decode(plaintext));
  } catch {
    throw new Error("the grant is not JSON");
  }
  const g = raw as { v?: unknown; gateway?: unknown; token?: unknown; device?: unknown };
  if (g?.v !== 1 || typeof g.gateway !== "string" || !validGatewayUrl(g.gateway) || typeof g.token !== "string" || !parseToken(g.token) || typeof g.device !== "string") throw new Error("the grant is not valid");
  return { gateway: g.gateway, token: g.token, device: g.device };
}

function showQr(deps: PairCliDeps, qr: string, sas: string | undefined, invert: boolean, lines: string[]): void {
  deps.out(renderQr(qr, { invert }));
  if (sas !== undefined) deps.out(`Verification code: ${sas}`);
  for (const l of lines) deps.out(l);
}

function timeoutSeconds(flag: string | undefined): number {
  if (flag === undefined) return DEFAULT_TIMEOUT_S;
  const n = Number(flag);
  if (!Number.isInteger(n) || n < MIN_TIMEOUT_S || n > MAX_TIMEOUT_S) throw new CliUsageError(`--timeout must be a whole number of seconds from ${MIN_TIMEOUT_S} to ${MAX_TIMEOUT_S}`);
  return n;
}

const sameUrl = (a: string, b: string): boolean => a.trim().replace(/\/+$/, "") === b.trim().replace(/\/+$/, "");

/** A device gives up its own binding with its own token. Best effort: false on any failure. */
async function revokeSelf(deps: PairCliDeps, gateway: string, token: string): Promise<boolean> {
  if (!validGatewayUrl(gateway)) return false;
  try {
    const res = await deps.fetch(`${gateway.replace(/\/+$/, "")}/api/device/revoke`, { method: "POST", headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10_000) });
    return res.ok;
  } catch {
    return false;
  }
}

/** Ends the binding of a grant that this machine refuses, so it does not stay usable. Says how to do it by hand when that fails. */
async function discardGrant(deps: PairCliDeps, grant: Grant): Promise<void> {
  if (await revokeSelf(deps, grant.gateway, grant.token)) deps.out(`Refused. Nothing was saved. The device ${grant.device} is revoked.`);
  else deps.out(`Refused. Nothing was saved. Revoke the device ${grant.device} in the console.`);
}

async function finish(deps: PairCliDeps, grant: Grant): Promise<void> {
  const before = await deps.existing();
  // Replacing the gateway address changes where every ais command on this machine goes: ask first, in words.
  if (before.proxyUrl !== undefined && !sameUrl(before.proxyUrl, grant.gateway)) {
    deps.out(`This machine already uses ${PROXY_URL_KEY}=${before.proxyUrl}. Pairing would replace it with ${grant.gateway}.`);
    if (!(await deps.confirm("Type y to replace it, or anything else to keep the current gateway:", ["y", "yes"]))) {
      await discardGrant(deps, grant);
      throw new Error("pairing refused: the existing gateway was kept");
    }
  }
  const path = await deps.save(grant.gateway, grant.token);
  // No secret is printed: the device name and the file only.
  deps.out(`Paired as ${grant.device}. Saved ${PROXY_URL_KEY} and ${DEVICE_TOKEN_KEY} to ${path}.`);
  // The old device token is replaced, not revoked, by the save: end its binding so it does not stay usable.
  if (before.deviceToken !== undefined && before.deviceToken !== grant.token && before.proxyUrl !== undefined) {
    if (await revokeSelf(deps, before.proxyUrl, before.deviceToken)) deps.out("The previous device binding on that gateway is revoked.");
    else deps.out(`The previous device binding on ${before.proxyUrl} could not be revoked from here (it may be revoked already). Revoke it in the console, from the device list.`);
  }
}

/** The remote mode: the gateway is named, the console approves in the browser, and this process polls for the sealed grant. */
export async function pairRemote(gatewayUrl: string, label: string, timeoutS: number, invert: boolean, deps: PairCliDeps): Promise<void> {
  if (!validGatewayUrl(gatewayUrl)) throw new CliUsageError("--gateway must be an http or https URL with no credentials, query or fragment");
  const base = gatewayUrl.replace(/\/+$/, "");
  const keys: DeviceKeyPair = generateKeyPair();
  const pub = keyText(keys.pub);
  const nonce = newNonce();
  const res = await deps.fetch(`${base}/api/pair/start`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ label, pub, nonce }), signal: AbortSignal.timeout(10_000) });
  if (res.status === 429) throw new Error("the gateway asked for fewer pairing requests; wait a minute and try again");
  if (!res.ok) throw new Error(`the gateway refused the pairing request (HTTP ${res.status})`);
  const started = (await res.json()) as { id?: unknown; pollSecret?: unknown; expiresAt?: unknown };
  if (typeof started.id !== "string" || typeof started.pollSecret !== "string" || typeof started.expiresAt !== "string") throw new Error("the gateway answered with an unexpected pairing reply");
  const expiresMs = Math.min(Date.parse(started.expiresAt), deps.now() + timeoutS * 1000);
  const qr = encodePayload({ m: "remote", g: base, s: started.id, exp: Math.floor(expiresMs / 1000) });
  const sas = sasCode("remote", pub, `${started.id}|${nonce}`);
  showQr(deps, qr, sas, invert, ["Scan the code with the console, or paste the text below there, then type the verification code and choose the apps.", qr, "Waiting for approval (Ctrl-C to cancel)..."]);
  while (deps.now() < expiresMs) {
    await deps.sleep(POLL_MS);
    const r = await deps.fetch(`${base}/api/pair/poll`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: started.id, pollSecret: started.pollSecret }), signal: AbortSignal.timeout(10_000) });
    if (r.status === 202 || r.status === 429) continue;
    if (r.status === 404 || r.status === 410) throw new Error(r.status === 410 ? "the pairing ended (expired, or the device was revoked)" : "the pairing is gone (a wrong verification code ends it); start again");
    if (!r.ok) throw new Error(`the gateway answered the poll with HTTP ${r.status}`);
    const answer = (await r.json()) as { sealed?: SealedGrant };
    if (!answer.sealed) throw new Error("the gateway answered with an unexpected poll reply");
    let grant: Grant;
    try {
      grant = parseGrant(openGrant({ mode: "remote", nonce, device: keys, sealed: answer.sealed }).plaintext);
    } catch (e) {
      throw new Error(e instanceof PairCryptoError ? "the grant could not be opened with this device key" : (e as Error).message);
    }
    await finish(deps, grant);
    return;
  }
  throw new Error("timed out waiting for approval");
}

/** The LAN mode: this machine listens on its private addresses; the console pushes the sealed grant to it. */
export async function pairLan(label: string, port: number, timeoutS: number, invert: boolean, deps: PairCliDeps): Promise<void> {
  const ips = deps.addresses();
  if (ips.length === 0) throw new Error(`no private LAN address found on this machine (set ${PAIR_CGNAT_ENV}=1 to allow shared address space), or use --gateway=<url>`);
  const keys = generateKeyPair();
  const pub = keyText(keys.pub);
  const nonce = newNonce();
  let received: ((g: { grant: Grant; epk: string } | Error) => void) | undefined;
  const done = new Promise<{ grant: Grant; epk: string } | Error>((resolve) => (received = resolve));
  let used = false;
  const handler: PushHandler = (bodyText) => {
    if (used) return { status: 409, body: { ok: false } };
    let body: { v?: unknown; nonce?: unknown; sealed?: SealedGrant };
    try {
      body = JSON.parse(bodyText) as typeof body;
    } catch {
      return { status: 400, body: { ok: false } };
    }
    if (body.v !== 1 || body.nonce !== nonce || !body.sealed) return { status: 400, body: { ok: false } };
    try {
      const opened = openGrant({ mode: "lan", nonce, device: keys, sealed: body.sealed });
      const grant = parseGrant(opened.plaintext);
      used = true;
      received?.({ grant, epk: body.sealed.epk });
      return { status: 200, body: { ok: true, ack: opened.ack } };
    } catch {
      // A bad or foreign push does not end the wait: only a grant that opens counts.
      return { status: 400, body: { ok: false } };
    }
  };
  const listener = await deps.listen(ips, port, handler);
  try {
    if (listener.ips.length === 0) throw new Error("could not listen on any LAN address");
    const expMs = deps.now() + timeoutS * 1000;
    const qr = encodePayload({ m: "lan", ips: listener.ips, port: listener.port, pub, nonce, exp: Math.floor(expMs / 1000) });
    // The LAN code binds the sender key of the grant, so it can be shown only after the grant arrived.
    showQr(deps, qr, undefined, invert, [`Listening on ${listener.ips.length} LAN address${listener.ips.length === 1 ? "" : "es"}, port ${listener.port}.`, "Scan the code with the console, or paste the text below there, and push the grant. The verification code appears here after the push.", qr, "Waiting for the console (Ctrl-C to cancel)..."]);
    const timer = new Promise<Error>((resolve) => {
      const t = setTimeout(() => resolve(new Error("timed out waiting for the console")), Math.max(0, expMs - deps.now()));
      t.unref?.();
    });
    const got = await Promise.race([done, timer]);
    if (got instanceof Error) throw got;
    const sas = lanSasCode(pub, nonce, got.epk);
    deps.out(`Verification code: ${sas}`);
    // Enter alone never confirms: the person types the code the console shows (or y after comparing), so a stray key press cannot pair.
    if (!(await deps.confirm(`Type the verification code ${sas} as the console shows it (or y if both match) to save, anything else refuses:`, [sas, "y", "yes"]))) {
      await discardGrant(deps, got.grant);
      throw new Error("pairing refused");
    }
    await finish(deps, got.grant);
  } finally {
    await listener.close();
  }
}

export async function runGatewayPairCommand(flags: ParsedArgs["flags"], deps: Partial<PairCliDeps> & { secretsPath?: string } = {}): Promise<void> {
  const { secretsPath, ...hooks } = deps;
  const merged: PairCliDeps = { ...defaultDeps(), ...(secretsPath ? { save: (u: string, t: string) => defaultSave(u, t, secretsPath), existing: () => readExisting(secretsPath) } : {}), ...hooks };
  const gateway = stringFlag(flags, "gateway");
  const label = (stringFlag(flags, "label") ?? "").trim() || "cli-device";
  if (label.length > 80) throw new CliUsageError("--label must be at most 80 characters");
  const timeoutS = timeoutSeconds(stringFlag(flags, "timeout"));
  const invert = boolFlag(flags, "invert");
  const portFlag = stringFlag(flags, "lan-port");
  let port = 0;
  if (portFlag !== undefined) {
    port = Number(portFlag);
    if (!Number.isInteger(port) || port < LAN_PORT_MIN || port > LAN_PORT_MAX) throw new CliUsageError(`--lan-port must be a port from ${LAN_PORT_MIN} to ${LAN_PORT_MAX}`);
  }
  if (gateway !== undefined) {
    if (portFlag !== undefined) throw new CliUsageError("--lan-port applies to the LAN mode only; leave out --gateway to use it");
    return pairRemote(gateway, label, timeoutS, invert, merged);
  }
  return pairLan(label, port, timeoutS, invert, merged);
}
