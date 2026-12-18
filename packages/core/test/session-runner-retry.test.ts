import { describe, expect, test } from "bun:test"
import { AIError, HttpContext } from "@opencode/ai/effect"
import { ModelRetry } from "@opencode/core/model-retry"
import { Agent } from "@opencode/schema/agent"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/core/provider"
import { SessionSchema } from "@opencode/core/session/schema"
import { SessionRunnerRetry } from "@opencode/core/session/runner/retry"
import { toSessionError } from "@opencode/core/session/to-session-error"
import { Clock, Duration, Effect, Fiber } from "effect"
import { TestClock } from "effect/testing"
import { it } from "./lib/effect"

const timeout = new AIError({
  reason: new AIError.Timeout({ message: "Timed out", operation: "request" }),
})
const internal = new AIError({ reason: new AIError.Provider({ problem: "internal", message: "internal" }) })
const dnsFailure = new AIError({
  reason: new AIError.Network({
    message: "getaddrinfo ENOTFOUND opencode.ai",
    transport: "http",
    operation: "request",
    code: "ENOTFOUND",
    url: "https://opencode.ai/zen/v1/responses",
  }),
})
const refused = new AIError({
  reason: new AIError.Network({
    message: "Unable to connect",
    transport: "http",
    operation: "request",
    code: "ECONNREFUSED",
  }),
})
const certificate = new AIError({
  reason: new AIError.Network({
    message: "DEPTH_ZERO_SELF_SIGNED_CERT: self signed certificate",
    transport: "http",
    operation: "request",
    code: "DEPTH_ZERO_SELF_SIGNED_CERT",
  }),
})

const input = (cause: AIError, overrides?: ModelRetry.Overrides) => ({
  cause,
  error: toSessionError(cause),
  agent: Agent.ID.make("build"),
  model: Model.Ref.make({ id: Model.ID.make("model"), providerID: Provider.ID.make("provider") }),
  hook: () => Effect.void,
  retry: cause.isRetryable,
  ...(overrides === undefined ? {} : { overrides }),
})

// Decisions for `count` consecutive failures of the same cause within one step.
const decisions = (cause: AIError, count: number, overrides?: ModelRetry.Overrides) =>
  Effect.gen(function* () {
    const policy = yield* SessionRunnerRetry.policy(SessionSchema.ID.make("ses_retry"))
    const results: boolean[] = []
    for (let i = 0; i < count; i++) results.push((yield* policy(input(cause, overrides))).retry)
    return results
  })

// Delays for the first `count` retryable failures, without advancing the clock.
const delays = (cause: AIError, count: number, overrides?: ModelRetry.Overrides) =>
  Effect.gen(function* () {
    const policy = yield* SessionRunnerRetry.policy(SessionSchema.ID.make("ses_retry"))
    const results: number[] = []
    for (let i = 0; i < count; i++) {
      const decision = yield* policy(input(cause, overrides))
      if (!decision.retry) break
      results.push(decision.delay)
    }
    return results
  })

describe("SessionRunnerRetry.policy", () => {
  it.effect("stops retrying transport timeouts after three attempts", () =>
    Effect.gen(function* () {
      expect(yield* decisions(timeout, 4)).toEqual([true, true, true, false])
    }),
  )

  it.effect("keeps the general allowance for other transient failures", () =>
    Effect.gen(function* () {
      expect(yield* decisions(internal, 11)).toEqual([...Array(10).fill(true), false])
    }),
  )

  it.effect("keeps retrying an unreachable host for an hour with gaps of at most 30 seconds", () =>
    Effect.gen(function* () {
      const policy = yield* SessionRunnerRetry.policy(SessionSchema.ID.make("ses_retry"))
      const started = yield* Clock.currentTimeMillis
      const delays: number[] = []
      while (true) {
        const decision = yield* policy(input(dnsFailure))
        if (!decision.retry) break
        delays.push(decision.delay)
        yield* TestClock.adjust(Duration.millis(decision.delay))
      }
      const waited = (yield* Clock.currentTimeMillis) - started
      expect(delays.length).toBeGreaterThan(100)
      expect(Math.max(...delays)).toBeLessThanOrEqual(30_000)
      expect(waited).toBeGreaterThanOrEqual(Duration.toMillis(ModelRetry.UNREACHABLE_WINDOW))
      expect(waited).toBeLessThanOrEqual(Duration.toMillis(ModelRetry.UNREACHABLE_WINDOW) + 30_000)
    }),
  )

  it.effect("keeps a refused connection on the general allowance", () =>
    Effect.gen(function* () {
      expect(ModelRetry.isUnreachable(refused)).toBe(false)
      expect(yield* decisions(refused, 11)).toEqual([...Array(10).fill(true), false])
    }),
  )

  it.effect("doesn't retry a certificate failure even when the transport marks it retryable", () =>
    Effect.gen(function* () {
      expect(certificate.isRetryable).toBe(true)
      const policy = yield* SessionRunnerRetry.policy(SessionSchema.ID.make("ses_retry"))
      expect((yield* policy({ ...input(certificate), retry: true })).retry).toBe(false)
    }),
  )

  it.effect("doesn't spend the general allowance on an unreachable host", () =>
    Effect.gen(function* () {
      const policy = yield* SessionRunnerRetry.policy(SessionSchema.ID.make("ses_retry"))
      for (let i = 0; i < 20; i++) expect((yield* policy(input(dnsFailure))).retry).toBe(true)
      const results: boolean[] = []
      for (let i = 0; i < 11; i++) results.push((yield* policy(input(internal))).retry)
      expect(results).toEqual([...Array(10).fill(true), false])
    }),
  )
})

