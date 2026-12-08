import { afterAll, expect, test } from "bun:test"
import { _internal } from "./sync.mjs"

const [today] = _internal.lastDays(1)
const t = (input, output, reasoning, extra = {}) => ({ input, output, reasoning, cache_read: 0, cache_write: 0, cost: 0.5, calls: 3, errors: 1, ...extra })

// A gateway answering /v1/magpie/usage/requests as magpie does: by.agent for the day,
// by.model for the day's agent when ?agent= is given. Only today has calls.
const MODELS = {
  "claude-desktop": [{ id: "claude-opus-5-5", ...t(10, 100, 40, { cache_read: 1000 }) }, { id: "claude/claude-opus-5-5", ...t(1, 10, 0) }],
  pi: [{ id: "glm-5.3-flash", ...t(5, 5, 0) }, { id: "idle-model", ...t(0, 0, 0, { calls: 0 }) }],
}
const seen = []
const server = Bun.serve({
  port: 0,
  fetch(req) {
    const q = new URL(req.url).searchParams
    seen.push(q.toString())
    if (q.get("day") !== today) return Response.json({ by: { agent: [], model: [] } })
    const agent = q.get("agent")
    if (agent) return Response.json({ by: { agent: [], model: MODELS[agent] ?? [] } })
    return Response.json({ by: { agent: [{ id: "claude-desktop", calls: 3 }, { id: "pi", calls: 3 }, { id: "other", ...t(7, 7, 0) }, { id: "quiet", calls: 0 }] } })
  },
})
afterAll(() => server.stop())

test("totals per day × client × model from the gateway API", async () => {
  const { payload, skipped } = await _internal.readUsage({ days: 3, gatewayUrl: server.url.href })
  // asked only about the reported agents that had calls; "other" and "quiet" never get a request
  const asked = seen.map((s) => new URLSearchParams(s)).filter((q) => q.has("agent"))
  expect(asked.map((q) => q.get("agent")).sort()).toEqual(["claude-desktop", "pi"])
  expect(asked.every((q) => q.get("period") === "7d" && q.get("day") === today && q.get("limit") === "1")).toBe(true)
  expect(seen.length).toBe(3 + 2) // one per day, one per reported agent on the day with calls
  expect(skipped.get("other")).toBe(14)
  expect(payload.contributions.map((d) => d.date)).toEqual([today])
  const [day] = payload.contributions
  const claude = day.clients.find((c) => c.client === "claude")
  // the "claude/" copy merges into the same model; reasoning comes out of output
  expect(claude).toEqual({ client: "claude", modelId: "claude-opus-5-5", tokens: { input: 11, output: 70, cacheRead: 1000, cacheWrite: 0, reasoning: 40 }, cost: 1, messages: 4 })
  expect(day.clients.map((c) => c.modelId).sort()).toEqual(["claude-opus-5-5", "glm-5.3-flash"])
  expect(day.totals.tokens).toBe(11 + 110 + 1000 + 10)
  expect(payload.summary.totalTokens).toBe(day.totals.tokens)
})

test("clients option overrides and skips", () => {
  expect(_internal.clientFor("claude-desktop", { clients: { "claude-desktop": null } })).toBe(null)
  expect(_internal.clientFor("other", { fallbackClient: "opencode" })).toBe("opencode")
  expect(_internal.clientFor("other", { clients: { other: "not-a-client" } })).toBe(null)
})

test("the gateway on this machine, from MAGPIE_ADDR", () => {
  const was = process.env.MAGPIE_ADDR
  process.env.MAGPIE_ADDR = "0.0.0.0:3425"
  expect(_internal.gatewayUrl({})).toBe("http://127.0.0.1:3425")
  process.env.MAGPIE_ADDR = "100.1.2.3:4000"
  expect(_internal.gatewayUrl({})).toBe("http://100.1.2.3:4000")
  if (was === undefined) delete process.env.MAGPIE_ADDR
  else process.env.MAGPIE_ADDR = was
})
