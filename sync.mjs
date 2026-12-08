// Every intervalMinutes: read the daily per-agent, per-model totals from magpie's gateway
// usage API, and POST them to tokens.ci. index.mjs starts it with schedule().
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { homedir, hostname } from "node:os"
import { join } from "node:path"

// Client ids tokens.ci accepts (web/src/lib/types.ts SUPPORTED_CLIENT_TYPES).
const TOKENS_CLIENTS = new Set(("opencode claude codex copilot gemini cursor amp codebuff freebuff droid openclaw " +
  "hermes pi kimi qwen roocode kilocode kilo mux crush goose antigravity kiro zed trae trae-cli warp cline " +
  "synthetic gjc 9router grok jcode commandcode micode antigravity-cli junie zcode opencodereview codebuddy " +
  "workbuddy devin-cli devin-desktop reasonix fx senpi augment kimchi prime-agent cherrystudio dsh mcode omp " +
  "lmstudio unsloth hindsight craft-agent qoder kwwk artex").split(" "))

// magpie agent id → tokens client id, where the names differ.
const ALIASES = { "claude-desktop": "claude", agy: "antigravity-cli" }

let scheduled = false

// options.clients overrides the mapping; a null/"" value skips that agent.
function clientFor(agent, options = {}) {
  const map = options.clients ?? {}
  if (Object.hasOwn(map, agent)) return TOKENS_CLIENTS.has(map[agent]) ? map[agent] : null
  const id = ALIASES[agent] ?? agent
  if (TOKENS_CLIENTS.has(id)) return id
  return TOKENS_CLIENTS.has(options.fallbackClient) ? options.fallbackClient : null
}

const int = (v) => Math.max(0, Math.trunc(Number(v) || 0))
const zero = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 })
const sum = (t) => t.input + t.output + t.cacheRead + t.cacheWrite + t.reasoning
const add = (a, b) => { for (const k in a) a[k] += b[k] }

// One of the API's totals (a by.agent or by.model entry) as tokens.ci's breakdown.
// magpie counts reasoning inside output, tokens.ci beside it.
function tokensOf(t) {
  const out = int(t.output)
  const reasoning = Math.min(int(t.reasoning), out)
  return { input: int(t.input), output: out - reasoning, cacheRead: int(t.cache_read), cacheWrite: int(t.cache_write), reasoning }
}

// shortcut: "claude/claude-opus-5-5" (a model served through another magpie) counts as
// "claude-opus-5-5"; a vendor's own slashed id loses its owner too. Upgrade if one collides.
const modelOf = (id) => String(id || "unknown").split("/").pop() || "unknown"

// Totals per day × client × model: add() one agent's model on one day, finish() for the payload.
function aggregator(options = {}) {
  const days = new Map() // date → Map(key → client entry)
  const skipped = new Map()
  return {
    skip(agent, t) { skipped.set(agent, (skipped.get(agent) ?? 0) + sum(tokensOf(t))) },
    add(date, agent, m) {
      const tokens = tokensOf(m)
      if (sum(tokens) === 0) return
      const client = clientFor(agent, options)
      if (!client) return this.skip(agent, m)
      const modelId = modelOf(m.id)
      const day = days.get(date) ?? days.set(date, new Map()).get(date)
      const key = `${client}\0${modelId}`
      const e = day.get(key) ?? day.set(key, { client, modelId, tokens: zero(), cost: 0, messages: 0 }).get(key)
      add(e.tokens, tokens)
      e.cost += Number(m.cost) || 0
      e.messages += Math.max(0, int(m.calls) - int(m.errors))
    },
    finish: (device) => finishPayload(days, skipped, device),
  }
}

