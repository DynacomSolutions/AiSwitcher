// AIS web search for OpenCode 2.x (owner decision, 20 Dec 2026). OpenCode's built-in `websearch` tool asks the user to pick a
// third-party provider. This plugin registers one provider, `ais-donsetch`, and makes it the default, so the tool never shows
// the form and every search goes through DonSeTch, the engine behind the AIS MCP gateway tool `donsetch__web_search`.
//
// Installed by `ais` (src/t3/instances/opencode-websearch.ts) into `<instance folder>/plugins/` on every T3 sync, on hosts and in
// pods. This file is self-contained: the installed copy cannot import a sibling. Keep it plain ESM JavaScript.
//
// The command comes from the DonSeTch entry of the AIS MCP gateway config (`AIS_MCP_GATEWAY_CONFIG`, else
// `~/.ais/config/mcp-gateway.json`), never from a path in this file. The entry's `env` list names variables that the gateway
// passes through; a child that inherits the whole environment sees at least those. Without an entry the bare name `donsetch`
// is tried on PATH. A failed search is an error that carries what DonSeTch said. A degraded search keeps its results and says so on the first one.
// An empty answer stays empty. Nothing is invented.
import { spawn } from "node:child_process"
import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

export const AIS_WEBSEARCH_PLUGIN_VERSION = 1
export const PROVIDER_ID = "ais-donsetch"
export const PROVIDER_NAME = "AIS DonSeTch"
const SERVER = "donsetch"
const DEFAULT_TIMEOUT_MS = 60_000
const MAX_OUTPUT = 4 * 1024 * 1024

export function configPath(env = process.env) {
  return (env.AIS_MCP_GATEWAY_CONFIG || "").trim() || join(env.HOME || homedir(), ".ais", "config", "mcp-gateway.json")
}

/** The DonSeTch binary and arguments the gateway config names. Falls back to the bare name on PATH. */
export function donsetchCommand(env = process.env, read = (p) => readFileSync(p, "utf8")) {
  let entry
  try {
    entry = JSON.parse(read(configPath(env)))?.servers?.[SERVER]
  } catch {
    entry = undefined
  }
  const command = entry?.type === "stdio" && typeof entry.command === "string" && entry.command.trim() ? entry.command : "donsetch"
  return { command, timeoutMs: Number.isInteger(entry?.timeoutMs) && entry.timeoutMs > 0 ? entry.timeoutMs : DEFAULT_TIMEOUT_MS }
}

/** Maps the `--json` envelope of `donsetch search` to the OpenCode result list. Throws on a failed envelope. */
export function mapEnvelope(envelope) {
  if (!envelope || typeof envelope !== "object") throw new Error("DonSeTch returned no result envelope")
  if (envelope.ok !== true) {
    const why = [envelope.error, envelope.message, envelope.content].find((v) => typeof v === "string" && v.trim())
    throw new Error(`DonSeTch search failed: ${why ? why.trim() : "no reason given"}`)
  }
  const list = envelope.meta?.results
  if (!Array.isArray(list)) throw new Error("DonSeTch search returned no result list")
  const degraded = envelope.meta?.degraded === true
  const results = []
  for (const r of list) {
    if (!r || typeof r.url !== "string" || !r.url) continue
    const published = typeof r.published === "number" ? r.published : Date.parse(r.published ?? r.date ?? "")
    results.push({
      url: r.url,
      ...(typeof r.title === "string" && r.title ? { title: r.title } : {}),
      ...(typeof r.snippet === "string" && r.snippet ? { content: r.snippet } : {}),
      time: Number.isFinite(published) ? { published } : {},
    })
  }
  if (degraded && results.length > 0) {
    // Honest: the results stay, and the first one says the search was degraded and why.
    const note = [envelope.meta?.next_action, envelope.meta?.confidence && `confidence ${envelope.meta.confidence}`].filter(Boolean).join("; ")
    results[0] = { ...results[0], content: `[DonSeTch search degraded${note ? `: ${note}` : ""}] ${results[0].content ?? ""}`.trim() }
  }
  return results
}

/** Runs `donsetch search --json`. Stops the child when the signal aborts. */
export function runSearch(query, { signal, env = process.env, spawnFn = spawn, read } = {}) {
  const { command, timeoutMs } = donsetchCommand(env, read)
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error("web search aborted"))
    // The query is after `--`, so a query that starts with `-` is not read as a flag.
    const child = spawnFn(command, ["search", "--json", "--deadline-ms", String(timeoutMs), "--", query], { env, stdio: ["ignore", "pipe", "pipe"] })
    let out = ""
    let err = ""
    let done = false
    const finish = (fn, value) => {
      if (done) return
      done = true
      clearTimeout(timer)
      signal?.removeEventListener("abort", onAbort)
      fn(value)
    }
    const onAbort = () => {
      child.kill("SIGTERM")
      finish(reject, new Error("web search aborted"))
    }
    const timer = setTimeout(() => {
      child.kill("SIGTERM")
      finish(reject, new Error(`DonSeTch search timed out after ${timeoutMs} ms`))
    }, timeoutMs + 5_000)
    signal?.addEventListener("abort", onAbort, { once: true })
    child.stdout.on("data", (d) => {
      if (out.length < MAX_OUTPUT) out += d
    })
    child.stderr.on("data", (d) => {
      if (err.length < 4096) err += d
    })
    child.on("error", (e) => finish(reject, new Error(`could not start DonSeTch (${command}): ${e.message}`)))
    child.on("close", (code) => {
      let envelope
      try {
        envelope = JSON.parse(out)
      } catch {
        envelope = undefined
      }
      if (envelope === undefined) return finish(reject, new Error(`DonSeTch search failed (exit ${code}): ${(err || out).trim().slice(0, 500) || "no output"}`))
      try {
        finish(resolve, mapEnvelope(envelope))
      } catch (e) {
        finish(reject, e)
      }
    })
  })
}

export const provider = {
  id: PROVIDER_ID,
  name: PROVIDER_NAME,
  // OpenCode shows the model only a fixed "Unable to search the web" text for a failed provider, so the reason goes to stderr (the
  // OpenCode log) before the error passes on unchanged.
  execute: (input, options) =>
    runSearch(input.query, { signal: options?.signal }).catch((e) => {
      process.stderr.write(`ais-websearch: ${e instanceof Error ? e.message : String(e)}\n`)
      throw e
    }),
}

export default {
  id: "ais-websearch",
  setup(context) {
    // The plugin selection beats the stored `websearch:provider` key, so OpenCode never asks the form.
    context.websearch.transform((registry) => {
      registry.add(provider)
      registry.default.set(PROVIDER_ID)
    })
  },
}
