import { expect } from "bun:test"
import { PrimeTime } from "@opencode/core/prime-time"
import { OpenCode } from "@opencode/client"
import { Effect } from "effect"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { ServerFetch } from "../src/fetch"

const client = (handler: (request: Request) => Promise<Response>) =>
  OpenCode.make({
    baseUrl: "http://opencode.local",
    fetch: Object.assign((input: string | URL | Request, init?: RequestInit) => handler(new Request(input, init)), {
      preconnect: fetch.preconnect,
    }),
  })

it.live(
  "switches prime-time enforcement for the whole process and reports the new state",
  () =>
    Effect.gen(function* () {
      const dir = (yield* tmpdirScoped("opencode-primetime-api-")).path
      const handler = yield* ServerFetch.make({
        app: { version: "test" },
        database: { path: `${dir}/opencode.db` },
        config: { directory: dir, project: true, claude: false },
        models: { fetch: false },
        fs: { filewatcher: false },
      })
      const api = client(handler)

      // Enforcement starts on for the process; the switch flips it and reports the same state a get returns.
      expect((yield* Effect.promise(() => api.experimental.primeTime.get())).enabled).toBe(true)
      expect(yield* Effect.promise(() => api.experimental.primeTime.switch({ enabled: false }))).toEqual({
        enabled: false,
      })
      expect((yield* Effect.promise(() => api.experimental.primeTime.get())).enabled).toBe(false)
    }).pipe(
      // The toggle is process-wide module state: restore it so this file cannot leak a disabled toggle.
      Effect.ensuring(Effect.sync(() => PrimeTime.setEnforced(true))),
    ),
)
