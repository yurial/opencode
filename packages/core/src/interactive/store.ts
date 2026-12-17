export * as InteractiveJobs from "./store.js"

import path from "path"
import { mkdirSync } from "node:fs"
import { Context, Deferred, Effect, Exit, FiberSet, Layer, Schema } from "effect"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { Global } from "@opencode/util/global"
import type { Entry } from "@opencode/schema/config"
import { Pty } from "@opencode/schema/pty"
import { Config } from "../config.js"
import type { StreamEvent } from "../persistent-pty/daemon.js"
import { PersistentPty } from "../persistent-pty/index.js"
import { Location } from "../location.js"
import { ShellSelect } from "../shell/select.js"
import { SessionSchema } from "../session/schema.js"
import { ToolOutput } from "../tool-output.js"
import { InteractiveGovernor } from "./governor.js"
import { InteractiveJob, isTerminal } from "./job.js"
import type { CancelReason, Cursor, Result, Status } from "./job.js"

// ---------------------------------------------------------------------------
// Model-facing errors
// ---------------------------------------------------------------------------

/**
 * Unknown job: the jobID was never started in this runtime, the runtime
 * restarted since (job records do not survive restarts), or the jobID is
 * owned by another Session (job IDs are Session-scoped).
 */
export class UnknownJobError extends Schema.TaggedError<UnknownJobError>()(
  "InteractiveJobs.UnknownJobError",
  { jobID: Schema.String },
) {
  override get message() {
    return `Unknown interactive job: ${this.jobID}. Jobs do not survive runtime restarts.`
  }
}

/**
 * Write against a terminal job: terminal jobs accept no stdin. Names the
 * terminal status and the `outputPath` so the model can page the remaining
 * output with `read`. `wait`/`cancel` on terminal jobs are idempotent
 * successes instead.
 */
export class TerminalJobError extends Schema.TaggedError<TerminalJobError>()(
  "InteractiveJobs.TerminalJobError",
  { jobID: Schema.String, status: Schema.String, outputPath: Schema.String },
) {
  override get message() {
    return `Interactive job ${this.jobID} is already terminal (status: ${this.status}); full output: ${this.outputPath}`
  }
}

/**
 * A second call while another call is in flight for the same job fails fast,
 * naming the in-flight call. Calls against one job serialize in the job store.
 */
export class BusyJobError extends Schema.TaggedError<BusyJobError>()(
  "InteractiveJobs.BusyJobError",
  { jobID: Schema.String, call: Schema.String },
) {
  override get message() {
    return `Interactive job ${this.jobID} has a call in flight (${this.call}); wait for it to settle`
  }
}

/** `interactive_write` with `input: ""` and no `eof: true`. */
export class EmptyWriteError extends Schema.TaggedError<EmptyWriteError>()(
  "InteractiveJobs.EmptyWriteError",
  { jobID: Schema.String },
) {
  override get message() {
    return `Empty interactive_write to ${this.jobID}: include the text to send (with its trailing newline) or set eof: true`
  }
}

/** Everything `start`/`write`/`wait`/`cancel` can fail with, all model-facing. */
export type StoreError =
  | UnknownJobError
  | TerminalJobError
  | BusyJobError
  | EmptyWriteError
  | InteractiveGovernor.TooManyJobsError

// ---------------------------------------------------------------------------
// Requests
// ---------------------------------------------------------------------------

export interface StartRequest {
  readonly sessionID: SessionSchema.ID
  /** Shell command string, executed like bash's. */
  readonly command: string
  /** Absolute working directory; defaults to the active Location. */
  readonly workdir?: string
  /** Job lifetime in ms; default/clamped by the governor. */
  readonly timeout?: number
  /** Progress publisher under the in-flight call. */
  readonly onProgress?: (update: ProgressUpdate) => Effect.Effect<void>
}

export interface WriteRequest {
  readonly sessionID: SessionSchema.ID
  readonly jobID: string
  /** Exact bytes appended to the child's stdin; include "\n" yourself. */
  readonly input: string
  /** Signal end-of-input after writing (^D on the PTY). */
  readonly eof?: boolean
  /** Progress publisher under the in-flight call. */
  readonly onProgress?: (update: ProgressUpdate) => Effect.Effect<void>
}

export interface WaitRequest {
  readonly sessionID: SessionSchema.ID
  readonly jobID: string
  /** Deadline in ms; default/clamped by the governor. */
  readonly timeout?: number
  /** Progress publisher under the in-flight call. */
  readonly onProgress?: (update: ProgressUpdate) => Effect.Effect<void>
}

export interface CancelRequest {
  readonly sessionID: SessionSchema.ID
  readonly jobID: string
  /** Defaults to `"model"` for the tool; the reaper/interrupt paths pass their own. */
  readonly reason?: CancelReason
  /** Progress publisher under the in-flight call. */
  readonly onProgress?: (update: ProgressUpdate) => Effect.Effect<void>
}

