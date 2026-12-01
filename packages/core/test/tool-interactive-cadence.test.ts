import { describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Config } from "@opencode-ai/core/config"
import { ConfigExperimental } from "@opencode-ai/core/config/experimental"
import { ConfigInteractive } from "@opencode-ai/core/config/interactive"
import { ConfigToolOutput } from "@opencode-ai/core/config/tool-output"
import { EventCoalescing } from "@opencode-ai/core/observability/event-coalescing"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Global } from "@opencode-ai/core/global"
import { Location } from "@opencode-ai/core/location"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { SessionV2 } from "@opencode-ai/core/session"
import { InteractiveGovernor } from "@opencode-ai/core/tool/interactive/governor"
import { InteractiveLedger } from "@opencode-ai/core/tool/interactive/ledger"
import { InteractiveProcess } from "@opencode-ai/core/tool/interactive/runtime"
import { InteractiveSpool } from "@opencode-ai/core/tool/interactive/spool"
import { InteractiveJobs, type ProgressUpdate } from "@opencode-ai/core/tool/interactive/store"
import { configLayer } from "./fixture/config"
import { fakeProcess, type FakeRuntime } from "./fixture/interactive-process"
import { location } from "./fixture/location"
import { tmpdir } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"

const it = testEffect(Layer.empty)

const sessionID = SessionV2.ID.make("ses_interactive_cadence")

interface Services {
  readonly jobs: InteractiveJobs.Interface
  readonly runtime: FakeRuntime
}

interface Sample {
  readonly update: ProgressUpdate
  readonly at: number
}

const collector = () => {
  const samples: Sample[] = []
  const onProgress = (update: ProgressUpdate) =>
    Effect.sync(() => {
      samples.push({ update, at: Date.now() })
    })
  return { samples, onProgress }
}

const withJobs = <A, E, R>(
  body: (services: Services) => Effect.Effect<A, E, R>,
  options: {
    readonly experimental?: ConfigExperimental.Experimental
    readonly quietWindowMs?: number
    readonly schedule?: ReadonlyArray<{ readonly bytes?: string; readonly delayMs?: number; readonly exit?: number }>
  } = {},
) =>
  Effect.acquireUseRelease(
    Effect.promise(() => tmpdir()),
    (tmp) => {
      const runtime = fakeProcess({ schedule: options.schedule })
      const graph = AppNodeBuilder.build(
        LayerNode.group([
          InteractiveJobs.node,
          InteractiveSpool.node,
          InteractiveLedger.node,
          InteractiveGovernor.node,
          FSUtil.node,
        ]),
        [
          [
            Location.node,
            Layer.succeed(Location.Service, Location.Service.of(location({ directory: AbsolutePath.make(tmp.path) }))),
          ],
          [Global.node, Global.layerWith({ data: tmp.path })],
          [
            Config.node,
            configLayer({
              ...(options.experimental ? { experimental: options.experimental } : {}),
              interactive: new ConfigInteractive.Info({ quiet_window_ms: options.quietWindowMs ?? 40 }),
              tool_output: new ConfigToolOutput.Info({ max_lines: 10_000, max_bytes: 1_000_000 }),
            }),
          ],
          [InteractiveProcess.node, runtime.layer],
        ],
      )
      return Effect.gen(function* () {
        return yield* body({ jobs: yield* InteractiveJobs.Service, runtime })
      }).pipe(Effect.provide(graph))
    },
    (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
  )

/**
 * Overrides `OPENCODE_EVENT_PART_COALESCE_MS` for the body and restores the
 * previous value afterwards; the store resolves the interval through the flag
 * module per settle call (specs/event-coalescing.md, R3.1/R3.2).
 */
const withEnv = (value: string | undefined) =>
  <A, E, R>(self: Effect.Effect<A, E, R>) =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        const prev = process.env["OPENCODE_EVENT_PART_COALESCE_MS"]
        if (value === undefined) delete process.env["OPENCODE_EVENT_PART_COALESCE_MS"]
        else process.env["OPENCODE_EVENT_PART_COALESCE_MS"] = value
        return prev
      }),
      () => self,
      (prev) =>
        Effect.sync(() => {
          if (prev === undefined) delete process.env["OPENCODE_EVENT_PART_COALESCE_MS"]
          else process.env["OPENCODE_EVENT_PART_COALESCE_MS"] = prev
        }),
    )

