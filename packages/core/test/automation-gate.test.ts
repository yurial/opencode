import { describe, expect, test } from "bun:test"
import { AutomationGate } from "@opencode/core/automation/gate"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { AbsolutePath } from "@opencode/schema/schema"
import { Effect } from "effect"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { tmpdirScoped } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"

const it = testEffect(AppNodeBuilder.build(LayerNode.group([AutomationGate.node])))

describe("AutomationGate", () => {
  it.live("captures the combined output and the exit status of a bash -c run", () =>
    Effect.gen(function* () {
      const directory = AbsolutePath.make((yield* tmpdirScoped()).path)
      const passed = yield* AutomationGate.Service.use((gate) =>
        gate.run({ command: "echo out; echo err >&2", directory }),
      )
      expect(passed.exitCode).toBe(0)
      expect(passed.output.trim()).toBe("out\nerr")

      const failed = yield* AutomationGate.Service.use((gate) => gate.run({ command: "exit 3", directory }))
      expect(failed.exitCode).toBe(3)
      expect(failed.output).toBe("")
    }),
  )

  it.live("answers a nonzero exit with empty output when the run cannot start", () =>
    Effect.gen(function* () {
      const missing = AbsolutePath.make((yield* tmpdirScoped()).path + "/gone")
      const result = yield* AutomationGate.Service.use((gate) => gate.run({ command: "true", directory: missing }))
      expect(result.exitCode).toBe(AutomationGate.SPAWN_FAILURE_EXIT_CODE)
      expect(result.output).toBe("")
    }),
  )
})

describe("gate output section", () => {
  test("trims, caps and omits output", () => {
    expect(AutomationGate.outputSection("")).toBe("")
    expect(AutomationGate.outputSection("   \n  ")).toBe("")
    expect(AutomationGate.outputSection("ready\n")).toBe("\ngate command output:\nready")
    expect(AutomationGate.outputSection("x".repeat(4097))).toBe(`\ngate command output:\n${"x".repeat(4096)}…`)
  })
})