/** One bounded progress update under an in-flight call: `{ jobID, status, cursor }`. */
export interface ProgressUpdate {
  readonly jobID: InteractiveJob.ID
  readonly status: Status
  readonly cursor: Cursor
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

/**
 * Location-scoped interactive job store: the owner of live jobs, their
 * delivery cursors, output files, and PTY controller attachments over
 * `PersistentPty.Service`. The daemon owns the processes (they survive server
 * restarts and are removed with their Session); job records, cursors, and
 * attachments are process-local and die with the runtime.
 *
 * Settle contract: every method returns at the FIRST matching boundary —
 * `exit`, `quiescence` (quiet window), `chunk-cap` (`tool_output` bounds),
 * `deadline` (bounded wait), or `killed` — and each returned `Result` carries
 * the new output since the previous result plus budget state. There is
 * deliberately NO read/poll method: output is a side effect of acting on the
 * job.
 *
 * Auto-feed: every returned result is an ordinary local tool settlement, so
 * the existing runner continuation (durable settlement → next provider turn)
 * IS the auto-feed cycle. Background transitions publish nothing and wait for
 * the next call.
 *
 * Serialization: calls against one job serialize; a second concurrent call
 * fails fast with `BusyJobError`.
 */
export interface Interface {
  /**
   * Permission asserts happened in the tool; here: governor admission, PTY
   * create + controller attach, then settle at the first boundary. Spawn
   * failure settles as `failed` with the message in `output`.
   */
  readonly start: (request: StartRequest) => Effect.Effect<Result, StoreError>
  /**
   * Append `input` to the child's stdin, optionally signal EOF, then settle at
   * the first boundary. Empty write without `eof` fails (`EmptyWriteError`);
   * terminal/unknown jobs fail per `TerminalJobError`/`UnknownJobError`.
   */
  readonly write: (request: WriteRequest) => Effect.Effect<Result, StoreError>
  /**
   * Block for exit until the effective deadline; `timeout` status when it
   * expires alive. Replays an already-terminal job idempotently with empty
   * new output.
   */
  readonly wait: (request: WaitRequest) => Effect.Effect<Result, StoreError>
  /**
   * Kill the job's process (the daemon's terminate), mark `cancelled` with
   * the reason (default `"model"`), and return the final drained output.
   * Idempotent on terminal jobs. Does not consume an exchange.
   */
  readonly cancel: (request: CancelRequest) => Effect.Effect<Result, StoreError>
  /**
   * Drain-interrupt support: kill exactly the jobs of this Session that had a
   * call in flight, marking them `cancelled` with the given reason (normally
   * `"interrupt"`); jobs without in-flight calls are untouched.
   */
  readonly cancelInFlight: (request: { readonly sessionID: SessionSchema.ID; readonly reason: CancelReason }) => Effect.Effect<void>
  /** Runtime shutdown: kill every live job of the Location with `reason: "session-close"`. */
  readonly killAll: (request: { readonly reason: CancelReason }) => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/InteractiveJobs") {}

// ---------------------------------------------------------------------------
// Implementation
// ---------------------------------------------------------------------------

/**
 * Minimum a quiescence verdict observes the job before concluding: a
 * synchronous exit finalizes immediately, and the exit boundary must win the
 * settle race against an already-quiet window.
 */
const MIN_QUIET_OBSERVE_MS = 25

/** How the child's exit was observed. A missing exit code means it was killed. */
interface ExitStatus {
  readonly exitCode?: number
}

/** A bounded slice of new output, cut at the `tool_output` limits. */
interface Chunk {
  readonly text: string
  readonly truncated: boolean
  readonly nextCursor: Cursor
}

/** A cut chunk elides the bytes between its end and the current stream end. */
const cut = (chunk: Chunk) => chunk.text !== "" && chunk.truncated

/** The settle boundary that cut an alive result. */
type Boundary =
  | { readonly _tag: "exit"; readonly chunk: Chunk }
  | { readonly _tag: "killed"; readonly reason?: CancelReason; readonly chunk: Chunk }
  | { readonly _tag: "quiescence"; readonly chunk: Chunk }
  | { readonly _tag: "chunk-cap"; readonly chunk: Chunk }
  | { readonly _tag: "deadline"; readonly chunk: Chunk }

const ALIVE_SETTLE_STATUS = {
  quiescence: "waiting",
  "chunk-cap": "running",
  deadline: "timeout",
} as const satisfies Record<Exclude<Boundary["_tag"], "exit" | "killed">, InteractiveJob.AliveStatus>

/** Process-local live job owned by the store. */
interface Live {
  readonly id: InteractiveJob.ID
  readonly sessionID: SessionSchema.ID
  readonly command: string
  readonly ptyID: Pty.ID
  readonly attachmentID: string
  readonly cols: number
  readonly rows: number
  readonly outputPath: string
  readonly lifetimeMs: number
  readonly startedAt: number
  /** Managed output file with the full combined output, capped at max_spool_bytes. */
  readonly sink: Bun.FileSink
  /** Bytes appended to the output file so far. */
  written: number
  /** Decoded combined output retained for slicing, capped with the file. */
  text: string
  textBytes: number
  /** Sticky: the output stopped being stored past interactive.max_spool_bytes. */
  spoolCapped: boolean
  /** Epoch ms of the last output chunk; quiescence = quietWindow since this. */
  lastByteAt: number
  /** Completed and replaced per output chunk; wakes settle waiters. */
  activity: Deferred.Deferred<void>
  status: Status
  exit?: number
  reason?: CancelReason
  exchanges: number
  cursor: Cursor
  /** Registered synchronously when a call effect is CONSTRUCTED, so a forked first call owns the job before a later-constructed contender executes. */
  intent?: string
  /** Call currently executing against the job. */
  inFlight?: string
  /** Completed when the child exits. */
  readonly exited: Deferred.Deferred<ExitStatus>
  /** Completed as soon as a kill begins; carries the cancel reason. */
  readonly killed: Deferred.Deferred<CancelReason>
  /** Guards the single exit finalization (the settle loop and watcher race). */
  exitFinalized: boolean
  /** Completed when the child exits and the final output is drained. */
  readonly terminal: Deferred.Deferred<void>
  /** Final drained output captured by the exit watcher, pending delivery. */
  terminalChunk?: Chunk
  /** The subscription is closed (exit or kill); no further events or writes arrive. */
  detached: boolean
  /** Stateful UTF-8 decoder for the merged PTY stream. */
  readonly decoder: TextDecoder
}

const encoder = new TextEncoder()

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const pty = yield* PersistentPty.Service
    const governor = yield* InteractiveGovernor.Service
    const config = yield* Config.Service
    const location = yield* Location.Service
    const global = yield* Global.Service
    const shellSelect = yield* ShellSelect.Service
    const runFork = yield* FiberSet.makeRuntime()

