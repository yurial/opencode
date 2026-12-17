import { describe, expect } from "bun:test"
import path from "path"
import { Effect } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { ConfigInlineFiles } from "@opencode/core/config/inline-files"
import { FSUtil } from "@opencode/util/fs-util"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { tmpdirScoped } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"

const it = testEffect(AppNodeBuilder.build(LayerNode.group([FSUtil.node])))

describe("ConfigInlineFiles.resolve", () => {
  it.effect("inlines a referenced file relative to the entry file", () =>
    tmpdirScoped().pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          const fs = yield* FSUtil.Service
          yield* fs.writeWithDirs(path.join(tmp.path, "entry.md"), "x {file:extra.md} y")
          yield* fs.writeWithDirs(path.join(tmp.path, "extra.md"), "extra body")
          const content = yield* fs.readFileStringSafe(path.join(tmp.path, "entry.md"))
          const resolved = yield* ConfigInlineFiles.resolve(content ?? "", path.join(tmp.path, "entry.md"), fs)
          expect(resolved).toBe("x extra body y")
        }),
      ),
    ),
  )

  it.effect("resolves a missing reference to the empty string instead of failing", () =>
    tmpdirScoped().pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          const fs = yield* FSUtil.Service
          const resolved = yield* ConfigInlineFiles.resolve("a {file:nope.md} b", path.join(tmp.path, "entry.md"), fs)
          expect(resolved).toBe("a  b")
        }),
      ),
    ),
  )

  it.effect("resolves env directives from process.env", () =>
    Effect.gen(function* () {
      const fs = yield* FSUtil.Service
      process.env.OPENCODE_TEST_DIRECTIVES_HOST = "test-host"
      yield* ConfigInlineFiles.resolve("host={env:OPENCODE_TEST_DIRECTIVES_HOST}", "/tmp/entry.md", fs).pipe(
        Effect.map((resolved) => expect(resolved).toBe("host=test-host")),
        Effect.ensuring(Effect.sync(() => delete process.env.OPENCODE_TEST_DIRECTIVES_HOST)),
      )
    }),
  )
})