/** Banner, quiet gap (lets start settle waiting), then continuous output and exit. */
const flowingSchedule = () => [
  { bytes: "banner\n" },
  { bytes: "more\n", delayMs: 10 },
  { bytes: "long-0\n", delayMs: 120 },
  ...Array.from({ length: 16 }, (_, index) => ({ bytes: `line-${index}\n`, delayMs: 15 })),
  { exit: 0, delayMs: 15 },
]

describe("interactive tool progress cadence", () => {
  it.live(
    "intermediate updates space at least one interval apart and the transition publishes promptly (T7/R2.1/R2.2)",
    () =>
      withEnv("60")(
        withJobs(
          ({ jobs }) =>
            Effect.gen(function* () {
              const progress = collector()
              const started = yield* jobs.start({
                sessionID,
                command: "./chatty",
                onProgress: progress.onProgress,
              })
              expect(started.status).toBe("waiting")

              const final = yield* jobs.wait({
                sessionID,
                jobID: started.jobID,
                timeout: 2000,
                onProgress: progress.onProgress,
              })
              expect(final.status).toBe("done")

              // samples[0] is the start settle; the last sample reports the
              // done transition; everything between is the wait-loop cadence
              const samples = progress.samples
              expect(samples.length).toBeGreaterThanOrEqual(3)
              const terminal = samples.at(-1)
              expect(terminal?.update.status).toBe("done")
              const interims = samples.slice(1, -1)
              expect(interims.length).toBeGreaterThanOrEqual(1)
              for (let index = 1; index < interims.length; index++) {
                const spacing = interims[index]!.at - interims[index - 1]!.at
                expect(spacing).toBeGreaterThanOrEqual(50)
              }
              // the done transition publishes before wait returns
              expect(terminal!.at).toBeLessThanOrEqual(Date.now() + 5)
            }),
          { schedule: flowingSchedule() },
        ),
      ),
  )

  it.live(
    "the config key governs the V2 cadence when the env is unset (T8/R3.1)",
    () =>
      withEnv(undefined)(
        withJobs(
          ({ jobs }) =>
            Effect.gen(function* () {
              const progress = collector()
              const started = yield* jobs.start({
                sessionID,
                command: "./chatty",
                onProgress: progress.onProgress,
              })
              expect(started.status).toBe("waiting")
              const final = yield* jobs.wait({
                sessionID,
                jobID: started.jobID,
                timeout: 2000,
                onProgress: progress.onProgress,
              })
              expect(final.status).toBe("done")

              const samples = progress.samples.slice(1, -1)
              expect(samples.length).toBeGreaterThanOrEqual(2)
              for (let index = 1; index < samples.length; index++) {
                const spacing = samples[index]!.at - samples[index - 1]!.at
                expect(spacing).toBeGreaterThanOrEqual(50)
              }
            }),
          {
            experimental: new ConfigExperimental.Experimental({ event: { part_coalesce_ms: 60 } }),
            schedule: flowingSchedule(),
          },
        ),
      ),
  )

  it.live(
    "progress counters count published, coalesced, and flushed updates (T11/R4.1 progress type)",
    () =>
      withEnv("60")(
        withJobs(
          ({ jobs }) =>
            Effect.gen(function* () {
              const before = EventCoalescing.snapshot()
              const progress = collector()
              const started = yield* jobs.start({
                sessionID,
                command: "./chatty",
                onProgress: progress.onProgress,
              })
              yield* jobs.wait({
                sessionID,
                jobID: started.jobID,
                timeout: 2000,
                onProgress: progress.onProgress,
              })

              const after = EventCoalescing.snapshot()
              const counters = after[EventCoalescing.TOOL_PROGRESS]
              expect(counters).toBeDefined()
              const published = counters!.published - (before[EventCoalescing.TOOL_PROGRESS]?.published ?? 0)
              const coalesced = counters!.coalesced - (before[EventCoalescing.TOOL_PROGRESS]?.coalesced ?? 0)
              const flushed = counters!.flushed - (before[EventCoalescing.TOOL_PROGRESS]?.flushed ?? 0)
              expect(published).toBe(progress.samples.length)
              expect(flushed).toBe(published)
              expect(coalesced).toBeGreaterThanOrEqual(1)
            }),
          { schedule: flowingSchedule() },
        ),
      ),
  )
})
