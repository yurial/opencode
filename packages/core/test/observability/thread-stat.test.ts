import { mkdirSync, writeFileSync } from "node:fs"
import path from "path"
import { describe, expect, test } from "bun:test"
import { ThreadStat } from "@opencode/core/observability/thread-stat"
import { tmpdir } from "../fixture/tmpdir"

/** A well-formed /proc/<pid>/task/<tid>/stat record; 11 fields sit between comm and utime. */
const statLine = (tid: number, comm: string, utime: number, stime: number) =>
  `${tid} (${comm}) S 1 2345 2345 34817 2345 4194560 100 0 0 0 ${utime} ${stime} 0 0 20 0 1 0 ${tid}`

describe("ThreadStat.parseTaskStat", () => {
  test("parses a plain record", () => {
    expect(ThreadStat.parseTaskStat(statLine(123, "bun", 4700, 310))).toEqual({
      tid: 123,
      comm: "bun",
      utime: 4700,
      stime: 310,
    })
  })

  test("parses a comm containing spaces and parentheses", () => {
    expect(ThreadStat.parseTaskStat(statLine(42, "Thread (X)", 7, 9))).toEqual({
      tid: 42,
      comm: "Thread (X)",
      utime: 7,
      stime: 9,
    })
  })

  test("returns undefined on garbage", () => {
    expect(ThreadStat.parseTaskStat("")).toBeUndefined()
    expect(ThreadStat.parseTaskStat("123 (unterminated")).toBeUndefined()
    expect(ThreadStat.parseTaskStat("not-a-pid (bun) S 1 2 3")).toBeUndefined()
    expect(ThreadStat.parseTaskStat("123 bun) S 1 2 3")).toBeUndefined()
    expect(ThreadStat.parseTaskStat("123 (bun) S 1 2 3")).toBeUndefined()
    expect(ThreadStat.parseTaskStat("123 (bun) S 1 2 3 4 5 6 7 8 9 10 many 310")).toBeUndefined()
    expect(ThreadStat.parseTaskStat(statLine(123, "bun", -5, 310))).toBeUndefined()
  })

  test("returns undefined on a truncated record missing stime", () => {
    const truncated = "123 (bun) S 1 2345 2345 34817 2345 4194560 100 0 0 0 4700"
    expect(ThreadStat.parseTaskStat(truncated)).toBeUndefined()
  })
})

describe("ThreadStat.threadCpuDeltas", () => {
  test("computes deltas per tid and takes comm from next", () => {
    const prev = [
      { tid: 10, comm: "old-name", utime: 100, stime: 20 },
      { tid: 20, comm: "worker", utime: 5, stime: 1 },
    ]
    const next = [
      { tid: 10, comm: "renamed", utime: 150, stime: 25 },
      { tid: 20, comm: "worker", utime: 5, stime: 1 },
    ]
    expect(ThreadStat.threadCpuDeltas(prev, next)).toEqual([
      { tid: 10, comm: "renamed", utimeDelta: 50, stimeDelta: 5 },
      { tid: 20, comm: "worker", utimeDelta: 0, stimeDelta: 0 },
    ])
  })

  test("excludes threads that vanished between samples and counts new ones from zero", () => {
    const prev = [{ tid: 10, comm: "gone", utime: 100, stime: 20 }]
    const next = [{ tid: 30, comm: "fresh", utime: 7, stime: 3 }]
    expect(ThreadStat.threadCpuDeltas(prev, next)).toEqual([
      { tid: 30, comm: "fresh", utimeDelta: 7, stimeDelta: 3 },
    ])
  })

  test("counts every thread from zero when prev is the empty first sample", () => {
    const next = [
      { tid: 1, comm: "main", utime: 4700, stime: 310 },
      { tid: 2, comm: "idle", utime: 0, stime: 0 },
    ]
    expect(ThreadStat.threadCpuDeltas([], next)).toEqual([
      { tid: 1, comm: "main", utimeDelta: 4700, stimeDelta: 310 },
      { tid: 2, comm: "idle", utimeDelta: 0, stimeDelta: 0 },
    ])
  })
})

describe("ThreadStat.readThreadStats", () => {
  test("reads fixture thread directories and skips non-numeric and stat-less ones", async () => {
    await using tmp = await tmpdir()
    const taskDir = path.join(tmp.path, "task")
    for (const [tid, utime, stime] of [
      [100, 4700, 310],
      [200, 7, 9],
    ] as const) {
      mkdirSync(path.join(taskDir, String(tid)), { recursive: true })
      writeFileSync(path.join(taskDir, String(tid), "stat"), statLine(tid, `worker-${tid}`, utime, stime))
    }
    // non-numeric directory is skipped outright
    mkdirSync(path.join(taskDir, "notanumber"), { recursive: true })
    writeFileSync(path.join(taskDir, "notanumber", "stat"), statLine(999, "junk", 1, 1))
    // numeric directory without a stat file models a thread vanishing mid-read (ENOENT)
    mkdirSync(path.join(taskDir, "300"), { recursive: true })

    const stats = ThreadStat.readThreadStats(taskDir)
    expect(stats).toEqual([
      { tid: 100, comm: "worker-100", utime: 4700, stime: 310 },
      { tid: 200, comm: "worker-200", utime: 7, stime: 9 },
    ])
  })

  test.skipIf(process.platform !== "linux")("reads the current process's threads on Linux", () => {
    // The watchdog's own process always has at least one thread on Linux.
    expect(ThreadStat.readThreadStats("/proc/self/task").length).toBeGreaterThan(0)
  })

  test.skipIf(process.platform === "linux")("degrades quietly to no threads for /proc paths on non-Linux platforms", () => {
    expect(ThreadStat.readThreadStats("/proc/self/task")).toEqual([])
  })
})