    const jobs = new Map<string, Live>()

    const outputLimits = Effect.fn("InteractiveJobs.outputLimits")(function* () {
      const entries = yield* config.entries().pipe(Effect.catch(() => Effect.succeed([] as Entry[])))
      const limits = Config.latest(entries, "tool_output")
      return {
        maxLines: limits?.max_lines ?? ToolOutput.MAX_LINES,
        maxBytes: limits?.max_bytes ?? ToolOutput.MAX_BYTES,
      }
    })

    const requireJob = (sessionID: SessionSchema.ID, jobID: string) => {
      const live = jobs.get(jobID)
      // Session-scoped ids: a job of another Session reads as unknown
      if (!live || live.sessionID !== sessionID) return Effect.fail(new UnknownJobError({ jobID }))
      return Effect.succeed(live)
    }

    const liveJobIDs = (sessionID: SessionSchema.ID) =>
      [...jobs.values()].filter((live) => live.sessionID === sessionID && !isTerminal(live.status)).map((live) => live.id)

    // -- output capture --------------------------------------------------------

    const openOutput = (id: InteractiveJob.ID) => {
      const outputPath = path.join(global.data, ToolOutput.DIRECTORY, ToolOutput.fileName())
      mkdirSync(path.dirname(outputPath), { recursive: true })
      const sink = Bun.file(outputPath).writer()
      sink.start()
      return { outputPath, sink }
    }

    /** Cuts `text` to at most `budget` UTF-8 bytes. */
    const cutToBytes = (text: string, budget: number) =>
      Buffer.from(text, "utf8").subarray(0, Math.max(0, budget)).toString("utf8")

    const byteLength = (text: string) => Buffer.byteLength(text, "utf8")

    /**
     * The single sink for PTY bytes: decode into the retained text, mirror to
     * the output file, and wake settle waiters. Runs on the daemon transport's
     * data path, so it stays synchronous.
     */
    const onBytes = (live: Live, bytes: Uint8Array, maxSpoolBytes: number) => {
      if (live.detached) return
      const decoded = live.decoder.decode(bytes, { stream: true })
      const remaining = maxSpoolBytes - live.textBytes
      if (remaining <= 0) {
        live.spoolCapped = true
      } else {
        let piece = decoded
        if (piece !== "" && byteLength(piece) > remaining) {
          piece = cutToBytes(piece, remaining)
          live.spoolCapped = true
        }
        if (piece !== "") {
          live.text += piece
          live.textBytes += byteLength(piece)
        }
      }
      const fileRemaining = maxSpoolBytes - live.written
      if (fileRemaining > 0) {
        const piece = decoded !== "" && byteLength(decoded) > fileRemaining ? cutToBytes(decoded, fileRemaining) : decoded
        if (piece !== "") {
          live.sink.write(piece)
          live.written += byteLength(piece)
        }
      }
      live.lastByteAt = Date.now()
      // replace before completing, so new awaiters wait for genuinely newer output instead of the just-signalled chunk
      const current = live.activity
      live.activity = Deferred.makeUnsafe<void>()
      Deferred.doneUnsafe(current, Effect.void)
    }

    /** The subscription callbacks; the transport fires them in event order and never after `exited`. */
    const onStreamEvent = (live: Live, maxSpoolBytes: number) => (event: StreamEvent) => {
      if (live.detached) return
      if (event.type === "output") {
        onBytes(live, event.data, maxSpoolBytes)
        return
      }
      if (event.type === "exited") {
        live.detached = true
        Deferred.doneUnsafe(live.exited, Effect.succeed({ exitCode: event.exitCode }))
      }
    }

    /**
     * The subscription closed without an exited event (the daemon went away or
     * dropped the attachment): settle the exit as a kill so no settle fiber
     * parks forever.
     */
    const onStreamEnd = (live: Live) => {
      if (live.detached) return
      live.detached = true
      Deferred.doneUnsafe(live.exited, Effect.succeed({}))
    }