describe("SessionRunnerRetry policy per-provider overrides", () => {
  const limited = new AIError({
    reason: new AIError.RateLimit({ message: "rate limited", retryAfterMs: 20_000 }),
  })

  it.effect("honors a smaller per-provider retry budget", () =>
    Effect.gen(function* () {
      expect(yield* decisions(internal, 4, { retries: 2 })).toEqual([true, true, false, false])
    }),
  )

  it.effect("retries: 0 fails the request on the first failure", () =>
    Effect.gen(function* () {
      expect(yield* decisions(internal, 2, { retries: 0 })).toEqual([false, false])
    }),
  )

  it.effect("keeps the built-in budget when the provider names none", () =>
    Effect.gen(function* () {
      expect(yield* decisions(internal, 11)).toEqual([...Array(10).fill(true), false])
    }),
  )

  it.effect("doesn't let unreachable retries spend a custom budget", () =>
    Effect.gen(function* () {
      expect(yield* decisions(dnsFailure, 5, { retries: 0 })).toEqual([...Array(5).fill(true)])
    }),
  )

  it.effect("caps computed delays at the provider's maxRetryDelaySec", () =>
    Effect.gen(function* () {
      const capped = yield* delays(internal, 5, { maxRetryDelaySec: 5 })
      expect(capped.length).toBe(5)
      // The uncapped gaps grow to 10s; the cap holds after jitter.
      expect(Math.max(...capped)).toBeLessThanOrEqual(5_000)
      expect(Math.max(...capped)).toBeGreaterThan(0)
    }),
  )

  it.effect("leaves computed delays uncapped without maxRetryDelaySec", () =>
    Effect.gen(function* () {
      const uncapped = yield* delays(internal, 5)
      expect(Math.max(...uncapped)).toBeGreaterThan(5_000)
    }),
  )

  it.effect("lets an explicit retry-after override the cap", () =>
    Effect.gen(function* () {
      expect(yield* delays(limited, 1, { maxRetryDelaySec: 5 })).toEqual([20_000])
    }),
  )

  it.effect("keeps the 15-minute bound on provider-requested delays", () =>
    Effect.gen(function* () {
      const long = new AIError({
        reason: new AIError.RateLimit({ message: "rate limited", retryAfterMs: 20 * 60 * 1000 }),
      })
      expect(yield* delays(long, 1, { maxRetryDelaySec: 5 })).toEqual([15 * 60 * 1000])
    }),
  )
})

describe("ModelRetry.retryOneShot", () => {
  it.effect("doesn't replay a call whose response was cut off by the network going down", () =>
    Effect.gen(function* () {
      let calls = 0
      const cutOff = new AIError({
        reason: new AIError.Network({
          message: "Network is down",
          transport: "http",
          operation: "read",
          code: "ENETDOWN",
        }),
      })
      yield* ModelRetry.retryOneShot(Effect.suspend(() => (calls++, Effect.fail(cutOff)))).pipe(Effect.flip)
      expect(calls).toBe(1)
    }),
  )

  it.effect("doesn't replay a call cut off after a successful response that said to retry", () =>
    Effect.gen(function* () {
      let calls = 0
      const cutOff = new AIError({
        reason: new AIError.Network({
          message: "Connection lost while reading the response: ECONNRESET",
          transport: "http",
          operation: "read",
          code: "ECONNRESET",
          http: new HttpContext({ url: "https://example.com", status: 200, headers: { "x-should-retry": "true" } }),
        }),
      })
      yield* ModelRetry.retryOneShot(Effect.suspend(() => (calls++, Effect.fail(cutOff)))).pipe(Effect.flip)
      expect(calls).toBe(1)
    }),
  )
})

describe("ModelRetry.retry", () => {
  it.effect("honors the per-provider retry budget", () =>
    Effect.gen(function* () {
      let calls = 0
      const fiber = yield* Effect.forkChild(
        ModelRetry.retry(Effect.suspend(() => (calls++, Effect.fail(internal))), { retries: 2 }),
      )
      yield* TestClock.adjust(Duration.seconds(60))
      yield* Fiber.join(fiber).pipe(Effect.flip)
      expect(calls).toBe(3)
    }),
  )

  it.effect("retries a retryable call by default ten times", () =>
    Effect.gen(function* () {
      let calls = 0
      const fiber = yield* Effect.forkChild(
        ModelRetry.retry(Effect.suspend(() => (calls++, Effect.fail(internal)))),
      )
      yield* TestClock.adjust(Duration.minutes(5))
      yield* Fiber.join(fiber).pipe(Effect.flip)
      expect(calls).toBe(11)
    }),
  )
})

describe("toSessionError", () => {
  test("names the network when the provider's host can't be reached", () => {
    expect(toSessionError(dnsFailure)).toEqual({
      type: "provider.transport",
      message: "Can't reach opencode.ai. Check the network connection. (getaddrinfo ENOTFOUND opencode.ai)",
    })
    expect(toSessionError(refused)).toEqual({ type: "provider.transport", message: "Unable to connect" })
  })

  test("explains the stale trust store on a certificate failure", () => {
    expect(toSessionError(certificate).message).toContain("opencode service restart")
  })
})
