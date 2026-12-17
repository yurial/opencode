import { describe, expect } from "bun:test"
import path from "node:path"
import { existsSync, readFileSync, statSync } from "node:fs"
import { Cause, Effect, Exit, Fiber, Layer, Option } from "effect"
import { Config } from "@opencode/core/config"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Location } from "@opencode/core/location"
import type { StreamEvent } from "@opencode/core/persistent-pty/daemon"
import { PersistentPty } from "@opencode/core/persistent-pty"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { InteractiveJobs } from "@opencode/core/interactive/store"
import { InteractiveJob } from "@opencode/core/interactive/job"
import { Pty } from "@opencode/schema/pty"
import { ConfigInteractive } from "@opencode/schema/config/interactive"
import { ConfigToolOutput } from "@opencode/schema/config/tool-output"
import { Document, Info } from "@opencode/schema/config"
import { Global } from "@opencode/util/global"
import { tmpdirScoped } from "../fixture/tmpdir"
import { location } from "../fixture/location"
import { testEffect } from "../lib/effect"

// ---------------------------------------------------------------------------
// Fake PersistentPty: a scripted terminal set with no daemon. `respond` turns
// stdin writes into output/exit events, like a tiny REPL.
// ---------------------------------------------------------------------------

type Proc = {
  readonly id: number
  readonly ptyID: Pty.ID
  readonly info: PersistentPty.Info
  readonly args: readonly string[]
  writes: string[]
  removed: boolean
  emitted: number
  exited: boolean
  readonly subscribers: Map<string, Subscriber>
}

type Subscriber = {
  readonly onEvent: (event: StreamEvent) => void
  active: boolean
  pending: StreamEvent[]
}

const encoder = new TextEncoder()

class Fake {
  nextID = 1
  readonly processes = new Map<number, Proc>()
  respond: ((input: string) => { readonly bytes?: string; readonly exit?: number } | undefined) | undefined

  private create(sessionID: Session.ID, input: Parameters<PersistentPty.Interface["create"]>[1]) {
    // Like the real service: a cwd that is not a directory fails the spawn.
    if (!existsSync(input.cwd ?? "") || !statSync(input.cwd ?? "").isDirectory())
      return Effect.fail(
        new PersistentPty.InvalidCwdError({ cwd: input.cwd ?? "", message: `cwd is not a directory: ${input.cwd}` }),
      )
    const id = this.nextID++
    const args = [...input.args]
    const info = {
      ...Pty.Info.make({
        id: Pty.ID.make(`pty_persistent_${id}`),
        title: input.title ?? "test",
        command: input.command ?? "sh",
        args,
        cwd: input.cwd ?? "/",
        status: "running",
        pid: 1000 + id,
      }),
      sessionID,
      userTitle: null,
      foregroundProcess: null,
      size: { cols: input.cols ?? 80, rows: input.rows ?? 24 },
      output: { head: 0, tail: 0 },
    } as PersistentPty.Info
    const proc: Proc = {
      id,
      ptyID: info.id,
      info,
      args,
      writes: [],
      removed: false,
      emitted: 0,
      exited: false,
      subscribers: new Map(),
    }
    this.processes.set(id, proc)
    return Effect.succeed(info)
  }

  private proc(ptyID: Pty.ID): Proc {
    const id = Number(ptyID.slice("pty_persistent_".length))
    const found = this.processes.get(id)
    if (!found) throw new Error(`no fake process for ${ptyID}`)
    return found
  }

  /** The only process, when the test spawned exactly one. */
  only(): Proc {
    if (this.processes.size !== 1) throw new Error(`expected one fake process, got ${this.processes.size}`)
    return [...this.processes.values()][0]!
  }

  /** The most recently spawned process. */
  last(): Proc {
    const all = [...this.processes.values()]
    if (all.length === 0) throw new Error("no fake process")
    return all.at(-1)!
  }

  /** The stdin writes the process received, in order. */
  writesOf(ptyID: Pty.ID) {
    return this.proc(ptyID).writes
  }