    const closeOutput = (live: Live) =>
      Effect.sync(() => {
        live.detached = true
        live.sink.end()
      })

    /** Terminal cleanup: forget the subscription and remove the terminal from the daemon. */
    const detach = (live: Live) =>
      Effect.suspend(() => {
        live.detached = true
        return pty.remove(live.ptyID).pipe(Effect.ignore)
      })

    // -- job plumbing ----------------------------------------------------------

    const advance = (live: Live, nextCursor: number) => {
      // monotonic delivery cursor
      if (nextCursor > live.cursor) live.cursor = nextCursor
    }

    /** Counts the lines `text` shows, not counting an empty one after a final line break. */
    const countLines = (text: string) => {
      if (text === "") return 0
      let count = 1
      for (let index = text.indexOf("\n"); index !== -1 && index < text.length - 1; index = text.indexOf("\n", index + 1))
        count++
      return count
    }

    /** Where the line after the first `count` lines starts, or the end of `text`. */
    const afterLines = (text: string, count: number) => {
      let index = 0
      for (let line = 0; line < count; line++) {
        const next = text.indexOf("\n", index)
        if (next === -1) return text.length
        index = next + 1
      }
      return index
    }

    const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" })

    /** The longest start of `text` that fits in `budget` UTF-8 bytes without splitting a character. */
    const byteBoundary = (text: string, budget: number) => {
      const index = encoder.encodeInto(text, new Uint8Array(Math.max(0, budget))).read
      if (index === text.length || index === 0) return index
      const before = text.charCodeAt(index - 1)
      const after = text.charCodeAt(index)
      // Two ASCII characters always have a boundary between them, except the two halves of \r\n.
      if (before < 0x80 && after < 0x80) return before === 13 && after === 10 ? index - 1 : index
      // Back off to the start of the grapheme the cut is in.
      const start = text.lastIndexOf("\n", index - 1) + 1
      return start + (graphemes.segment(text.slice(start, index + 2)).containing(index - start)?.index ?? index - start)
    }

    /** The bounded new output since `live.cursor`; the cursor then advances to the current end even on a cut. */
    const slice = (live: Live, limits: { maxLines: number; maxBytes: number }): Chunk => {
      const text = live.text
      const from = Math.min(live.cursor, text.length)
      const whole = text.slice(from)
      let end = whole.length
      let truncated = false
      if (countLines(whole) > limits.maxLines) {
        end = afterLines(whole, limits.maxLines)
        truncated = true
      }
      if (byteLength(whole.slice(0, end)) > limits.maxBytes) {
        end = byteBoundary(whole, limits.maxBytes)
        truncated = true
      }
      return { text: whole.slice(0, end), truncated, nextCursor: from + whole.length }
    }

    const drainedChunk = (live: Live, limits: { maxLines: number; maxBytes: number }): Chunk => {
      const chunk = slice(live, limits)
      advance(live, chunk.nextCursor)
      return chunk
    }

    const killJob = (live: Live, reason: CancelReason) =>
      Effect.gen(function* () {
        if (isTerminal(live.status)) return
        // the cancelled status wins the terminal race before the exit watcher fires
        live.status = "cancelled"
        live.reason = reason
        live.detached = true
        yield* Deferred.done(live.killed, Exit.succeed(reason))
        yield* closeOutput(live)
        yield* detach(live)
      })

    /**
     * Single exit finalization; the settle loop and the background watcher both call it, so the claim flag is
     * checked and set synchronously.
     */
    const finalizeExit = (live: Live, status: ExitStatus) =>
      Effect.suspend(() => {
        if (live.exitFinalized || isTerminal(live.status)) return Effect.void
        live.exitFinalized = true
        return Effect.gen(function* () {
          yield* closeOutput(live)
          const limits = yield* outputLimits()
          const chunk = drainedChunk(live, limits)
          // a kill that landed during the drain owns the terminal state; still release the terminal waiter so no
          // settle fiber parks on it forever
          if (live.status === "cancelled") {
            yield* Deferred.done(live.terminal, Exit.void)
            return
          }
          live.status = (status.exitCode ?? 1) !== 0 ? "failed" : "done"
          if (status.exitCode !== undefined) live.exit = status.exitCode
          // park the drained tail so the exit-boundary result can deliver it
          live.terminalChunk = chunk
          yield* Deferred.done(live.terminal, Exit.void)
        })
      })

    /**
     * Race participant: observe the exit (the raw signal beats quiescence), finalize under the claim, and wait for
     * whichever fiber completed the terminal record, so a settled result never builds against an un-finalized status.
     */
    const waitForTerminal = (live: Live) =>
      Effect.gen(function* () {
        yield* finalizeExit(live, yield* Deferred.await(live.exited))
        yield* Deferred.await(live.terminal)
      }).pipe(Effect.as("exit" as const))

    /** Single exit finalizer per job: keeps done/failed and cancelled from racing. */
    const exitWatcher = (live: Live) =>
      Deferred.await(live.exited).pipe(Effect.flatMap((status) => finalizeExit(live, status)), Effect.ignore)

    const reaper = (live: Live) =>
      Effect.gen(function* () {
        yield* Effect.sleep(live.lifetimeMs)
        yield* killJob(live, "lifetime")
      }).pipe(Effect.ignore)

