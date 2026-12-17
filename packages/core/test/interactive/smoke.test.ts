import { describe, expect } from "bun:test"
import { existsSync } from "node:fs"
import path from "node:path"
import { Effect, Layer } from "effect"
import { binaryPath } from "@opencode/pty"
import { Config } from "@opencode/core/config"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Location } from "@opencode/core/location"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { InteractiveJobs } from "@opencode/core/interactive/store"
import { ConfigInteractive } from "@opencode/schema/config/interactive"
import { Document, Info } from "@opencode/schema/config"
import { Global } from "@opencode/util/global"
import { tmpdirScoped } from "../fixture/tmpdir"
import { location } from "../fixture/location"
import { testEffect } from "../lib/effect"

const sessionID = Session.ID.make("ses_interactive_smoke")

// Against the real opencode-pty, like shell-daemon.test.ts. Skipped wherever the
// platform binary is not installed; unit tests cover the rest of the family.
const binary = process.env.OPENCODE_PTY_BIN ?? binaryPath
const it = testEffect(Layer.empty)
const real = binary !== undefined && existsSync(binary) ? it.live : it.live.skip

describe("InteractiveJobs on a real process daemon", () => {
  real(
    "runs a fake REPL job end to end: start, write, cancel",
    () =>
      Effect.gen(function* () {
        const tmp = yield* tmpdirScoped()
        const data = path.join(tmp.path, "data")
        const layer = AppNodeBuilder.build(LayerNode.group([InteractiveJobs.node]), [
          Config.node.replace(
            Config.testLayer([
              new Document({
                type: "document",
                info: new Info({ interactive: new ConfigInteractive.Info({ quiet_window_ms: 100 }) }),
              }),
            ]),
          ),
          Location.node.replace(
            Layer.succeed(
              Location.Service,
              Location.Service.of(
                location(Location.Ref.make({ directory: AbsolutePath.make(tmp.path) }), {
                  projectDirectory: AbsolutePath.make(tmp.path),
                }),
              ),
            ),
          ),
          Global.node.replace(Global.layerWith({ data, state: path.join(data, "state") })),
        ])
        yield* Effect.gen(function* () {
          const jobs = yield* InteractiveJobs.Service
          const repl = 'while IFS= read -r line; do [ "$line" = quit ] && exit 0; echo "got: $line"; done'
          const started = yield* jobs.start({ sessionID, command: repl })
          expect(started.status).toBe("waiting")
          expect(started.jobID.startsWith("ijob_")).toBe(true)

          // A PTY echoes its input; the reply carries the echo plus the REPL's answer.
          const echoed = yield* jobs.write({ sessionID, jobID: started.jobID, input: "hello\n" })
          expect(echoed.status).toBe("waiting")
          expect(echoed.output).toContain("got: hello")
          expect(existsSync(echoed.outputPath)).toBe(true)

          const cancelled = yield* jobs.cancel({ sessionID, jobID: started.jobID })
          expect(cancelled.status).toBe("cancelled")
          expect(cancelled.reason).toBe("model")
        }).pipe(Effect.provide(layer))
      }),
    30_000,
  )
})
