import { expect, test } from "bun:test"
import { _internal } from "./sync.mjs"

const csv = `time,agent,requested_model,provider,model,served_model,input_tokens,output_tokens,cache_write_tokens,cache_read_tokens,reasoning_tokens,cost_usd,rejected,error_message
2026-12-08T14:27:23+08:00,claude-desktop,group/x,claude,claude-opus-5-5,claude-opus-5-5,2,585,1981,130452,287,0.05,false,
2026-12-08T09:00:00+08:00,codex,gpt-5.5,openai,gpt-5.5,gpt-5.5,100,50,0,0,10,0.01,false,"a, ""quoted"" error"
2026-12-07T23:59:59+08:00,other,m,p,m,m,10,10,0,0,0,0.01,false,
2026-12-07T10:00:00+08:00,codex,gpt-5.5,openai,gpt-5.5,gpt-5.5,0,0,0,0,0,0,false,
`

test("parses quoted CSV fields", () => {
  const rows = _internal.parseCsv(csv)
  expect(rows).toHaveLength(4)
  expect(rows[1].error_message).toBe('a, "quoted" error')
})

test("maps agents, splits reasoning out of output, totals add up", () => {
  const { payload, skipped } = _internal.buildPayload(_internal.parseCsv(csv), {}, { id: "magpie-test" })
  expect(skipped.get("other")).toBe(20)
  expect(payload.contributions.map((d) => d.date)).toEqual(["2026-12-08"]) // 12-07 had only skipped/empty rows
  const [day] = payload.contributions
  const claude = day.clients.find((c) => c.client === "claude")
  expect(claude.tokens).toEqual({ input: 2, output: 298, cacheRead: 130452, cacheWrite: 1981, reasoning: 287 })
  expect(day.totals.tokens).toBe(2 + 585 + 1981 + 130452 + 100 + 50)
  expect(payload.summary.totalTokens).toBe(day.totals.tokens)
  expect(payload.summary.clients.sort()).toEqual(["claude", "codex"])
})

test("clients option overrides and skips", () => {
  expect(_internal.clientFor("claude-desktop", { clients: { "claude-desktop": null } })).toBe(null)
  expect(_internal.clientFor("other", { fallbackClient: "opencode" })).toBe("opencode")
  expect(_internal.clientFor("other", { clients: { other: "not-a-client" } })).toBe(null)
})

test("timeZone moves a UTC time onto the user's day", () => {
  const rows = [{ time: "2026-12-07T20:00:00+00:00", agent: "pi", provider: "p", served_model: "m", input_tokens: "10", output_tokens: "0", reasoning_tokens: "0", cache_read_tokens: "0", cache_write_tokens: "0", cost_usd: "0" }]
  expect(_internal.buildPayload(rows, {}, { id: "t" }).payload.contributions[0].date).toBe("2026-12-07")
  expect(_internal.buildPayload(rows, { timeZone: "Asia/Shanghai" }, { id: "t" }).payload.contributions[0].date).toBe("2026-12-08")
})

test("rows come out the same however the CSV is cut into chunks", () => {
  const whole = _internal.parseCsv(csv)
  for (let cut = 0; cut <= csv.length; cut++) {
    const rows = []
    const p = _internal.csvRows((r) => rows.push(r))
    p.push(csv.slice(0, cut))
    p.push(csv.slice(cut))
    p.end()
    expect(rows).toEqual(whole)
  }
})
