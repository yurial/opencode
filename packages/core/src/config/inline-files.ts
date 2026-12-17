export * as ConfigInlineFiles from "./inline-files.js"

import { Effect } from "effect"
import { FSUtil } from "@opencode/util/fs-util"
import { ConfigMarkdown } from "./markdown.js"

// Effect wrapper around ConfigMarkdown.resolveFileDirectives that reads
// referenced files through FSUtil and turns every read failure into a missing
// file, so an unreadable reference resolves to the empty string instead of
// failing the config load.
export const resolve = Effect.fnUntraced(function* (
  content: string,
  filepath: string,
  fs: FSUtil.Interface,
  visited?: Set<string>,
  baseDir?: string,
) {
  return yield* Effect.promise(() =>
    ConfigMarkdown.resolveFileDirectives(
      content,
      filepath,
      (target) => Effect.runPromise(fs.readFileStringSafe(target).pipe(Effect.orElseSucceed(() => undefined))),
      visited,
      baseDir,
    ),
  )
})
