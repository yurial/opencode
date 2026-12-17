import { describe, expect } from "bun:test"
import { Effect } from "effect"
import { TestClock } from "effect/testing"
import { Config } from "@opencode/core/config"
import { ConfigProviderPlugin } from "@opencode/core/config/plugin/provider"
import { Credential } from "@opencode/core/credential"
import { Integration } from "@opencode/core/integration"
import { Plugin } from "@opencode/core/plugin"
import { PluginHost } from "@opencode/core/plugin/host"
import { OpenAIPlugin } from "@opencode/core/plugin/provider/openai"
import { Provider } from "@opencode/core/provider"
import { ConfigProvider } from "@opencode/schema/config/provider"
import { Document, Info } from "@opencode/schema/config"
import { testEffect } from "../lib/effect"
import { PluginTestLayer } from "./fixture"

const it = testEffect(PluginTestLayer)

function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("Expected value")
  return value
}

const integrationID = Integration.ID.make("openai")

const addPlugin = Effect.fn(function* () {
  const plugin = yield* Plugin.Service
  yield* OpenAIPlugin.effect(yield* PluginHost.make(plugin, OpenAIPlugin.id))
})

// Emulates the production order: provider plugins run before config applies the configured settings.
const addPluginWithConfig = Effect.fn(function* () {
  yield* addPlugin()
  const plugin = yield* Plugin.Service
  yield* ConfigProviderPlugin.Plugin.effect(yield* PluginHost.make(plugin, ConfigProviderPlugin.Plugin.id))
})

// A decoder-signed JWT is enough: the plugin only reads the base64url payload's account claims.
const jwt = (payload: object) =>
  `${Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url")}.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.sig`

const relayTokens = () => ({
  id_token: jwt({ chatgpt_account_id: "acc-123" }),
  access_token: jwt({ chatgpt_account_id: "acc-123" }),
  refresh_token: "refresh-new",
  expires_in: 3600,
})

type Recorded = { readonly path: string; readonly body: string }

// A loopback relay: every token endpoint answers here, and any unexpected path fails the attempt with a 500.
const relayServer = (routes: Record<string, unknown>, record: Recorded[]) =>
  Effect.acquireRelease(
    Effect.sync(() =>
      Bun.serve({
        port: 0,
        fetch: async (request) => {
          const url = new URL(request.url)
          const body = await request.text()
          record.push({ path: url.pathname, body })
          const route = routes[url.pathname]
          if (route === undefined) return new Response(`unexpected relay request: ${url.pathname}`, { status: 500 })
          return Response.json(route)
        },
      }),
    ),
    (server) => Effect.sync(() => server.stop()),
  )

const configureBaseURL = Effect.fn(function* (baseURL: string) {
  const config = yield* Config.Test
  yield* config.setEntries([
    new Document({
      type: "document",
      info: new Info({ providers: { openai: new ConfigProvider.Info({ settings: { baseURL } }) } }),
    }),
  ])
})

const chatgptCredential = Effect.fn(function* () {
  const credentials = yield* Credential.Service
  return yield* credentials.create({
    integrationID,
    value: Credential.OAuth.make({
      type: "oauth",
      methodID: Integration.MethodID.make("chatgpt-browser"),
      access: jwt({ chatgpt_account_id: "acc-123" }),
      refresh: "refresh-old",
      expires: Date.now() + 60_000,
      metadata: { accountID: "acc-123" },
    }),
  })
})

const attemptOutcome = Effect.fn(function* (attemptID: Integration.AttemptID) {
  const integrations = yield* Integration.Service
  const status = () => integrations.oauth.status({ integrationID, attemptID })
  const deadline = performance.now() + 15_000
  let outcome = yield* status()
  while (outcome.status === "pending") {
    if (performance.now() > deadline) throw new Error(`OAuth attempt did not settle: ${JSON.stringify(outcome)}`)
    yield* TestClock.withLive(Effect.sleep("10 millis"))
    outcome = yield* status()
  }
  return outcome
})

const connect = Effect.fn(function* (methodID: Integration.MethodID) {
  const integrations = yield* Integration.Service
  return yield* integrations.oauth.connect({ integrationID, methodID })
})

