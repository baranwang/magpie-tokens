// Sign-in to tokens.ci from inside magpie (no tokens CLI needed), via the same
// device-code flow as `tokens login`. The token lands in magpie's plugin-auth.json
// under "tokens"; sync.mjs reads it from there and submits usage on a timer.
import { hostname } from "node:os"
import { schedule } from "./sync.mjs"

const PROVIDER = "tokens"
const API = process.env.TOKENS_API_URL ?? "https://tokens.ci"

async function post(path, body, signal) {
  const res = await fetch(API + path, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal,
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok && !data.status) throw new Error(data.error ?? `tokens.ci answered ${res.status}`)
  return data
}

// options: this plugin's entry in plugins.json; a change to them restarts the host, and so the timer.
export const TokensPlugin = async (_input, options) => {
  schedule(options ?? {})
  return hooks
}

const hooks = {
  // A provider with no models: it exists only to hold the tokens.ci sign-in.
  config: async (cfg) => {
    cfg.provider ??= {}
    cfg.provider[PROVIDER] ??= { name: "tokens.ci", npm: "@ai-sdk/openai-compatible", api: API, models: {} }
  },
  auth: {
    provider: PROVIDER,
    methods: [{
      type: "oauth",
      label: "Sign in to tokens.ci",
      async authorize(_inputs, { signal } = {}) {
        const d = await post("/api/auth/device", { deviceName: `magpie (${hostname()})` }, signal)
        if (!/^https:\/\//.test(d.verificationUrl ?? "")) return { type: "failed", error: "tokens.ci sent no sign-in page" }
        return {
          url: d.verificationUrl,
          instructions: `Enter the code ${d.userCode}`,
          method: "auto",
          async callback(_code, { signal } = {}) {
            const every = Math.min(Math.max(d.interval ?? 5, 2), 30) * 1000
            const deadline = Date.now() + Math.min(Math.max(d.expiresIn ?? 600, 60), 1800) * 1000
            while (Date.now() < deadline && !signal?.aborted) {
              await Bun.sleep(every)
              const r = await post("/api/auth/device/poll", { deviceCode: d.deviceCode }, signal).catch((e) => ({ error: e.message, transient: true }))
              if (r.status === "complete" && r.token) {
                return { type: "success", key: r.token, accountId: r.user?.username, metadata: { username: r.user?.username } }
              }
              if (r.status === "expired") return { type: "failed", error: "The code expired; sign in again" }
              if (r.error && !r.transient) return { type: "failed", error: String(r.error).slice(0, 500) }
            }
            return { type: "failed", error: "Sign-in timed out" }
          },
        }
      },
    }],
    async loader() { return {} },
  },
}
