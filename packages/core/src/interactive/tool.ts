export * as InteractiveTool from "./tool.js"

import type { Context } from "@opencode/plugin/effect/plugin"
import { ToolFailure } from "@opencode/ai/effect"
import { Tool } from "@opencode/schema/tool"
import { Effect, Schema } from "effect"
import { FileAccess } from "../file-access.js"
import { Permission } from "../permission.js"
import { PositiveInt } from "../schema.js"
import { toolFailure } from "../tool/runtime.js"
import { InteractiveJob } from "./job.js"
import { InteractiveJobs } from "./store.js"
import type { Result } from "./job.js"

/**
 * The `interactive` tool family: four sibling registrations —
 * `interactive_start`, `interactive_write`, `interactive_wait`,
 * `interactive_cancel` — that run long-lived interactive child processes
 * (gdb, REPLs, installers) as jobs surviving across provider turns and
 * auto-feed their output to the model. There is no read/poll method: every
 * settled result carries the output since the previous result plus a status,
 * and the existing runner continuation (durable settlement → next provider
 * turn) is the auto-feed cycle. Jobs run on `PersistentPty.Service`: the
 * daemon owns the processes; this family owns job records, cursors, output
 * files, and the controller attachment.
 *
 * All four share the `interactive` permission key, so one blanket deny hides
 * the whole family; only `start` asserts permissions, and a declined start
 * halts the drain like bash. The user stopping a call kills the job it acted
 * on (`reason: "interrupt"`); other jobs are untouched.
 */

export const START = "interactive_start"
export const WRITE = "interactive_write"
export const WAIT = "interactive_wait"
export const CANCEL = "interactive_cancel"

/** All four names, in registration order. */
export const names = [START, WRITE, WAIT, CANCEL] as const

/** Shared family permission key. */
export const PERMISSION_KEY = "interactive"

// ---------------------------------------------------------------------------
// Inputs (flat provider-facing schemas)
// ---------------------------------------------------------------------------

export const StartInput = Schema.Struct({
  command: Schema.String.annotate({ description: "Shell command string to execute" }),
  workdir: Schema.optionalKey(Schema.String).annotate({
    description: "Working directory. Defaults to the active Location; relative paths resolve from that Location.",
  }),
  timeout: Schema.optionalKey(
    PositiveInt.check(Schema.isLessThanOrEqualTo(InteractiveJob.MAX_JOB_LIFETIME_MS)),
  ).annotate({
    description: `Job lifetime in milliseconds. Defaults to interactive.default_timeout_ms (${InteractiveJob.DEFAULT_JOB_LIFETIME_MS}) and may not exceed ${InteractiveJob.MAX_JOB_LIFETIME_MS}.`,
  }),
})

export const WriteInput = Schema.Struct({
  jobID: Schema.String.annotate({ description: "Job ID returned by interactive_start" }),
  input: Schema.String.annotate({
    description: 'Exact bytes appended to the child\'s stdin; include the trailing "\\n" yourself',
  }),
  eof: Schema.optionalKey(Schema.Boolean).annotate({
    description: "Signal end-of-input (^D on the PTY) after writing",
  }),
})

export const WaitInput = Schema.Struct({
  jobID: Schema.String.annotate({ description: "Job ID returned by interactive_start" }),
  timeout: Schema.optionalKey(PositiveInt.check(Schema.isLessThanOrEqualTo(InteractiveJob.MAX_WAIT_TIMEOUT_MS))).annotate({
    description: `Deadline in milliseconds. Defaults to interactive.wait_timeout_ms (${InteractiveJob.DEFAULT_WAIT_TIMEOUT_MS}) and may not exceed ${InteractiveJob.MAX_WAIT_TIMEOUT_MS}.`,
  }),
})

export const CancelInput = Schema.Struct({
  jobID: Schema.String.annotate({ description: "Job ID returned by interactive_start" }),
})

// ---------------------------------------------------------------------------
// Model guidance (verbatim block with budgets interpolated)
// ---------------------------------------------------------------------------