function finishPayload(days, skipped, device = defaultDevice()) {
  const contributions = [...days].sort(([a], [b]) => a.localeCompare(b)).map(([date, m]) => {
    const clients = [...m.values()]
    const tokenBreakdown = zero()
    clients.forEach((c) => add(tokenBreakdown, c.tokens))
    return {
      date,
      totals: {
        tokens: sum(tokenBreakdown),
        cost: clients.reduce((s, c) => s + c.cost, 0),
        messages: clients.reduce((s, c) => s + c.messages, 0),
      },
      intensity: 0,
      tokenBreakdown,
      clients,
    }
  })
  const maxTokens = Math.max(1, ...contributions.map((d) => d.totals.tokens))
  contributions.forEach((d) => { d.intensity = Math.min(4, Math.ceil((d.totals.tokens / maxTokens) * 4)) })

  const totalTokens = contributions.reduce((s, d) => s + d.totals.tokens, 0)
  const totalCost = contributions.reduce((s, d) => s + d.totals.cost, 0)
  const activeDays = contributions.filter((d) => d.totals.tokens > 0).length
  const years = [...new Set(contributions.map((d) => d.date.slice(0, 4)))].map((year) => {
    const ds = contributions.filter((d) => d.date.startsWith(year))
    return {
      year,
      totalTokens: ds.reduce((s, d) => s + d.totals.tokens, 0),
      totalCost: ds.reduce((s, d) => s + d.totals.cost, 0),
      range: { start: ds[0].date, end: ds.at(-1).date },
    }
  })
  const today = lastDays(1)[0]
  const payload = {
    meta: {
      generatedAt: new Date().toISOString(),
      version: "magpie-tokens/0.3.0",
      dateRange: { start: contributions[0]?.date ?? today, end: contributions.at(-1)?.date ?? today },
    },
    device,
    summary: {
      totalTokens, totalCost,
      totalDays: contributions.length, activeDays,
      averagePerDay: activeDays ? totalCost / activeDays : 0,
      maxCostInSingleDay: Math.max(0, ...contributions.map((d) => d.totals.cost)),
      clients: [...new Set(contributions.flatMap((d) => d.clients.map((c) => c.client)))],
      models: [...new Set(contributions.flatMap((d) => d.clients.map((c) => c.modelId)))],
    },
    years,
    contributions,
  }
  return { payload, skipped }
}

// Its own device, so it never overwrites what `tokens submit` sends from this machine.
// MAGPIE_NAME first: in Docker the hostname is the container id, which changes on every recreate.
function defaultDevice() {
  const h = process.env.MAGPIE_NAME || hostname()
  return { id: "magpie-" + createHash("sha256").update(h).digest("hex").slice(0, 16), name: `magpie (${h})`.slice(0, 120) }
}

// The sign-in index.mjs saved: magpie keeps plugin sign-ins in <config>/magpie/plugin-auth.json.
function apiToken(options) {
  if (options.token) return options.token
  const dir = join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "magpie")
  try {
    const all = JSON.parse(readFileSync(join(dir, "plugin-auth.json"), "utf8"))
    const id = Object.keys(all).find((k) => k === "tokens" || k.startsWith("tokens#"))
    return all[id]?.key ?? all[id]?.access ?? null
  } catch { return null }
}

// The gateway on this machine. The usage API answers a request from this machine with no key.
function gatewayUrl(options) {
  if (options.gatewayUrl) return String(options.gatewayUrl).replace(/\/+$/, "")
  const addr = process.env.MAGPIE_ADDR || "127.0.0.1:3425"
  const port = addr.split(":").pop()
  const host = addr.slice(0, -port.length - 1)
  const local = !host || host === "0.0.0.0" || host === "::" || host === "[::]" ? "127.0.0.1" : host
  return `http://${local}:${port}`
}

// The last n dates, today first, in this machine's zone: the zone the API's ?day= is cut in.
function lastDays(n) {
  const now = new Date()
  return Array.from({ length: n }, (_, i) =>
    new Date(now.getFullYear(), now.getMonth(), now.getDate() - i).toLocaleDateString("sv"))
}

