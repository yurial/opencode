export * as ThreadStat from "./thread-stat.js"

import { readdirSync, readFileSync } from "node:fs"
import path from "path"

/**
 * Pure helpers around `/proc/<pid>/task/<tid>/stat` for per-thread CPU
 * accounting. They support freeze triage: attributing server event loop
 * freezes to the threads that consumed CPU around them. All functions are
 * synchronous and pure with respect to their inputs; `readThreadStats` is the
 * only one that touches the filesystem and takes the directory as a parameter
 * so tests can point it at fixtures on any platform.
 */

/** One snapshot of a thread's CPU counters. `utime`/`stime` are kernel clock ticks (USER_HZ). */
export type Stat = {
  tid: number
  comm: string
  utime: number
  stime: number
}

/** Per-tick CPU change of one thread, in clock ticks, matched by `tid`. */
export type Delta = {
  tid: number
  comm: string
  utimeDelta: number
  stimeDelta: number
}

/**
 * Parses one `/proc/<pid>/task/<tid>/stat` record.
 *
 * The kernel writes `tid (comm) state ppid ...` where `comm` — the thread
 * name in parentheses — may itself contain spaces and parentheses, so the
 * record splits at the LAST `)`: everything before the first space is `tid`,
 * the span between `(` and the last `)` is `comm`, and the remaining fields
 * number from 3 (`state`). `utime` is field 14, `stime` field 15.
 *
 * Returns `undefined` on any malformed input: missing closing parenthesis,
 * missing field separator, non-numeric or negative `tid`/`utime`/`stime`, or
 * fewer fields than `stime`. Edge case: a truncated record (thread exiting
 * mid-write) yields `undefined`, not a partial parse.
 */
export const parseTaskStat = (content: string): Stat | undefined => {
  const space = content.indexOf(" ")
  if (space === -1 || content[space + 1] !== "(") return undefined
  const close = content.lastIndexOf(")")
  if (close < space + 2) return undefined
  const tid = Number.parseInt(content.slice(0, space), 10)
  // fields after ')' number from 3 (state): utime is field 14, stime field 15
  const fields = content.slice(close + 1).trim().split(/\s+/)
  if (!Number.isInteger(tid) || tid <= 0 || fields.length < 13) return undefined
  const utime = Number.parseInt(fields[11], 10)
  const stime = Number.parseInt(fields[12], 10)
  if (!Number.isInteger(utime) || utime < 0 || !Number.isInteger(stime) || stime < 0) return undefined
  return { tid, comm: content.slice(space + 2, close), utime, stime }
}

/**
 * Reads every thread snapshot below `taskDir` — a `/proc/<pid>/task`
 * directory or any directory laid out the same way (tests point it at
 * fixtures). `/proc` exists on Linux only: a request against a `/proc` path
 * on another platform degrades quietly to "no threads" instead of failing,
 * while non-`/proc` directories stay readable everywhere. Directories whose
 * names are not numeric are skipped, and a thread that exits between the
 * directory read and its `stat` read (ENOENT) is skipped silently: vanishing
 * threads are normal, not errors. Other filesystem errors propagate to the
 * caller.
 */
export const readThreadStats = (taskDir: string): Array<Stat> => {
  if (process.platform !== "linux" && taskDir.startsWith("/proc")) return []
  return readdirSync(taskDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && Number.isInteger(Number(entry.name)))
    .flatMap((entry) => {
      try {
        const stat = parseTaskStat(readFileSync(path.join(taskDir, entry.name, "stat"), "utf8"))
        return stat === undefined ? [] : [stat]
      } catch (error) {
        if (error !== null && typeof error === "object" && "code" in error && error.code === "ENOENT") return []
        throw error
      }
    })
}

/**
 * Computes per-thread CPU deltas between two snapshots. Threads are matched
 * by `tid`; `comm` comes from `next` so renames surface under the new name.
 * A thread present in `next` but absent from `prev` (freshly spawned, or
 * `prev` is the empty first sample) is counted from zero — its delta equals
 * its absolute counters. A thread present in `prev` but gone from `next`
 * (exited) produces no row. Input order is not significant; output preserves
 * `next` order.
 */
export const threadCpuDeltas = (prev: Array<Stat>, next: Array<Stat>): Array<Delta> => {
  const previous = new Map(prev.map((stat) => [stat.tid, stat]))
  return next.map((stat) => {
    const before = previous.get(stat.tid)
    return {
      tid: stat.tid,
      comm: stat.comm,
      utimeDelta: stat.utime - (before === undefined ? 0 : before.utime),
      stimeDelta: stat.stime - (before === undefined ? 0 : before.stime),
    }
  })
}