const GUIDANCE = `Use the interactive tools only for processes that need a conversation:
debuggers (gdb), REPLs (python, node), interactive installers, anything
that prints a prompt and waits. For one-shot commands use bash instead —
it is faster and cheaper; never use interactive tools to poll output.

Rules:
- Every result returns new output plus a status. waiting = the process
  awaits your input (send interactive_write). running = output was cut at
  the size cap; the full stream is at outputPath (use the read tool to
  page it). timeout = your interactive_wait deadline expired, the process
  still lives. done/failed/cancelled are final.
- interactive_write input must contain what you would type, including the
  trailing "\\n". Never send an empty write; there is no way and no need
  to poll for output.
- Finish every job with exactly one terminal action: interactive_wait to
  let it exit (pass a timeout when it may be slow) or interactive_cancel
  to kill it. Do not leave jobs open when you are done with them.
- Each interaction costs one provider turn and jobs are limited to ${InteractiveJob.DEFAULT_MAX_EXCHANGES} exchanges and ${InteractiveJob.DEFAULT_MAX_JOBS} concurrent jobs per session;
  when a job exceeds its budget the runtime cancels it and tells you.
  Batch related work into fewer, larger writes.`

const START_SUPPLEMENT = `${START} spawns the process as a job and returns the first settled
result: an initial banner/prompt settles waiting, a chatty process settles
running, an immediate crash settles done/failed with the early output. Spawn
failures are reported as status failed (message in output), not as a tool
error, so you can react.`

const WRITE_SUPPLEMENT = `${WRITE} appends input to the job's stdin (set eof: true to also signal
end-of-input) and returns the next settled result. Unknown job IDs fail:
jobs do not survive runtime restarts.`

const WAIT_SUPPLEMENT = `${WAIT} blocks until the job exits (final done/failed result), its
deadline expires (status timeout, the process still lives), or the output
cap cuts the result (status running). On an already-terminal job it replays
the final result idempotently with empty new output.`

const CANCEL_SUPPLEMENT = `${CANCEL} kills the job's process and
returns the final drained output plus the output path. Idempotent on
terminal jobs. Cancelling does not consume an exchange.`

/** Model-facing description per method: the guidance block plus the per-method supplement. */
const descriptions: Record<(typeof names)[number], string> = {
  [START]: `${GUIDANCE}\n\n${START_SUPPLEMENT}`,
  [WRITE]: `${GUIDANCE}\n\n${WRITE_SUPPLEMENT}`,
  [WAIT]: `${GUIDANCE}\n\n${WAIT_SUPPLEMENT}`,
  [CANCEL]: `${GUIDANCE}\n\n${CANCEL_SUPPLEMENT}`,
}

export const description = (name: (typeof names)[number]) => descriptions[name]

// ---------------------------------------------------------------------------
// Shared model text
// ---------------------------------------------------------------------------

/**
 * The bounded `output` text, the status line
 * `[interactive <jobID> status=<status> exchanges=<n>/<max>]`, terminal
 * `exit`/`reason` notes, and — when bytes were elided — the marker naming
 * `outputPath`. Results are self-bounded by the job store's chunk limits, so
 * the generic settlement bounding no-ops on them (`metadata.truncated`).
 */
export const toModelOutput = (result: Result): ReadonlyArray<Tool.Content> => {
  const total = result.exchanges + result.exchangesRemaining
  const parts = [
    result.output,
    `[interactive ${result.jobID} status=${result.status} exchanges=${result.exchanges}/${total}]`,
    ...(result.exit !== undefined ? [`Process exited with code ${result.exit}.`] : []),
    ...(result.reason !== undefined ? [`Job cancelled (reason: ${result.reason}).`] : []),
    ...(result.truncated ? [`... output truncated; full output saved to ${result.outputPath} ...`] : []),
  ]
  return parts.filter((part) => part !== "").map((text) => ({ type: "text" as const, text }))
}

/** The structured machine output plus self-bounded content and compact metadata. */
const toolResult = (result: Result) => ({
  output: {
    jobID: result.jobID,
    status: result.status,
    output: result.output,
    truncated: result.truncated,
    outputPath: result.outputPath,
    exchanges: result.exchanges,
    exchangesRemaining: result.exchangesRemaining,
    ...(result.exit !== undefined ? { exit: result.exit } : {}),
    ...(result.reason !== undefined ? { reason: result.reason } : {}),
  },
  content: toModelOutput(result),
  metadata: {
    jobID: result.jobID,
    status: result.status,
    truncated: result.truncated,
  },
})