    // -- in-flight serialization -----------------------------------------------

    const preClaim = (sessionID: SessionSchema.ID, jobID: string, call: string) => {
      const live = jobs.get(jobID)
      if (
        !live ||
        live.sessionID !== sessionID ||
        isTerminal(live.status) ||
        live.inFlight !== undefined ||
        live.intent !== undefined
      )
        return { live: undefined as Live | undefined, mine: false, release: Effect.void }
      live.intent = call
      return {
        live,
        mine: true,
        release: Effect.sync(() => {
          live.intent = undefined
          live.inFlight = undefined
        }),
      }
    }

    /**
     * Atomically checks that the job is free and takes the call's claim in one synchronous step, so no contender can
     * interleave between check and claim. The caller must release via `release(live)` — on EVERY exit, including the
     * non-mine path that found the job free, or the job stays permanently busy after an interrupted settle.
     */
    const claimOrBusy = (live: Live, jobID: string, call: string, mine: boolean): Effect.Effect<void, BusyJobError> =>
      Effect.suspend(() => {
        if (live.inFlight !== undefined || (live.intent !== undefined && !mine))
          return Effect.fail(new BusyJobError({ jobID, call: live.inFlight ?? live.intent ?? "unknown" }))
        live.intent = undefined
        live.inFlight = call
        return Effect.void
      })

    const release = (live: Live) =>
      Effect.sync(() => {
        live.inFlight = undefined
      })

    // -- settle engine -----------------------------------------------------------

    const terminalBoundary = (live: Live, limits: { maxLines: number; maxBytes: number }) =>
      Effect.gen(function* () {
        const parked = live.terminalChunk
        const chunk = parked ?? drainedChunk(live, limits)
        live.terminalChunk = undefined
        return live.status === "cancelled"
          ? { _tag: "killed", reason: live.reason, chunk } satisfies Boundary
          : { _tag: "exit", chunk } satisfies Boundary
      })

    /** Returns once no new output arrived for the quiet window. */
    const waitForQuiet = (live: Live, quietMs: number) =>
      Effect.gen(function* () {
        const entered = Date.now()
        while (true) {
          const remaining = quietMs - (Date.now() - live.lastByteAt)
          const observed = Date.now() - entered
          if (remaining <= 0 && observed >= MIN_QUIET_OBSERVE_MS) return
          const active = yield* Effect.race(
            Effect.sleep(Math.max(1, remaining, MIN_QUIET_OBSERVE_MS - observed)).pipe(Effect.as(false as const)),
            Deferred.await(live.activity).pipe(Effect.as(true as const)),
          )
          // an activity wake can be stale (raced against its own completion); the loop re-reads lastByteAt and
          // falls through when already quiet
          if (!active && Date.now() - entered >= MIN_QUIET_OBSERVE_MS) return
        }
      })

    /** Settle loop for `start`/`write`: first of exit, killed, chunk cap, quiescence. */
    const settleProduce = Effect.fn("InteractiveJobs.settleProduce")(function* (live: Live) {
      const limits = yield* outputLimits()
      const quietMs = (yield* governor.budgets()).quietWindowMs
      while (true) {
        const pending = slice(live, limits)
        if (cut(pending)) {
          advance(live, pending.nextCursor)
          return { _tag: "chunk-cap", chunk: pending } satisfies Boundary
        }
        if (isTerminal(live.status)) return yield* terminalBoundary(live, limits)
        const woke = yield* Effect.raceAll([
          waitForTerminal(live),
          Deferred.await(live.killed).pipe(Effect.as("killed" as const)),
          waitForQuiet(live, quietMs).pipe(Effect.as("quiet" as const)),
        ])
        if (woke !== "quiet") return yield* terminalBoundary(live, limits)
        const fresh = slice(live, limits)
        advance(live, fresh.nextCursor)
        if (cut(fresh)) return { _tag: "chunk-cap", chunk: fresh } satisfies Boundary
        return { _tag: "quiescence", chunk: fresh } satisfies Boundary
      }
    })

    /** Settle loop for `wait`: first of exit, killed, chunk cap, deadline. */
    const settleWait = Effect.fn("InteractiveJobs.settleWait")(function* (
      live: Live,
      deadlineMs: number,
      onProgress: WaitRequest["onProgress"],
    ) {
      const limits = yield* outputLimits()
      const deadline = Date.now() + deadlineMs
      while (true) {
        const pending = slice(live, limits)
        if (cut(pending)) {
          advance(live, pending.nextCursor)
          return { _tag: "chunk-cap", chunk: pending } satisfies Boundary
        }
        if (isTerminal(live.status)) return yield* terminalBoundary(live, limits)
        const remaining = deadline - Date.now()
        if (remaining <= 0) {
          advance(live, pending.nextCursor)
          return { _tag: "deadline", chunk: pending } satisfies Boundary
        }
        const woke = yield* Effect.raceAll([
          waitForTerminal(live),
          Deferred.await(live.killed).pipe(Effect.as("killed" as const)),
          Deferred.await(live.activity).pipe(Effect.as("activity" as const)),
          Effect.sleep(remaining).pipe(Effect.as("deadline" as const)),
        ])
        if (woke === "deadline") {
          const fresh = slice(live, limits)
          advance(live, fresh.nextCursor)
          if (cut(fresh)) return { _tag: "chunk-cap", chunk: fresh } satisfies Boundary
          return { _tag: "deadline", chunk: fresh } satisfies Boundary
        }
        if (woke !== "activity") return yield* terminalBoundary(live, limits)
        // interim progress for clients watching the call's metadata; bounded output still waits for the settle
        if (onProgress) {
          const interim = slice(live, limits)
          if (interim.text !== "" && !cut(interim)) yield* publishProgress(onProgress, live, "running")
        }
      }
    })