  /** The command line the process was spawned with: `[shell, ...args]`. */
  spawn(ptyID: Pty.ID) {
    const proc = this.proc(ptyID)
    return { command: proc.info.command, args: proc.args, cwd: proc.info.cwd }
  }

  emit(ptyID: Pty.ID, text: string) {
    const proc = this.proc(ptyID)
    const data = encoder.encode(text)
    const event: StreamEvent = { type: "output", start: proc.emitted, end: proc.emitted + data.length, data }
    proc.emitted += data.length
    this.fire(proc, event)
  }

  exit(ptyID: Pty.ID, exitCode?: number) {
    const proc = this.proc(ptyID)
    if (proc.exited) return
    proc.exited = true
    this.fire(proc, { type: "exited", exitCode, finalOffset: proc.emitted })
  }

  private fire(proc: Proc, event: StreamEvent) {
    for (const subscriber of proc.subscribers.values()) {
      if (subscriber.active) subscriber.onEvent(event)
      else subscriber.pending.push(event)
    }
  }

  layer: Layer.Layer<PersistentPty.Service> = Layer.mock(PersistentPty.Service, {
    handoffPrepared: () => false,
    create: (sessionID, input) => this.create(sessionID, input),
    attach: (ptyID, input) =>
      Effect.suspend(() => {
        const proc = this.proc(ptyID)
        if (proc.removed) return Effect.fail(new PersistentPty.NotFoundError({ ptyID }))
        const subscriber: Subscriber = { onEvent: input.onEvent, active: false, pending: [] }
        proc.subscribers.set(input.attachmentID, subscriber)
        return Effect.succeed({
          info: proc.info,
          role: input.role,
          generation: 1,
          replay: {
            requestedOffset: input.cursor,
            availableOffset: 0,
            endOffset: proc.emitted,
            truncated: false,
            data: new Uint8Array(),
          },
          activate: () => {
            if (subscriber.active) return
            subscriber.active = true
            for (const event of subscriber.pending) subscriber.onEvent(event)
            subscriber.pending.length = 0
          },
          detach: () => {
            proc.subscribers.delete(input.attachmentID)
          },
        })
      }),
    input: (ptyID, _attachmentID, _cols, _rows, data) =>
      Effect.suspend(() => {
        const proc = this.proc(ptyID)
        if (proc.removed || proc.exited) return Effect.fail(new PersistentPty.NotFoundError({ ptyID }))
        const text = Buffer.from(data).toString("utf8")
        proc.writes.push(text)
        const reply = this.respond?.(text)
        if (reply?.bytes !== undefined) this.emit(ptyID, reply.bytes)
        if (reply?.exit !== undefined) this.exit(ptyID, reply.exit)
        return Effect.void
      }),
    remove: (ptyID) =>
      Effect.suspend(() => {
        const proc = this.proc(ptyID)
        if (proc.removed) return Effect.fail(new PersistentPty.NotFoundError({ ptyID }))
        proc.removed = true
        return Effect.void
      }),
  })
}

// ---------------------------------------------------------------------------
// Graph
// ---------------------------------------------------------------------------

const sessionID = Session.ID.make("ses_interactive_test")
const otherSessionID = Session.ID.make("ses_interactive_other")

type Config = { interactive?: ConfigInteractive.Info; toolOutput?: ConfigToolOutput.Info }

const graph = (fake: Fake, directory: string, data: string, config?: Config) =>
  AppNodeBuilder.build(LayerNode.group([InteractiveJobs.node]), [
    PersistentPty.node.replace(fake.layer),
    Config.node.replace(
      Config.testLayer([
        new Document({
          type: "document",
          info: new Info({
            ...(config?.interactive ? { interactive: config.interactive } : {}),
            ...(config?.toolOutput ? { tool_output: config.toolOutput } : {}),
          }),
        }),
      ]),
    ),
    Location.node.replace(
      Layer.succeed(
        Location.Service,
        Location.Service.of(
          location(Location.Ref.make({ directory: AbsolutePath.make(directory) }), {
            projectDirectory: AbsolutePath.make(directory),
          }),
        ),
      ),
    ),
    Global.node.replace(Global.layerWith({ data, state: path.join(data, "state") })),
  ])