export const Plugin = {
  id: "opencode.tool.interactive",
  effect: Effect.fn("InteractiveTool.Plugin")(function* (ctx: Context) {
    const jobs = yield* InteractiveJobs.Service
    const access = yield* FileAccess.Service
    const permission = yield* Permission.Service

    // every model-facing store failure settles as an ordinary tool failure;
    // permission declines halt the drain above the tool layer, as with bash
    const failed = (error: { readonly message: string }) => new ToolFailure({ message: error.message })

    // the user stopping a call kills the job it acted on; other jobs survive
    const stopped = (context: Tool.Context) =>
      Effect.gen(function* () {
        yield* jobs.cancelInFlight({ sessionID: context.sessionID, reason: "interrupt" })
        return yield* new ToolFailure({
          message: "Interactive call stopped: the user asked to stop it, and its job was cancelled.",
          metadata: { interrupted: true },
        })
      })

    const guard = <A>(context: Tool.Context, effect: Effect.Effect<A, ToolFailure>) => {
      const raced =
        context.cancel === undefined
          ? effect
          : Effect.raceFirst(effect, context.cancel.pipe(Effect.andThen(stopped(context))))
      return raced.pipe(
        Effect.onInterrupt(() => jobs.cancelInFlight({ sessionID: context.sessionID, reason: "interrupt" })),
      )
    }

    const progress = (context: Tool.Context) => (update: InteractiveJobs.ProgressUpdate) =>
      context.progress({ jobID: update.jobID, status: update.status, cursor: update.cursor })

    yield* ctx.tool
      .transform((editor) => {
        editor.add({
          name: START,
          options: { codemode: false, permission: PERMISSION_KEY },
          description: descriptions[START],
          input: StartInput,
          output: InteractiveJob.Result,
          execute: (input, context) =>
            guard(
              context,
              Effect.gen(function* () {
                // only start passes permission asserts: the external workdir
                // boundary first, then the command itself
                const target = yield* access.resolve({ path: input.workdir ?? ".", kind: "directory" }).pipe(
                  Effect.mapError(
                    (error) =>
                      new ToolFailure({
                        message: `Invalid working directory: ${input.workdir ?? "."}`,
                        error,
                      }),
                  ),
                )
                yield* access.authorizeExternal([target], context).pipe(
                  Effect.catchTag("Environment.Failed", (error) =>
                    Effect.fail(
                      new ToolFailure({ message: `Invalid working directory: ${target.absolute}`, error }),
                    ),
                  ),
                )
                yield* permission.assert({
                  action: PERMISSION_KEY,
                  resources: [input.command],
                  save: [input.command],
                  ...Permission.invocation(context),
                })
                return toolResult(
                  yield* jobs
                    .start({
                      sessionID: context.sessionID,
                      command: input.command,
                      workdir: target.absolute,
                      timeout: input.timeout,
                      onProgress: progress(context),
                    })
                    .pipe(Effect.mapError(failed)),
                )
              }).pipe(Effect.mapError(toolFailure(`Unable to start interactive job: ${input.command}`))),
            ),
        })
        editor.add({
          name: WRITE,
          options: { codemode: false, permission: PERMISSION_KEY },
          description: descriptions[WRITE],
          input: WriteInput,
          output: InteractiveJob.Result,
          execute: (input, context) =>
            guard(
              context,
              jobs
                .write({
                  sessionID: context.sessionID,
                  jobID: input.jobID,
                  input: input.input,
                  eof: input.eof,
                  onProgress: progress(context),
                })
                .pipe(Effect.mapError(failed), Effect.map(toolResult)),
            ),
        })
        editor.add({
          name: WAIT,
          options: { codemode: false, permission: PERMISSION_KEY },
          description: descriptions[WAIT],
          input: WaitInput,
          output: InteractiveJob.Result,
          execute: (input, context) =>
            guard(
              context,
              jobs
                .wait({
                  sessionID: context.sessionID,
                  jobID: input.jobID,
                  timeout: input.timeout,
                  onProgress: progress(context),
                })
                .pipe(Effect.mapError(failed), Effect.map(toolResult)),
            ),
        })
        editor.add({
          name: CANCEL,
          options: { codemode: false, permission: PERMISSION_KEY },
          description: descriptions[CANCEL],
          input: CancelInput,
          output: InteractiveJob.Result,
          execute: (input, context) =>
            jobs
              .cancel({
                sessionID: context.sessionID,
                jobID: input.jobID,
                onProgress: progress(context),
              })
              .pipe(Effect.mapError(failed), Effect.map(toolResult)),
        })
      })
      .pipe(Effect.orDie)
  }),
}
