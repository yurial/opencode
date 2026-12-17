import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import os from "os"
import path from "path"
import { ConfigMarkdown } from "@opencode/core/config/markdown"
import { tmpdir } from "../fixture/tmpdir"

const invalidYaml = `---
description: Use when the user needs to crawl pages. Keywords: crawl, scrape
---
body`

const setEnv = (values: Record<string, string | undefined>) => {
  const previous: Record<string, string | undefined> = {}
  for (const [key, value] of Object.entries(values)) {
    previous[key] = process.env[key]
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  return () => {
    for (const [key, original] of Object.entries(previous)) {
      if (original === undefined) delete process.env[key]
      else process.env[key] = original
    }
  }
}

describe("ConfigMarkdown.parse", () => {
  test("recovers unquoted-colon frontmatter via the sanitize fallback", () => {
    const parsed = ConfigMarkdown.parse(invalidYaml)
    expect(parsed.data.description).toBe("Use when the user needs to crawl pages. Keywords: crawl, scrape")
    expect(parsed.content.trim()).toBe("body")
  })

  test("recovers a frontmatter value that starts with a bracketed tag", () => {
    const parsed = ConfigMarkdown.parse("---\ndescription: [Team] Does a thing\ntools: [read, edit]\n---\nbody")
    expect(parsed.data.description).toBe("[Team] Does a thing")
    expect(parsed.data.tools).toEqual(["read", "edit"])
  })

  test("preserves flow mappings and flow sequences when repairing another field", () => {
    const parsed = ConfigMarkdown.parse(`---
description: Review changes. Keywords: review, audit
model: { providerID: example, model: chat, variant: high }
tools: { edit: false }
metadata: { "opencode/autoinvoke": false }
permissions: [{ action: edit, resource: "*", effect: deny }]
---
body`)
    expect(parsed.data.description).toBe("Review changes. Keywords: review, audit")
    expect(parsed.data.model).toEqual({ providerID: "example", model: "chat", variant: "high" })
    expect(parsed.data.tools).toEqual({ edit: false })
    expect(parsed.data.metadata).toEqual({ "opencode/autoinvoke": false })
    expect(parsed.data.permissions).toEqual([{ action: "edit", resource: "*", effect: "deny" }])
    expect(parsed.content.trim()).toBe("body")
  })

  test("preserves nested flow collections, quoted delimiters, and inline comments during repair", () => {
    const parsed = ConfigMarkdown.parse(`---
description: Review changes. Keywords: review, audit
nested: [[read], [edit]]
tools: [read, edit] # comment: with colon
quoted: ["a]b", 'c''}d', don't]
---
body`)
    expect(parsed.data.description).toBe("Review changes. Keywords: review, audit")
    expect(parsed.data.nested).toEqual([["read"], ["edit"]])
    expect(parsed.data.tools).toEqual(["read", "edit"])
    expect(parsed.data.quoted).toEqual(["a]b", "c'}d", "don't"])
  })

  test("preserves multi-line flow collections while repairing fields before and after", () => {
    const parsed = ConfigMarkdown.parse(`---
description: Review changes. Keywords: review, audit
model: { providerID: example, # note: don't close } here
  model: chat,
  variant: high
} # trailing: comment
permissions: [{ action: edit,
resource: "*",
effect: deny }]
note: Remember: check tests
---
body`)
    expect(parsed.data.description).toBe("Review changes. Keywords: review, audit")
    expect(parsed.data.model).toEqual({ providerID: "example", model: "chat", variant: "high" })
    expect(parsed.data.permissions).toEqual([{ action: "edit", resource: "*", effect: "deny" }])
    expect(parsed.data.note).toBe("Remember: check tests")
  })

  test("recovers leading bracketed and braced tags with colons or apostrophes", () => {
    const parsed = ConfigMarkdown.parse(`---
description: [Team: Core] Does a thing
summary: {Team} Review changes
owner: [User's] Follow up
model: { providerID: example, model: chat }
---
body`)
    expect(parsed.data.description).toBe("[Team: Core] Does a thing")
    expect(parsed.data.summary).toBe("{Team} Review changes")
    expect(parsed.data.owner).toBe("[User's] Follow up")
    expect(parsed.data.model).toEqual({ providerID: "example", model: "chat" })
  })

  test("preserves flow collections with CRLF line endings during repair", () => {
    const parsed = ConfigMarkdown.parse(
      "---\r\ndescription: Review changes. Keywords: review, audit\r\nmodel: { providerID: example, model: chat }\r\n---\r\nbody",
    )
    expect(parsed.data.description).toBe("Review changes. Keywords: review, audit")
    expect(parsed.data.model).toEqual({ providerID: "example", model: "chat" })
  })

  test("keeps block scalar headers with commented colons during repair", () => {
    const parsed = ConfigMarkdown.parse(`---
description: Review changes. Keywords: review, audit
prompt: |- # see: docs
  Review carefully.
---
body`)
    expect(parsed.data.description).toBe("Review changes. Keywords: review, audit")
    expect(parsed.data.prompt).toBe("Review carefully.")
  })

  test("still throws on unclosed or mismatched flow collections", () => {
    expect(() => ConfigMarkdown.parse("---\nmodel: { providerID: example\n---\nbody")).toThrow()
    expect(() => ConfigMarkdown.parse("---\ndescription: [Tag} text\n---\nbody")).toThrow()
  })

  test("recovers the same content again after a previous failed parse", () => {
    // gray-matter caches by content before parsing; a poisoned entry used to
    // make every later parse of the same text return silently without data.
    expect(() => ConfigMarkdown.parse("---\ndescription: [unclosed\n---\nbody")).toThrow()
    const parsed = ConfigMarkdown.parse(invalidYaml)
    expect(parsed.data.description).toBe("Use when the user needs to crawl pages. Keywords: crawl, scrape")
  })

  test("keeps throwing for the same unparseable content on every call", () => {
    const input = "---\ndescription: [unclosed\n---\nbody"
    expect(() => ConfigMarkdown.parse(input)).toThrow()
    expect(() => ConfigMarkdown.parse(input)).toThrow()
  })

  test("parses plain content without frontmatter", () => {
    const parsed = ConfigMarkdown.parse("just body")
    expect(parsed.content).toBe("just body")
    expect(parsed.data).toEqual({})
  })
})

describe("ConfigMarkdown: env directives", () => {
  let restoreEnv: () => void
  beforeEach(() => {
    restoreEnv = setEnv({ OPENCODE_TEST_DIRECTIVES_HOST: "test-host" })
  })
  afterEach(() => {
    restoreEnv()
  })

  test("extracts env directives via regex", () => {
    const matches = ConfigMarkdown.envDirectives("prefix {env:HOME} middle {env:PATH} suffix")
    expect(matches.length).toBe(2)
    expect(matches[0][1]).toBe("HOME")
    expect(matches[1][1]).toBe("PATH")
  })

  test("resolves env directives against process.env", () => {
    expect(ConfigMarkdown.resolveEnvDirectives("path={env:OPENCODE_TEST_DIRECTIVES_HOST} ok")).toBe(
      "path=test-host ok",
    )
  })

  test("a missing env variable resolves to the empty string", () => {
    expect(ConfigMarkdown.resolveEnvDirectives("a={env:OPENCODE_TEST_DIRECTIVES_MISSING}b")).toBe("a=b")
  })

  test("an explicit env map overrides process.env", () => {
    expect(
      ConfigMarkdown.resolveEnvDirectives("a={env:OPENCODE_TEST_DIRECTIVES_HOST}b", {
        OPENCODE_TEST_DIRECTIVES_HOST: "override",
      }),
    ).toBe("a=overrideb")
  })

  test("resolveEnvDirectives is idempotent", () => {
    const once = ConfigMarkdown.resolveEnvDirectives("a={env:OPENCODE_TEST_DIRECTIVES_HOST}")
    expect(ConfigMarkdown.resolveEnvDirectives(once)).toBe(once)
  })

  test("parse substitutes env directives inside frontmatter", () => {
    const parsed = ConfigMarkdown.parse(`---
description: "host={env:OPENCODE_TEST_DIRECTIVES_HOST}"
---
body line`)
    expect(parsed.data.description).toBe("host=test-host")
  })

  test("parse substitutes env directives in the body", () => {
    const parsed = ConfigMarkdown.parse(`---
description: "no env here"
---
body with {env:OPENCODE_TEST_DIRECTIVES_HOST}`)
    expect(parsed.content.trim()).toBe("body with test-host")
  })

  test("parse leaves no directive behind when the env variable is set", () => {
    const parsed = ConfigMarkdown.parse(`---
description: "host={env:OPENCODE_TEST_DIRECTIVES_HOST}"
---`)
    expect(JSON.stringify(parsed.data)).not.toContain("{env:")
  })

  test("parse accepts a custom env map", () => {
    const parsed = ConfigMarkdown.parse(`---
description: "host={env:OPENCODE_TEST_DIRECTIVES_HOST}"
---`, { OPENCODE_TEST_DIRECTIVES_HOST: "custom-host" })
    expect(parsed.data.description).toBe("host=custom-host")
  })

  test("env directives in YAML scalar keys parse as plain strings", () => {
    const parsed = ConfigMarkdown.parse(`---
external_directory:
  "{env:OPENCODE_TEST_DIRECTIVES_HOST}": allow
---`)
    expect(parsed.data.external_directory).toEqual({ "test-host": "allow" })
  })
})

describe("ConfigMarkdown: file directives", () => {
  const inlineDir = path.join(import.meta.dir, "fixture/inline")
  const read = (target: string) => Bun.file(target).text().catch(() => undefined)

  test("extracts file directives via regex", () => {
    const matches = ConfigMarkdown.fileDirectives("before {file:a.md} middle {file:b.md} after")
    expect(matches.length).toBe(2)
    expect(matches[0][1]).toBe("a.md")
    expect(matches[1][1]).toBe("b.md")
  })

  test("resolves a leaf directive", async () => {
    const absolute = path.join(inlineDir, "a.md")
    const resolved = await ConfigMarkdown.resolveFileDirectives(await Bun.file(absolute).text(), absolute, read)
    expect(resolved.replaceAll("\n", "")).toBe("before leaf content after")
  })

  test("resolves a chain of two directives", async () => {
    const absolute = path.join(inlineDir, "chain-b.md")
    const resolved = await ConfigMarkdown.resolveFileDirectives(await Bun.file(absolute).text(), absolute, read)
    expect(resolved.replaceAll("\n", "")).toBe("before leaf content after")
  })

  test("skips circular references and replaces them with the empty string", async () => {
    const absolute = path.join(inlineDir, "cycle-a.md")
    const resolved = await ConfigMarkdown.resolveFileDirectives(await Bun.file(absolute).text(), absolute, read)
    expect(resolved).toContain("cycle-a:")
    expect(resolved).not.toContain("{file:")
  })

  test("a missing file reference becomes the empty string instead of failing", async () => {
    const absolute = path.join(inlineDir, "missing.md")
    const resolved = await ConfigMarkdown.resolveFileDirectives(await Bun.file(absolute).text(), absolute, read)
    expect(resolved).toContain("missing:")
    expect(resolved).not.toContain("{file:")
  })

  test("resolves multiple directives in a single file", async () => {
    const absolute = path.join(inlineDir, "multi.md")
    const resolved = await ConfigMarkdown.resolveFileDirectives(await Bun.file(absolute).text(), absolute, read)
    expect(resolved.replaceAll("\n", "")).toBe("leaf content and other leaf content and leaf content")
  })

  test("expands ~/ to the home directory and resolves a missing path without throwing", async () => {
    const absolute = path.join(inlineDir, "a.md")
    const resolved = await ConfigMarkdown.resolveFileDirectives(
      "{file:~/opencode-inline-directives-test-missing.md}",
      absolute,
      read,
    )
    expect(resolved).toBe("")
  })

  test("returns env-resolved content unchanged when no file directives are present", async () => {
    const absolute = path.join(inlineDir, "leaf.md")
    const resolved = await ConfigMarkdown.resolveFileDirectives(await Bun.file(absolute).text(), absolute, read)
    expect(resolved).toBe("leaf content")
  })

  test("inlines only the body of an included file, dropping its frontmatter", async () => {
    await using tmp = await tmpdir()
    const entry = path.join(tmp.path, "entry.md")
    const included = path.join(tmp.path, "frontmatter.md")
    await Bun.write(included, "---\ndescription: inner\n---\ninner body")
    const resolved = await ConfigMarkdown.resolveFileDirectives("start {file:frontmatter.md} end", entry, read)
    expect(resolved).toBe("start inner body end")
  })

  test("an unreadable reference propagates from the read callback", async () => {
    const absolute = path.join(inlineDir, "a.md")
    const failing = () => Promise.reject(new Error("read failed"))
    expect(ConfigMarkdown.resolveFileDirectives("x {file:leaf.md} y", absolute, failing)).rejects.toThrow(
      "read failed",
    )
  })

  test("preserves baseDir across recursive file directives", async () => {
    // agents/main.md referencing rules/main.md, which references rules/common.md:
    // with baseDir = the config directory, every level resolves against it even
    // though the included files live in subdirectories.
    const absolute = path.join(inlineDir, "a.md")
    const resolved = await ConfigMarkdown.resolveFileDirectives(
      "{file:./nested-base.md}",
      absolute,
      read,
      new Set(),
      inlineDir,
    )
    expect(resolved.replaceAll("\n", "")).toBe("leaf content")
  })

  test("falls back to per-file directories when baseDir is omitted", async () => {
    const absolute = path.join(inlineDir, "chain-b.md")
    const resolved = await ConfigMarkdown.resolveFileDirectives(await Bun.file(absolute).text(), absolute, read)
    expect(resolved.replaceAll("\n", "")).toBe("before leaf content after")
  })

  test("resolves nested chains relative to each included file when baseDir is omitted", async () => {
    // Without baseDir every level re-anchors to the directory of the file that
    // introduced the directive, so nested/d.md finds nested/leaf.md.
    const absolute = path.join(inlineDir, "nested-base.md")
    const resolved = await ConfigMarkdown.resolveFileDirectives(await Bun.file(absolute).text(), absolute, read)
    expect(resolved.replaceAll("\n", "")).toBe("nested leaf content")
  })

  test("substitutes env directives in the body and in included files", async () => {
    const restore = setEnv({ OPENCODE_TEST_DIRECTIVES_HOST: "test-host" })
    try {
      const absolute = path.join(inlineDir, "env-include.md")
      const resolved = await ConfigMarkdown.resolveFileDirectives(
        await Bun.file(absolute).text(),
        absolute,
        read,
        new Set(),
        inlineDir,
      )
      expect(resolved.replaceAll("\n", "")).toBe("before inlined content from test-host after")
    } finally {
      restore()
    }
  })

  test("accepts an env override for the body and included files", async () => {
    const absolute = path.join(inlineDir, "env-include.md")
    const resolved = await ConfigMarkdown.resolveFileDirectives(
      await Bun.file(absolute).text(),
      absolute,
      read,
      new Set(),
      inlineDir,
      { OPENCODE_TEST_DIRECTIVES_HOST: "override-host" },
    )
    expect(resolved.replaceAll("\n", "")).toBe("before inlined content from override-host after")
  })

  test("does not reinterpret $-patterns from an included body as replacement patterns", async () => {
    await using tmp = await tmpdir()
    const entry = path.join(tmp.path, "entry.md")
    await Bun.write(path.join(tmp.path, "dollar.md"), "a $& b $' c")
    const resolved = await ConfigMarkdown.resolveFileDirectives("x {file:dollar.md} y", entry, read)
    expect(resolved).toBe("x a $& b $' c y")
  })

  test("expands ~ against os.homedir", () => {
    expect(path.resolve(os.homedir(), "opencode-inline-directives-test-missing.md")).toBe(
      path.join(os.homedir(), "opencode-inline-directives-test-missing.md"),
    )
  })
})