    // -- accounting and result building -----------------------------------------

    const consume = Effect.fn("InteractiveJobs.consumeExchange")(function* (live: Live) {
      const decision = yield* governor.consumeExchange(live.id, live.exchanges)
      if (decision._tag === "Exhausted")
        return { exchanges: live.exchanges, exchangesRemaining: 0, exhausted: true as const }
      live.exchanges += 1
      return { exchanges: live.exchanges, exchangesRemaining: decision.exchangesRemaining, exhausted: false as const }
    })

    const buildResult = (
      live: Live,
      input: {
        readonly status: Status
        readonly chunk: Chunk
        readonly exit?: number
        readonly reason?: CancelReason
        readonly exchanges: number
        readonly exchangesRemaining: number
      },
    ): Result => ({
      jobID: live.id,
      status: input.status,
      output: input.chunk.text,
      truncated: input.chunk.truncated || live.spoolCapped,
      outputPath: live.outputPath,
      exit: input.exit,
      reason: input.reason,
      exchanges: input.exchanges,
      exchangesRemaining: input.exchangesRemaining,
    })

    const settleOutcome = Effect.fn("InteractiveJobs.settleOutcome")(function* (live: Live, boundary: Boundary) {
      const budgets = yield* governor.budgets()
      const remaining = Math.max(0, budgets.maxExchanges - live.exchanges)
      if (boundary._tag === "killed") {
        // kills and the cancel tool never consume an exchange
        return buildResult(live, {
          status: "cancelled",
          reason: boundary.reason ?? live.reason,
          chunk: boundary.chunk,
          exchanges: live.exchanges,
          exchangesRemaining: remaining,
        })
      }
      if (boundary._tag === "exit") {
        const consumed = yield* consume(live)
        return buildResult(live, {
          status: live.status,
          exit: live.exit,
          chunk: boundary.chunk,
          exchanges: consumed.exchanges,
          exchangesRemaining: consumed.exchangesRemaining,
        })
      }
      const consumed = yield* consume(live)
      if (!consumed.exhausted) {
        return buildResult(live, {
          status: ALIVE_SETTLE_STATUS[boundary._tag],
          chunk: boundary.chunk,
          exchanges: consumed.exchanges,
          exchangesRemaining: consumed.exchangesRemaining,
        })
      }
      // the budget would be exceeded: auto-cancel instead of settling
      yield* killJob(live, "exchanges")
      const limits = yield* outputLimits()
      const final = drainedChunk(live, limits)
      return buildResult(live, {
        status: "cancelled",
        reason: "exchanges",
        chunk: final,
        exchanges: consumed.exchanges,
        exchangesRemaining: 0,
      })
    })

    // -- progress ----------------------------------------------------------------

    const publishProgress = (onProgress: WaitRequest["onProgress"], live: Live, status: Status) =>
      onProgress ? onProgress({ jobID: live.id, status, cursor: live.cursor }).pipe(Effect.ignore) : Effect.void

    // -- operations --------------------------------------------------------------

    // Slots reserved by in-flight `start` calls whose job is not yet registered in `jobs`; without them two
    // concurrent starts could both pass the max_jobs check and oversubscribe the Session.
    const pending = new Map<SessionSchema.ID, number>()

    /** Check-and-reserve one max_jobs slot in a single synchronous step. */
    const admitStart = (sessionID: SessionSchema.ID, limit: number) =>
      Effect.suspend(() => {
        const live = liveJobIDs(sessionID)
        if (live.length + (pending.get(sessionID) ?? 0) >= limit)
          return Effect.fail(new InteractiveGovernor.TooManyJobsError({ liveJobIDs: live }))
        pending.set(sessionID, (pending.get(sessionID) ?? 0) + 1)
        return Effect.void
      })

    /** Drops the reserved slot; the live job counts through `liveJobIDs` from here on. */
    const releaseStart = (sessionID: SessionSchema.ID) =>
      Effect.sync(() => {
        const count = (pending.get(sessionID) ?? 0) - 1
        if (count <= 0) pending.delete(sessionID)
        else pending.set(sessionID, count)
      })