/** The quiet window shrinks through config so settles are fast and deterministic. */
const fast = { interactive: new ConfigInteractive.Info({ quiet_window_ms: 20 }) }

const withJobs = <A, E, R>(
  body: (fake: Fake, jobs: InteractiveJobs.Interface) => Effect.Effect<A, E, R>,
  config: Config = fast,
) =>
  Effect.gen(function* () {
    const tmp = yield* tmpdirScoped()
    const data = path.join(tmp.path, "data")
    const fake = new Fake()
    return yield* Effect.gen(function* () {
      return yield* body(fake, yield* InteractiveJobs.Service)
    }).pipe(Effect.provide(graph(fake, tmp.path, data, config)))
  })

const it = testEffect(Layer.empty)

const failWith = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const exit = yield* Effect.exit(effect)
    if (!Exit.isFailure(exit)) return yield* Effect.die("expected the effect to fail")
    return Option.getOrUndefined(Cause.findErrorOption(exit.cause))
  })

/** Starts a job, lets the fake process print `banner`, and joins the settled start result. */
const startWith = Effect.fn("interactive-start-with")(function* (jobs: InteractiveJobs.Interface, fake: Fake, command: string, banner: string, request: { timeout?: number } = {}) {
  const started = yield* jobs
    .start({ sessionID, command, ...request })
    .pipe(Effect.forkScoped({ startImmediately: true }))
  yield* Effect.sleep(20)
  const proc = fake.last()
  fake.emit(proc.ptyID, banner)
  return { result: yield* Fiber.join(started), ptyID: proc.ptyID }
})

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("InteractiveJobs", () => {
  it.live("start settles waiting on a banner and carries the budget and output file", () =>
    withJobs((fake, jobs) =>
      Effect.gen(function* () {
        const { result } = yield* startWith(jobs, fake, "gdb ./a.out", "gdb banner\n> ")

        expect(result.status).toBe("waiting")
        expect(result.output).toBe("gdb banner\n> ")
        expect(result.truncated).toBe(false)
        expect(result.exchanges).toBe(1)
        expect(result.exchangesRemaining).toBe(InteractiveJob.DEFAULT_MAX_EXCHANGES - 1)
        expect(result.jobID.startsWith("ijob_")).toBe(true)
        expect(existsSync(result.outputPath)).toBe(true)
        expect(readFileSync(result.outputPath, "utf8")).toBe("gdb banner\n> ")
        expect(fake.only().writes).toEqual([])
      }),
    ),
  )

  it.live("start runs the command string under the selected shell like bash does", () =>
    withJobs((fake, jobs) =>
      Effect.gen(function* () {
        const started = yield* jobs
          .start({ sessionID, command: "echo hi" })
          .pipe(Effect.forkScoped({ startImmediately: true }))
        yield* Effect.sleep(20)
        fake.exit(fake.only().ptyID, 0)
        yield* Fiber.join(started)
        expect(fake.spawn(fake.only().ptyID)).toMatchObject({ args: ["-c", "echo hi"] })
        expect(fake.only().removed).toBe(false)
      }),
    ),
  )

  it.live("start settles done when the process exits with zero, failed otherwise", () =>
    withJobs((fake, jobs) =>
      Effect.gen(function* () {
        const { result, ptyID } = yield* startWith(jobs, fake, "true", "early\n")
        fake.exit(ptyID, 0)
        // the start call settled before the exit, so wait replays the terminal state; the output sits in the file
        const done = yield* jobs.wait({ sessionID, jobID: result.jobID })
        expect(done.status).toBe("done")
        expect(done.exit).toBe(0)
        expect(done.output).toBe("")
        expect(readFileSync(done.outputPath, "utf8")).toBe("early\n")
        expect(done.exchanges).toBe(2)

        const failing = yield* startWith(jobs, fake, "false", "boom\n")
        fake.exit(failing.ptyID, 3)
        const failed = yield* jobs.wait({ sessionID, jobID: failing.result.jobID })
        expect(failed.status).toBe("failed")
        expect(failed.exit).toBe(3)
      }),
    ),
  )

  it.live("start reports a spawn failure as a terminal failed result", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const data = path.join(tmp.path, "data")
      const fake = new Fake()
      yield* Effect.gen(function* () {
        const jobs = yield* InteractiveJobs.Service
        const result = yield* jobs.start({ sessionID, command: "echo hi", workdir: path.join(tmp.path, "missing-dir") })
        expect(result.status).toBe("failed")
        expect(result.output).toContain("Failed to spawn interactive process")
        expect(result.exchanges).toBe(1)
        expect(existsSync(result.outputPath)).toBe(true)
        expect(fake.processes.size).toBe(0)
      }).pipe(Effect.provide(graph(fake, tmp.path, data)))
    }),
  )

  it.live("write feeds stdin, echoes output, and the exit ends the job", () =>
    withJobs((fake, jobs) =>
      Effect.gen(function* () {
        const { result, ptyID } = yield* startWith(jobs, fake, "repl", "repl> ")
        expect(result.status).toBe("waiting")

        // A REPL: echoes every line; `quit` exits with 7.
        fake.respond = (input) => (input === "quit\n" ? { exit: 7 } : { bytes: `got: ${input}` })

        const written = yield* jobs.write({ sessionID, jobID: result.jobID, input: "break main\n" })
        expect(written.status).toBe("waiting")
        expect(written.output).toBe("got: break main\n")
        expect(written.exchanges).toBe(2)
        expect(fake.writesOf(ptyID)).toEqual(["break main\n"])

        const quit = yield* jobs.write({ sessionID, jobID: result.jobID, input: "quit\n" })
        expect(quit.status).toBe("failed")
        expect(quit.exit).toBe(7)
        expect(fake.writesOf(ptyID)).toEqual(["break main\n", "quit\n"])

        // wait on the terminal job replays idempotently with empty new output
        const replay = yield* jobs.wait({ sessionID, jobID: result.jobID })
        expect(replay.status).toBe("failed")
        expect(replay.exit).toBe(7)
        expect(replay.output).toBe("")
      }),
    ),
  )

  it.live("write signals EOF and rejects empty writes", () =>
    withJobs((fake, jobs) =>
      Effect.gen(function* () {
        const { result, ptyID } = yield* startWith(jobs, fake, "cat", "ready ")

        expect((yield* failWith(jobs.write({ sessionID, jobID: result.jobID, input: "" })))?._tag).toBe(
          "InteractiveJobs.EmptyWriteError",
        )
        yield* jobs.write({ sessionID, jobID: result.jobID, input: "", eof: true })
        expect(fake.writesOf(ptyID)).toEqual(["\u0004"])
      }),
    ),
  )

  it.live("write to a terminal job fails naming the status and output path", () =>
    withJobs((fake, jobs) =>
      Effect.gen(function* () {
        const { result, ptyID } = yield* startWith(jobs, fake, "cat", "ready ")
        fake.exit(ptyID, 0)
        yield* jobs.wait({ sessionID, jobID: result.jobID })

        const error = yield* failWith(jobs.write({ sessionID, jobID: result.jobID, input: "late\n" }))
        expect(error?._tag).toBe("InteractiveJobs.TerminalJobError")
        if (error?._tag === "InteractiveJobs.TerminalJobError") {
          expect(error.status).toBe("done")
          expect(error.outputPath).toBe(result.outputPath)
        }
      }),
    ),
  )

  it.live("job ids are session-scoped and unknown ids fail", () =>
    withJobs((fake, jobs) =>
      Effect.gen(function* () {
        const { result } = yield* startWith(jobs, fake, "cat", "ready ")

        expect((yield* failWith(jobs.wait({ sessionID: otherSessionID, jobID: result.jobID })))?._tag).toBe(
          "InteractiveJobs.UnknownJobError",
        )
        expect((yield* failWith(jobs.wait({ sessionID, jobID: "ijob_missing" })))?._tag).toBe(
          "InteractiveJobs.UnknownJobError",
        )
      }),
    ),
  )

  it.live("wait returns timeout with the process still alive, then delivers the exit", () =>
    withJobs(
      (fake, jobs) =>
        Effect.gen(function* () {
          const { result, ptyID } = yield* startWith(jobs, fake, "sleep", "working\n")

          const timedOut = yield* jobs.wait({ sessionID, jobID: result.jobID, timeout: 60 })
          expect(timedOut.status).toBe("timeout")
          expect(timedOut.output).toBe("")

          fake.exit(ptyID, 0)
          const done = yield* jobs.wait({ sessionID, jobID: result.jobID })
          expect(done.status).toBe("done")
          expect(done.exit).toBe(0)
        }),
      { interactive: new ConfigInteractive.Info({ quiet_window_ms: 20, wait_timeout_ms: 300 }) },
    ),
  )

  it.live("wait blocks until exit and reports the output accumulated since the last result", () =>
    withJobs(
      (fake, jobs) =>
        Effect.gen(function* () {
          const { result, ptyID } = yield* startWith(jobs, fake, "builder", "started\n")

          const waiting = yield* jobs
            .wait({ sessionID, jobID: result.jobID })
            .pipe(Effect.forkScoped({ startImmediately: true }))
          yield* Effect.sleep(40)
          fake.emit(ptyID, "later output\n")
          yield* Effect.sleep(20)
          fake.exit(ptyID, 0)
          const done = yield* Fiber.join(waiting)
          expect(done.status).toBe("done")
          expect(done.output).toBe("later output\n")
        }),
      { interactive: new ConfigInteractive.Info({ quiet_window_ms: 20, wait_timeout_ms: 5_000 }) },
    ),
  )

  it.live("cancel kills the process, is idempotent, and consumes no exchange", () =>
    withJobs((fake, jobs) =>
      Effect.gen(function* () {
        const { result } = yield* startWith(jobs, fake, "server", "listening\n")
        expect(result.exchanges).toBe(1)

        const cancelled = yield* jobs.cancel({ sessionID, jobID: result.jobID })
        expect(cancelled.status).toBe("cancelled")
        expect(cancelled.reason).toBe("model")
        expect(cancelled.exchanges).toBe(1)
        expect(fake.only().removed).toBe(true)

        const again = yield* jobs.cancel({ sessionID, jobID: result.jobID })
        expect(again.status).toBe("cancelled")
        expect(again.exchanges).toBe(1)
      }),
    ),
  )

  it.live("cancel returns the drained output produced before the kill", () =>
    withJobs((fake, jobs) =>
      Effect.gen(function* () {
        const { result, ptyID } = yield* startWith(jobs, fake, "flood", "one\ntwo\n")
        fake.emit(ptyID, "three\n")

        const cancelled = yield* jobs.cancel({ sessionID, jobID: result.jobID })
        expect(cancelled.status).toBe("cancelled")
        expect(cancelled.output).toBe("three\n")
        expect(readFileSync(cancelled.outputPath, "utf8")).toBe("one\ntwo\nthree\n")
      }),
    ),
  )

  it.live("start beyond max_jobs fails listing the live jobs", () =>
    withJobs(
      (fake, jobs) =>
        Effect.gen(function* () {
          const { result } = yield* startWith(jobs, fake, "one", "ready ")

          const error = yield* failWith(jobs.start({ sessionID, command: "two" }))
          expect(error?._tag).toBe("InteractiveGovernor.TooManyJobsError")
          if (error?._tag === "InteractiveGovernor.TooManyJobsError") expect(error.liveJobIDs).toEqual([result.jobID])

          // a different session is not limited by this session's job
          const other = yield* jobs.start({ sessionID: otherSessionID, command: "three" })
          expect(other.status).toBe("waiting")
          yield* jobs.cancel({ sessionID: otherSessionID, jobID: other.jobID })
        }),
      { interactive: new ConfigInteractive.Info({ quiet_window_ms: 20, max_jobs: 1 }) },
    ),
  )

  it.live("concurrent calls against one job fail fast naming the in-flight call", () =>
    withJobs(
      (fake, jobs) =>
        Effect.gen(function* () {
          const { result } = yield* startWith(jobs, fake, "slow", "ready ")

          // the wait holds the job: no output for the quiet window, no deadline yet
          const holding = yield* jobs
            .wait({ sessionID, jobID: result.jobID, timeout: 2_000 })
            .pipe(Effect.forkScoped({ startImmediately: true }))
          yield* Effect.sleep(30)
          const error = yield* failWith(jobs.write({ sessionID, jobID: result.jobID, input: "x\n" }))
          expect(error?._tag).toBe("InteractiveJobs.BusyJobError")
          if (error?._tag === "InteractiveJobs.BusyJobError") expect(error.call).toBe("interactive_wait")

          yield* Fiber.interrupt(holding)
          yield* jobs.cancel({ sessionID, jobID: result.jobID })
        }),
      { interactive: new ConfigInteractive.Info({ quiet_window_ms: 5_000 }) },
    ),
  )

  it.live("exceeding the exchange budget auto-cancels with reason exchanges", () =>
    withJobs(
      (fake, jobs) =>
        Effect.gen(function* () {
          const { result } = yield* startWith(jobs, fake, "repl", "ready ")
          expect(result.exchanges).toBe(1)

          fake.respond = (input) => ({ bytes: `got: ${input}` })
          const exhausted = yield* jobs.write({ sessionID, jobID: result.jobID, input: "hello\n" })
          // the exhausted settle auto-cancels INSTEAD of delivering the alive result; the bytes are in the file
          expect(exhausted.status).toBe("cancelled")
          expect(exhausted.reason).toBe("exchanges")
          expect(exhausted.output).toBe("")
          expect(exhausted.exchangesRemaining).toBe(0)
          expect(fake.only().removed).toBe(true)
          expect(readFileSync(exhausted.outputPath, "utf8")).toBe("ready got: hello\n")

          expect((yield* failWith(jobs.write({ sessionID, jobID: result.jobID, input: "more\n" })))?._tag).toBe(
            "InteractiveJobs.TerminalJobError",
          )
        }),
      { interactive: new ConfigInteractive.Info({ quiet_window_ms: 20, max_exchanges: 1 }) },
    ),
  )

  it.live("the lifetime reaper kills expired jobs with reason lifetime", () =>
    withJobs((fake, jobs) =>
      Effect.gen(function* () {
        const { result } = yield* startWith(jobs, fake, "long", "ready ", { timeout: 80 })
        expect(result.status).toBe("waiting")

        const reaped = yield* jobs.wait({ sessionID, jobID: result.jobID, timeout: 5_000 })
        expect(reaped.status).toBe("cancelled")
        expect(reaped.reason).toBe("lifetime")
        yield* Effect.sleep(20)
        expect(fake.only().removed).toBe(true)
      }),
    ),
  )

  it.live("chunk-cap settles running and the cursor never replays elided bytes", () =>
    withJobs(
      (fake, jobs) =>
        Effect.gen(function* () {
          const { result } = yield* startWith(jobs, fake, "flood", "aaaaaaaaaaaaaaaaaaaaaaaa\n")

          expect(result.status).toBe("running")
          expect(result.truncated).toBe(true)
          expect(result.output.length).toBeLessThanOrEqual(16)
          // a later wait on the alive job starts after the elided bytes
          const next = yield* jobs.wait({ sessionID, jobID: result.jobID, timeout: 100 })
          expect(next.output).toBe("")
        }),
      {
        interactive: new ConfigInteractive.Info({ quiet_window_ms: 20 }),
        toolOutput: new ConfigToolOutput.Info({ max_lines: 2_000, max_bytes: 16 }),
      },
    ),
  )

  it.live("runtime shutdown kills every live job with reason session-close", () =>
    withJobs((fake, jobs) =>
      Effect.gen(function* () {
        const { result } = yield* startWith(jobs, fake, "server", "listening\n")

        yield* jobs.killAll({ reason: "session-close" })
        const done = yield* jobs.wait({ sessionID, jobID: result.jobID })
        expect(done.status).toBe("cancelled")
        expect(done.reason).toBe("session-close")
        expect(fake.only().removed).toBe(true)
      }),
    ),
  )
})