// One page of GET /v1/magpie/usage/requests, for its totals: one row is enough.
async function usagePage(base, params) {
  const url = `${base}/v1/magpie/usage/requests?${new URLSearchParams({ ...params, limit: "1" })}`
  for (let tries = 1; ; tries++) {
    const res = await fetch(url, { signal: AbortSignal.timeout(60_000) })
    // 503: other usage reads are ahead of this one; magpie asks to try again
    if (res.status === 503 && tries < 5) { await Bun.sleep(tries * 1000); continue }
    if (!res.ok) throw new Error(`magpie's usage API answered ${res.status}: ${(await res.text()).slice(0, 200)}`)
    return res.json()
  }
}

// For each day: the day's agents (by.agent), then each reported agent's models (by.model under ?agent=).
async function readUsage(options) {
  const n = Math.min(365, Math.max(1, int(options.days) || 7))
  const period = n <= 7 ? "7d" : n <= 30 ? "30d" : "all" // 7d covers today and the six days before
  const base = gatewayUrl(options)
  const totals = aggregator(options)
  for (const day of lastDays(n)) {
    const all = await usagePage(base, { period, day })
    for (const a of all.by?.agent ?? []) {
      if (!int(a.calls)) continue
      if (!clientFor(a.id, options)) { totals.skip(a.id, a); continue }
      const one = await usagePage(base, { period, day, agent: a.id })
      for (const m of one.by?.model ?? []) totals.add(day, a.id, m)
    }
  }
  return totals.finish()
}

async function sync(options = {}) {
  const token = apiToken(options)
  if (!token) throw new Error("not signed in to tokens.ci: sign in on the tokens.ci provider in magpie (magpie plugin login tokens)")
  const { payload, skipped } = await readUsage(options)
  if (skipped.size) console.log(`tokens: not reported (no tokens.ci client): ${[...skipped].map(([a, n]) => `${a}=${n}`).join(", ")}`)
  if (!payload.contributions.length) return { payload, result: "nothing to submit" }
  if (options.dryRun) return { payload, result: "dry run" }
  const res = await fetch(`${options.apiUrl ?? "https://tokens.ci"}/api/submit`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(120_000),
  })
  const body = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(`tokens.ci ${res.status}: ${body.error ?? ""} ${(body.details ?? []).join("; ")}`.trim())
  return { payload, result: body }
}

// Syncs on a timer in the plugin host, which lives as long as magpie does, so it doesn't
// depend on agent traffic and adds no work to any request.
// The first run waits a minute, so the short-lived host of a `magpie …` command never syncs.
export function schedule(options = {}) {
  if (scheduled) return
  scheduled = true
  const every = Math.max(1, Number(options.intervalMinutes) || 15) * 60_000
  let lastError = ""
  const run = async () => {
    // Not signed in yet: look again in a minute, so a new sign-in syncs soon after.
    if (!apiToken(options)) {
      if (!lastError) console.log((lastError = "tokens: not signed in to tokens.ci: sign in on the tokens.ci provider in magpie (magpie plugin login tokens)"))
      return setTimeout(run, 60_000).unref()
    }
    try {
      const { payload, result } = await sync(options)
      console.log(`tokens: ${payload.summary.totalTokens} tokens over ${payload.contributions.length} days → ${typeof result === "string" ? result : `ok ${result.username ?? ""}`}`)
      lastError = ""
    } catch (e) {
      // the same failure every 15 minutes is said once
      if (`tokens: ${e.message}` !== lastError) console.log((lastError = `tokens: ${e.message}`))
    }
    setTimeout(run, every).unref()
  }
  setTimeout(run, 60_000).unref()
}

export const _internal = { clientFor, aggregator, gatewayUrl, lastDays, readUsage, sync }

// `bun sync.mjs` previews the payload; `bun sync.mjs --submit` sends it.
if (import.meta.main) {
  const { payload, result } = await sync({ dryRun: !process.argv.includes("--submit"), days: Number(process.argv.find((a) => /^\d+$/.test(a))) || 7 })
  console.log(JSON.stringify({ result, summary: payload.summary, days: payload.contributions.map((d) => [d.date, d.totals.tokens, +d.totals.cost.toFixed(2)]) }, null, 2))
}