    const start = Effect.fn("InteractiveJobs.start")(function* (request: StartRequest) {
      const budgets = yield* governor.budgets()
      yield* admitStart(request.sessionID, budgets.maxJobs)
      let registered = false
      return yield* Effect.gen(function* () {
        const id = InteractiveJob.ID.create()
        // the output file exists before the child spawns, so every result names a real file
        const output = openOutput(id)
        const command = request.command
        const cwd = request.workdir ?? location.directory
        const spawnFailure = (message: string): Result => {
          output.sink.end()
          return {
            jobID: id,
            status: "failed",
            output: message,
            truncated: false,
            outputPath: output.outputPath,
            exchanges: 1,
            exchangesRemaining: Math.max(0, budgets.maxExchanges - 1),
          }
        }
        // spawn failure settles as a terminal `failed` result, not an opaque error
        const shell = yield* shellSelect.resolve({ priority: "config" })
        const spawned = yield* pty
          .create(request.sessionID, {
            command: shell,
            args: ShellSelect.args(shell, command),
            cwd,
            title: `interactive: ${command.slice(0, 60)}`,
            env: { OPENCODE_SESSION_ID: request.sessionID, OPENCODE: "1", AGENT: "1" },
          })
          .pipe(Effect.catch((error) => Effect.succeed(error.message)))
        if (typeof spawned === "string") return spawnFailure(`Failed to spawn interactive process: ${spawned}`)
        const exited = yield* Deferred.make<ExitStatus>()
        const killed = yield* Deferred.make<CancelReason>()
        const terminal = yield* Deferred.make<void>()
        const live: Live = {
          id,
          sessionID: request.sessionID,
          command,
          ptyID: spawned.id,
          attachmentID: crypto.randomUUID(),
          cols: spawned.size.cols,
          rows: spawned.size.rows,
          outputPath: output.outputPath,
          lifetimeMs: yield* governor.lifetimeMs(request.timeout),
          startedAt: Date.now(),
          sink: output.sink,
          written: 0,
          text: "",
          textBytes: 0,
          spoolCapped: false,
          lastByteAt: Date.now(),
          activity: Deferred.makeUnsafe<void>(),
          status: "running",
          // claimed from birth: an interrupt mid-settle must observe this call as in flight
          inFlight: "interactive_start",
          exchanges: 0,
          cursor: 0,
          exited,
          killed,
          exitFinalized: false,
          terminal,
          detached: false,
          decoder: new TextDecoder(),
        }
        const attached = yield* pty
          .attach(spawned.id, {
            cursor: 0,
            attachmentID: live.attachmentID,
            role: "controller",
            takeover: true,
            onEvent: onStreamEvent(live, budgets.maxSpoolBytes),
            onEnd: () => onStreamEnd(live),
          })
          .pipe(Effect.catch((error) => Effect.succeed(error.message)))
        if (typeof attached === "string") {
          yield* pty.remove(spawned.id).pipe(Effect.ignore)
          return spawnFailure(`Failed to attach to interactive process: ${attached}`)
        }
        jobs.set(id, live)
        registered = true
        // the live job counts through `liveJobIDs` from here; a sync effect adds no scheduling point, so this
        // stays atomic with the registration
        yield* releaseStart(request.sessionID)
        // the replay covers everything the process produced before the attachment; apply it through the same sink
        onBytes(live, attached.replay.data, budgets.maxSpoolBytes)
        attached.activate()
        // finalizes background exits even when no call is watching, and reaps expired lifetimes
        runFork(exitWatcher(live))
        runFork(reaper(live))
        const boundary = yield* settleProduce(live).pipe(Effect.ensuring(release(live)))
        const result = yield* settleOutcome(live, boundary)
        yield* publishProgress(request.onProgress, live, result.status)
        return result
      }).pipe(
        // the reserved slot is needed only until the job registers or the attempt ends without a live job
        Effect.onExit(() =>
          Effect.sync(() => {
            if (!registered) releaseStart(request.sessionID)
          }),
        ),
      )
    })

    const writeRun = Effect.fn("InteractiveJobs.writeRun")(function* (request: WriteRequest, intent: ReturnType<typeof preClaim>) {
      const live = yield* requireJob(request.sessionID, request.jobID)
      if (request.input === "" && request.eof !== true) return yield* new EmptyWriteError({ jobID: request.jobID })
      if (isTerminal(live.status)) {
        // a kill that landed between construction and execution settles the pre-claimed call
        if (intent.mine && live.status === "cancelled") return yield* killedResult(live, request.onProgress)
        return yield* new TerminalJobError({ jobID: request.jobID, status: live.status, outputPath: live.outputPath })
      }
      const body = Effect.gen(function* () {
        // skip the append for an eof-only write: "" is not real stdin
        if (request.input !== "")
          yield* pty.input(live.ptyID, live.attachmentID, live.cols, live.rows, encoder.encode(request.input)).pipe(Effect.ignore)
        if (request.eof)
          yield* pty
            .input(live.ptyID, live.attachmentID, live.cols, live.rows, encoder.encode("\u0004"))
            .pipe(Effect.ignore)
        return yield* settleProduce(live)
      })
      // claim runs in the same synchronous step as the busy check; the claim is released on every exit, non-mine
      // included — otherwise an interrupted settle would leave the job permanently busy
      const boundary = yield* claimOrBusy(live, request.jobID, "interactive_write", intent.mine).pipe(
        Effect.flatMap(() => body.pipe(Effect.ensuring(release(live)))),
      )
      const result = yield* settleOutcome(live, boundary)
      yield* publishProgress(request.onProgress, live, result.status)
      return result
    })

