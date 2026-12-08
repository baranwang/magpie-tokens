// Every intervalMinutes: read `magpie usage --csv`, total it per day × client × model,
// and POST it to tokens.ci. index.mjs starts it with schedule().
import { createHash } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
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

const CHILD_ENV = "MAGPIE_TOKENS_CHILD"
let scheduled = false

function parseCsv(text) {
  const rows = []
  let row = [], field = "", quoted = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i++ }
      else if (c === '"') quoted = false
      else field += c
    } else if (c === '"') quoted = true
    else if (c === ",") { row.push(field); field = "" }
    else if (c === "\n") { row.push(field); rows.push(row); row = []; field = "" }
    else if (c !== "\r") field += c
  }
  if (field || row.length) { row.push(field); rows.push(row) }
  const [head = [], ...body] = rows
  return body.map((r) => Object.fromEntries(head.map((h, i) => [h, r[i] ?? ""])))
}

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
// YYYY-MM-DD of a time in options.timeZone, else in the offset magpie wrote it with (the machine's own).
const dayOf = (time, tz) => (tz ? new Date(time).toLocaleDateString("sv", { timeZone: tz }) : time.slice(0, 10))

function buildPayload(rows, options = {}, device = defaultDevice()) {
  const days = new Map() // date → Map(key → client entry)
  const skipped = new Map()
  for (const r of rows) {
    if (r.rejected === "true") continue
    const out = int(r.output_tokens)
    const reasoning = Math.min(int(r.reasoning_tokens), out) // magpie counts reasoning inside output
    const tokens = {
      input: int(r.input_tokens), output: out - reasoning,
      cacheRead: int(r.cache_read_tokens), cacheWrite: int(r.cache_write_tokens), reasoning,
    }
    if (sum(tokens) === 0) continue
    const client = clientFor(r.agent, options)
    if (!client) { skipped.set(r.agent, (skipped.get(r.agent) ?? 0) + sum(tokens)); continue }
    const date = dayOf(r.time, options.timeZone)
    const modelId = r.served_model || r.model || r.requested_model || "unknown"
    const key = `${client}\0${r.provider}\0${modelId}`
    const day = days.get(date) ?? days.set(date, new Map()).get(date)
    const e = day.get(key) ?? day.set(key, { client, modelId, providerId: r.provider || undefined, tokens: zero(), cost: 0, messages: 0 }).get(key)
    add(e.tokens, tokens)
    e.cost += Number(r.cost_usd) || 0
    e.messages++
  }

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
  const today = dayOf(new Date().toISOString(), options.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone)
  const payload = {
    meta: {
      generatedAt: new Date().toISOString(),
      version: "magpie-tokens/0.2.0",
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

function magpieBin(options) {
  const found = [options.magpieBin, Bun.which("magpie"), join(homedir(), ".local/bin/magpie"),
    "/opt/homebrew/bin/magpie", "/usr/local/bin/magpie"].find((p) => p && existsSync(p))
  if (!found) throw new Error("magpie CLI not found; set the magpieBin option")
  return found
}

async function readUsage(options) {
  const days = Math.min(365, Math.max(1, int(options.days) || 7))
  const proc = Bun.spawn([magpieBin(options), "usage", "--csv", "--days", String(days)], {
    env: { ...process.env, [CHILD_ENV]: "1" }, stdout: "pipe", stderr: "pipe",
  })
  const [text, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
  if (code !== 0) throw new Error(`magpie usage exited ${code}: ${err.trim().slice(0, 300)}`)
  // --days is a rolling window ending now: drop the oldest, partial date so it never under-reports.
  const tz = options.timeZone
  const first = dayOf(new Date(Date.now() - (days - 1) * 86_400_000).toISOString(), tz ?? Intl.DateTimeFormat().resolvedOptions().timeZone)
  return parseCsv(text).filter((r) => dayOf(r.time, tz) >= first)
}

async function sync(options = {}) {
  const token = apiToken(options)
  if (!token) throw new Error("not signed in to tokens.ci: sign in on the tokens.ci provider in magpie (magpie plugin login tokens)")
  const { payload, skipped } = buildPayload(await readUsage(options), options)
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

// Syncs on a timer in the plugin host, which lives as long as magpie does (the gateway's
// request hooks don't run for every agent request, so they can't drive this).
// The first run waits a minute, so the short-lived host of a `magpie …` command never syncs.
export function schedule(options = {}) {
  if (scheduled || process.env[CHILD_ENV]) return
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

export const _internal = { parseCsv, clientFor, buildPayload, sync }

// `bun sync.mjs` previews the payload; `bun sync.mjs --submit` sends it.
if (import.meta.main) {
  const { payload, result } = await sync({ dryRun: !process.argv.includes("--submit"), days: Number(process.argv.find((a) => /^\d+$/.test(a))) || 7 })
  console.log(JSON.stringify({ result, summary: payload.summary, days: payload.contributions.map((d) => [d.date, d.totals.tokens, +d.totals.cost.toFixed(2)]) }, null, 2))
}
