export * as AutomationGate from "./gate.js"

import { ChildProcess } from "effect/process"
import { Context, Effect, Layer } from "effect"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { AppProcess } from "@opencode/util/process"

/**
 * Capture bound for the combined output of a gate run, in bytes. Memory safety only: the appended
 * section truncates far earlier (see `outputSection`), so this bound never changes a delivered section.
 */
export const MAX_CAPTURE_BYTES = 1024 * 1024

/**
 * Exit status substituted when a gate run cannot be resolved — a spawn failure (missing interpreter,
 * unusable working directory) counts as a nonzero exit and skips the run, with its output discarded.
 * 127 is the conventional "command not found" status.
 */
export const SPAWN_FAILURE_EXIT_CODE = 127

/**
 * One resolved gate run: `exitCode` is the exit status of the `bash -c` invocation, `output` the
 * combined standard output and error. A run that dies to a signal surfaces as a nonzero exit code.
 */
export interface Result {
  readonly exitCode: number
  readonly output: string
}

/**
 * The command runner of the automation engine: executes one gate run.
 *
 * Contract:
 * - `command` is the stored gate command text; it runs as the single argument of a `bash -c`
 *   invocation, whatever the host default shell is.
 * - `directory` is the working directory of the run — the automation's recorded directory. A
 *   directory that does not exist makes the run unresolvable.
 * - Never fails: an invocation that cannot be resolved (spawn failure) returns
 *   `SPAWN_FAILURE_EXIT_CODE` with empty output, so the exit status feeds the run decision in every
 *   case.
 * - A run may execute arbitrarily long — there is no timeout, like an automation's shell action. The
 *   per-automation run slot bounds what a long run delays.
 *
 * Undefined behavior: a command that outlives the process is abandoned with its output — in-flight
 * runs live in process memory only.
 */
export interface Interface {
  readonly run: (input: { readonly command: string; readonly directory: string }) => Effect.Effect<Result>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/AutomationGate") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const appProcess = yield* AppProcess.Service
    return Service.of({
      run: (input) =>
        appProcess
          .run(ChildProcess.make("bash", ["-c", input.command], { cwd: input.directory, stdin: "ignore" }), {
            combineOutput: true,
            maxOutputBytes: MAX_CAPTURE_BYTES,
          })
          .pipe(
            Effect.map((result) => ({ exitCode: result.exitCode, output: result.output?.toString("utf8") ?? "" })),
            Effect.catch(() => Effect.succeed({ exitCode: SPAWN_FAILURE_EXIT_CODE, output: "" })),
          ),
    })
  }),
)

export const node = makeGlobalNode({ service: Service, layer, deps: [AppProcess.node] })

/** Line break and header opening the section appended to a prompt message that passed the gate. */
const GATE_OUTPUT_HEADER = "\ngate command output:\n"

/** Character bound of the appended gate output; longer output is truncated with an ellipsis. */
const MAX_GATE_OUTPUT_LENGTH = 4096

const GATE_ELLIPSIS = "…"

/**
 * Renders the gate output section appended to a prompt message whose gate run exited 0 and wrote
 * output: the trimmed combined output, truncated to `MAX_GATE_OUTPUT_LENGTH` characters. An empty or
 * whitespace-only output renders no section. A skipped run never reaches this renderer — its output
 * is discarded.
 */
export const outputSection = (output: string): string => {
  const trimmed = output.trim()
  if (trimmed.length === 0) return ""
  const capped =
    trimmed.length > MAX_GATE_OUTPUT_LENGTH ? trimmed.slice(0, MAX_GATE_OUTPUT_LENGTH) + GATE_ELLIPSIS : trimmed
  return `${GATE_OUTPUT_HEADER}${capped}`
}