    const write = (request: WriteRequest): Effect.Effect<Result, StoreError> => {
      const intent = preClaim(request.sessionID, request.jobID, "interactive_write")
      const run = Effect.suspend(() => writeRun(request, intent))
      return intent.mine ? run.pipe(Effect.ensuring(intent.release)) : run
    }

    const waitRun = Effect.fn("InteractiveJobs.waitRun")(function* (request: WaitRequest, intent: ReturnType<typeof preClaim>) {
      const live = yield* requireJob(request.sessionID, request.jobID)
      if (isTerminal(live.status)) {
        if (intent.mine && live.status === "cancelled") return yield* killedResult(live, request.onProgress)
        const consumed = yield* consume(live)
        // terminal replay is idempotent with empty new output
        const result = buildResult(live, {
          status: live.status,
          exit: live.exit,
          reason: live.reason,
          chunk: { text: "", truncated: false, nextCursor: live.cursor },
          exchanges: consumed.exchanges,
          exchangesRemaining: consumed.exchangesRemaining,
        })
        yield* publishProgress(request.onProgress, live, result.status)
        return result
      }
      const deadlineMs = yield* governor.waitDeadlineMs(request.timeout)
      const boundary = yield* claimOrBusy(live, request.jobID, "interactive_wait", intent.mine).pipe(
        Effect.flatMap(() => settleWait(live, deadlineMs, request.onProgress).pipe(Effect.ensuring(release(live)))),
      )
      const result = yield* settleOutcome(live, boundary)
      yield* publishProgress(request.onProgress, live, result.status)
      return result
    })

    const wait = (request: WaitRequest): Effect.Effect<Result, StoreError> => {
      const intent = preClaim(request.sessionID, request.jobID, "interactive_wait")
      const run = Effect.suspend(() => waitRun(request, intent))
      return intent.mine ? run.pipe(Effect.ensuring(intent.release)) : run
    }

    const cancelRun = Effect.fn("InteractiveJobs.cancelRun")(function* (request: CancelRequest, intent: ReturnType<typeof preClaim>) {
      const live = yield* requireJob(request.sessionID, request.jobID)
      const budgets = yield* governor.budgets()
      const remaining = Math.max(0, budgets.maxExchanges - live.exchanges)
      if (isTerminal(live.status)) {
        // idempotent on terminal jobs, without consuming an exchange
        const result = buildResult(live, {
          status: live.status,
          exit: live.exit,
          reason: live.reason,
          chunk: { text: "", truncated: false, nextCursor: live.cursor },
          exchanges: live.exchanges,
          exchangesRemaining: remaining,
        })
        yield* publishProgress(request.onProgress, live, result.status)
        return result
      }
      const reason = request.reason ?? "model"
      const body = Effect.gen(function* () {
        yield* killJob(live, reason)
        const limits = yield* outputLimits()
        const chunk = drainedChunk(live, limits)
        return buildResult(live, {
          status: "cancelled",
          reason: live.reason,
          chunk,
          exchanges: live.exchanges,
          exchangesRemaining: remaining,
        })
      })
      const result = yield* claimOrBusy(live, request.jobID, "interactive_cancel", intent.mine).pipe(
        Effect.flatMap(() => body.pipe(Effect.ensuring(release(live)))),
      )
      yield* publishProgress(request.onProgress, live, result.status)
      return result
    })

    const cancel = (request: CancelRequest): Effect.Effect<Result, StoreError> => {
      const intent = preClaim(request.sessionID, request.jobID, "interactive_cancel")
      const run = Effect.suspend(() => cancelRun(request, intent))
      return intent.mine ? run.pipe(Effect.ensuring(intent.release)) : run
    }

    const killedResult = Effect.fn("InteractiveJobs.killedResult")(function* (live: Live, onProgress: WaitRequest["onProgress"]) {
      yield* Deferred.await(live.killed)
      const limits = yield* outputLimits()
      const chunk = drainedChunk(live, limits)
      const budgets = yield* governor.budgets()
      const result = buildResult(live, {
        status: "cancelled",
        reason: live.reason,
        chunk,
        exchanges: live.exchanges,
        exchangesRemaining: Math.max(0, budgets.maxExchanges - live.exchanges),
      })
      yield* publishProgress(onProgress, live, result.status)
      return result
    })

    const cancelInFlight = Effect.fn("InteractiveJobs.cancelInFlight")(function* (request: {
      readonly sessionID: SessionSchema.ID
      readonly reason: CancelReason
    }) {
      for (const live of [...jobs.values()]) {
        if (live.sessionID !== request.sessionID) continue
        if (isTerminal(live.status)) continue
        // an intent counts: a forked call may not have started executing yet
        if (live.inFlight === undefined && live.intent === undefined) continue
        yield* killJob(live, request.reason)
      }
    })

    const killAll = Effect.fn("InteractiveJobs.killAll")(function* (request: { readonly reason: CancelReason }) {
      for (const live of [...jobs.values()]) {
        yield* killJob(live, request.reason)
      }
    })

    // runtime shutdown kills every live job of the Location
    yield* Effect.addFinalizer(() => killAll({ reason: "session-close" }))

    return Service.of({ start, write, wait, cancel, cancelInFlight, killAll })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [PersistentPty.node, InteractiveGovernor.node, Config.node, Location.node, Global.node, ShellSelect.node],
})
