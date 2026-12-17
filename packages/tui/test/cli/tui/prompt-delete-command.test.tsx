import { expect, test } from "bun:test"
import { directory, json } from "../../fixture/tui-client"
import { tmpdir } from "../../fixture/fixture"
import { createAppFixture } from "../../fixture/app"

// End-to-end proof that the /delete slash command is registered in the prompt:
// a typed argument deletes that session directly, the bare command opens the
// session list in "/delete" mode with the New / Delete and exit entries.
test("the /delete slash command dispatches and opens the delete dialog", async () => {
  await using state = await tmpdir()
  const location = { directory, project: { id: "project", directory, canonical: directory } }
  const session = {
    id: `ses_${crypto.randomUUID()}`,
    projectID: "project",
    title: "Delete command fixture",
    agent: "build",
    model: { providerID: "demo", id: "first" },
    location: { directory },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 0, updated: 0 },
  }
  const removed: string[] = []
  await using setup = await createAppFixture({
    state: state.path,
    config: { animations: false },
    args: { sessionID: session.id },
    fetch: async (url, request) => {
      if (request.method === "DELETE" && url.pathname.startsWith("/api/session/")) {
        removed.push(decodeURIComponent(url.pathname.split("/").at(-1)!))
        return new Response(null, { status: 204 })
      }
      if (url.pathname === "/api/location") return json(location)
      if (url.pathname === "/api/agent")
        return json({
          location,
          data: ["build", "plan"].map((id) => ({ id, mode: "primary", hidden: false, permissions: [] })),
        })
      if (url.pathname === "/api/provider") return json({ location, data: [{ id: "demo", name: "Demo" }] })
      if (url.pathname === "/api/model")
        return json({
          location,
          data: [
            {
              id: "first",
              providerID: "demo",
              name: "first model",
              variants: [],
              cost: [],
              time: { released: 0 },
            },
          ],
        })
      if (url.pathname === "/api/command") return json({ location, data: [] })
      if (url.pathname === "/api/session") return json({ data: [session], cursor: {} })
      if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
      if (/^\/api\/session\/[^/]+\/(message|inbox|permission)$/.test(url.pathname)) return json({ data: [], cursor: {} })
      return undefined
    },
  })
  await setup.ready
  await setup.waitForFrame((frame) => frame.includes("Delete command fixture"))

  // "/delete <sessionID>" deletes just that session.
  await setup.mockInput.typeText("/delete ses_disposable1")
  setup.mockInput.pressEscape()
  setup.mockInput.pressEnter()
  await setup.waitFor(() => removed.length > 0)
  expect(removed).toEqual(["ses_disposable1"])

  // The bare command opens the session list in "/delete" mode.
  await setup.mockInput.typeText("/delete")
  setup.mockInput.pressEscape()
  setup.mockInput.pressEnter()
  const frame = await setup.waitForFrame((frame) => frame.includes("Delete and exit"))
  expect(frame).toContain("New")
  expect(frame).toContain("Delete command fixture")
})