describe("OpenAIPlugin codex relay", () => {
  for (const path of ["/direct/codex/v1", "/direct/codex/v1/"]) {
    it.effect(`exchanges browser tokens through the relay derived from the baseURL ${path}`, () =>
      Effect.gen(function* () {
        const record: Recorded[] = []
        const server = yield* relayServer({ "/direct/codex/oauth/token": relayTokens() }, record)
        yield* configureBaseURL(`http://localhost:${server.port}${path}`)
        yield* addPlugin()

        // The authorize page stays on the real issuer.
        const attempt = yield* connect(Integration.MethodID.make("chatgpt-browser"))
        expect(attempt.url.startsWith("https://auth.openai.com/oauth/authorize")).toBe(true)
        const state = new URL(attempt.url).searchParams.get("state")
        const redirect = new URL(attempt.url).searchParams.get("redirect_uri") ?? ""
        const page = yield* Effect.promise(() => fetch(`${redirect}?code=auth-code&state=${state}`))
        expect(page.status).toBe(200)

        const outcome = yield* attemptOutcome(attempt.attemptID)
        expect(outcome.status).toBe("complete")
        expect(record.map((request) => request.path)).toEqual(["/direct/codex/oauth/token"])
        expect(record[0]?.body).toContain("grant_type=authorization_code")
        expect(record[0]?.body).toContain("code=auth-code")

        const credentials = yield* Credential.Service
        const stored = yield* credentials.list(integrationID)
        expect(stored).toHaveLength(1)
        expect(stored[0]?.value).toMatchObject({
          type: "oauth",
          refresh: "refresh-new",
          metadata: { accountID: "acc-123" },
        })
      }),
    )
  }

  it.effect("runs the device flow against the relay and keeps the device page on the issuer", () =>
    Effect.gen(function* () {
      const record: Recorded[] = []
      const server = yield* relayServer(
        {
          "/direct/codex/api/accounts/deviceauth/usercode": {
            device_auth_id: "device-1",
            user_code: "ABCD-1234",
            interval: "1",
          },
          "/direct/codex/api/accounts/deviceauth/token": { authorization_code: "auth-code", code_verifier: "verifier" },
          "/direct/codex/oauth/token": relayTokens(),
        },
        record,
      )
      yield* configureBaseURL(`http://localhost:${server.port}/direct/codex/v1`)
      yield* addPlugin()

      const attempt = yield* connect(Integration.MethodID.make("chatgpt-headless"))
      expect(attempt.url).toBe("https://auth.openai.com/codex/device")
      expect(attempt.instructions).toBe("Enter code: ABCD-1234")
      const outcome = yield* attemptOutcome(attempt.attemptID)
      expect(outcome.status).toBe("complete")

      expect(record.map((request) => request.path)).toEqual([
        "/direct/codex/api/accounts/deviceauth/usercode",
        "/direct/codex/api/accounts/deviceauth/token",
        "/direct/codex/oauth/token",
      ])
      // The exchange keeps the issuer's device callback as its redirect, not the relay's.
      expect(record[2]?.body).toContain(
        `redirect_uri=${encodeURIComponent("https://auth.openai.com/deviceauth/callback")}`,
      )

      const credentials = yield* Credential.Service
      const stored = yield* credentials.list(integrationID)
      expect(stored).toHaveLength(1)
      expect(stored[0]?.value).toMatchObject({
        type: "oauth",
        refresh: "refresh-new",
        metadata: { accountID: "acc-123" },
      })
    }),
  )

  it.effect("refreshes an expiring ChatGPT token through the relay derived from the baseURL", () =>
    Effect.gen(function* () {
      const record: Recorded[] = []
      const server = yield* relayServer({ "/direct/codex/oauth/token": relayTokens() }, record)
      const credentials = yield* Credential.Service
      yield* credentials.create({
        integrationID,
        value: Credential.OAuth.make({
          type: "oauth",
          methodID: Integration.MethodID.make("chatgpt-browser"),
          access: jwt({ chatgpt_account_id: "acc-old" }),
          refresh: "refresh-old",
          // Long past its five-minute refresh margin, so resolving refreshes it.
          expires: 1,
          metadata: { accountID: "acct_123" },
        }),
      })
      yield* configureBaseURL(`http://localhost:${server.port}/direct/codex/v1`)
      yield* addPlugin()

      const integrations = yield* Integration.Service
      const connection = required(yield* integrations.connection.active(integrationID))
      // Resolving an expiring OAuth credential runs the method's refresh against the relay base.
      const value = yield* integrations.connection.resolve(connection)
      expect(value).toMatchObject({ type: "oauth", refresh: "refresh-new" })

      expect(record.map((request) => request.path)).toEqual(["/direct/codex/oauth/token"])
      expect(record[0]?.body).toContain("grant_type=refresh_token")
      expect(record[0]?.body).toContain("refresh_token=refresh-old")
    }),
  )

  it.effect("keeps the configured baseURL and forces HTTP transport under a ChatGPT connection", () =>
    Effect.gen(function* () {
      const catalog = yield* Provider.Service
      yield* catalog.transform((catalog) => {
        catalog.update(Provider.ID.openai, (draft) => {
          draft.package = "@opencode/ai/providers/openai"
        })
      })
      yield* chatgptCredential()
      // The trailing slash must not break the relay derivation.
      yield* configureBaseURL("https://llm-proxy.example/direct/codex/v1/")
      yield* addPluginWithConfig()

      const provider = required(yield* catalog.get(Provider.ID.openai))
      // The responses protocol appends /responses to this base, so the proxy serves the Codex API.
      expect(provider.settings?.baseURL).toBe("https://llm-proxy.example/direct/codex/v1/")
      expect(provider.settings?.transport).toBe("http")
      expect(provider.settings?.encoding).toBeUndefined()
    }),
  )

  it.effect("keeps the legacy transport when the baseURL does not end with /v1", () =>
    Effect.gen(function* () {
      const catalog = yield* Provider.Service
      yield* catalog.transform((catalog) => {
        catalog.update(Provider.ID.openai, (draft) => {
          draft.package = "@opencode/ai/providers/openai"
        })
      })
      yield* chatgptCredential()
      yield* configureBaseURL("https://llm-proxy.example/direct/codex")
      yield* addPluginWithConfig()

      const provider = required(yield* catalog.get(Provider.ID.openai))
      // The proxy may still decode zstd, but the endpoints behave like a plain configured provider.
      expect(provider.settings?.baseURL).toBe("https://llm-proxy.example/direct/codex")
      expect(provider.settings?.transport).toBe("websocket")
      expect(provider.settings?.encoding).toBeUndefined()
    }),
  )
})
