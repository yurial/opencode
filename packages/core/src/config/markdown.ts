export * as ConfigMarkdown from "./markdown.js"

import matter from "gray-matter"
import os from "os"
import path from "path"

export function parse(content: string, env?: Record<string, string>) {
  const substituted = resolveEnvDirectives(content, env)
  // Passing options bypasses gray-matter's module-global content cache, which
  // it populates before parsing: a failed YAML parse poisons the entry and
  // every later parse of the same content replays it without throwing, so the
  // sanitize fallback below never runs. Upstream: jonschlinkert/gray-matter#166.
  try {
    return matter(substituted, {})
  } catch {
    return matter(sanitize(substituted), {})
  }
}

export function parseOption(content: string, env?: Record<string, string>) {
  try {
    return parse(content, env)
  } catch {
    return undefined
  }
}

// Join a legacy separate `variant` into a string `model` so it survives native decoding.
// Embedded and structured native selections, and a variant without a model, stay unchanged.
export function joinLegacyVariant(data: Record<string, unknown>) {
  if (typeof data.model !== "string" || data.model.includes("#")) return data
  if (typeof data.variant !== "string" || !/^[^#]+$/.test(data.variant)) return data
  return { ...data, model: `${data.model}#${data.variant}` }
}

// Other coding agents accept unquoted colons and leading tags like `[Tag] text`
// in frontmatter values. Retry those values as YAML block scalars so existing
// config files keep working without rewriting valid YAML flow collections.
export function sanitize(content: string) {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---/)
  if (!match) return content
  const frontmatter = match[1]
  let flow: FlowState | undefined
  const result = frontmatter.split(/\r?\n/).flatMap((line) => {
    if (flow) {
      flow = scanFlow(line, flow).state
      return [line]
    }
    if (line.trim().startsWith("#") || line.trim() === "" || /^\s+/.test(line)) return [line]
    const entry = line.match(/^([a-zA-Z_][a-zA-Z0-9_]*)\s*:\s*(.*)$/)
    if (!entry) return [line]
    const value = entry[2].trim()
    if (value === "" || value.startsWith('"') || value.startsWith("'")) return [line]
    if (value.startsWith("[") || value.startsWith("{")) {
      const scan = scanFlow(value, { stack: [], quote: undefined })
      if (scan.status === "open") flow = scan.state
      if (scan.status !== "trailing") return [line]
      return [`${entry[1]}: |-`, `  ${value}`]
    }
    if (!value.includes(":") || isValidYaml(line)) return [line]
    return [`${entry[1]}: |-`, `  ${value}`]
  })
  return content.replace(frontmatter, () => result.join("\n"))
}

function isValidYaml(line: string) {
  try {
    matter(`---\n${line}\n---`, {})
    return true
  } catch {
    return false
  }
}

type FlowState = {
  stack: Array<"]" | "}">
  quote: '"' | "'" | undefined
}

function scanFlow(text: string, state: FlowState) {
  const stack = [...state.stack]
  let quote = state.quote
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (quote === '"') {
      if (ch === "\\") {
        i++
        continue
      }
      if (ch === '"') quote = undefined
      continue
    }
    if (quote === "'") {
      if (ch === "'") {
        if (text[i + 1] === "'") {
          i++
          continue
        }
        quote = undefined
      }
      continue
    }
    if ((ch === '"' || ch === "'") && (i === 0 || /[\s[{,:]/.test(text[i - 1]))) {
      quote = ch
      continue
    }
    if (ch === "#" && (i === 0 || /\s/.test(text[i - 1]))) break
    if (ch === "[") {
      stack.push("]")
      continue
    }
    if (ch === "{") {
      stack.push("}")
      continue
    }
    if (ch === "]" || ch === "}") {
      if (stack.at(-1) !== ch) return { status: "invalid" as const, state: undefined }
      stack.pop()
      if (stack.length === 0) {
        const rest = text.slice(i + 1).trim()
        if (rest === "" || rest.startsWith("#")) return { status: "closed" as const, state: undefined }
        return { status: "trailing" as const, state: undefined }
      }
    }
  }
  return { status: "open" as const, state: { stack, quote } }
}

export const FILE_DIRECTIVE_REGEX = /\{file:([^}]+)\}/g

export function fileDirectives(template: string) {
  return Array.from(template.matchAll(FILE_DIRECTIVE_REGEX))
}

// Matches {env:NAME} directives where NAME contains no `}`. The capture group holds the variable name.
export const ENV_DIRECTIVE_REGEX = /\{env:([^}]+)\}/g

export function envDirectives(template: string) {
  return Array.from(template.matchAll(ENV_DIRECTIVE_REGEX))
}

// Substitute every {env:NAME} with the variable value: the env map first, then
// process.env, then the empty string. Plain text replacement, so running it on
// raw markdown before YAML parsing lands values inside frontmatter.
export function resolveEnvDirectives(content: string, env?: Record<string, string>): string {
  return content.replace(ENV_DIRECTIVE_REGEX, (_, varName: string) => {
    return (env?.[varName] ?? process.env[varName]) ?? ""
  })
}

function resolveDirectiveDir(dir: string, directivePath: string) {
  const expanded = directivePath.startsWith("~/") ? os.homedir() + directivePath.slice(1) : directivePath
  return path.resolve(dir, expanded)
}

// Resolve every {file:path} directive by inlining the referenced file's body in
// place of the directive, then substitute any {env:NAME} left in the assembled
// text, so env placeholders in the original content or in an included file
// resolve in one pass. Included files go through parseOption: their frontmatter
// is dropped and only the body is inlined. Recursive {file:} chains follow with
// cycle detection against `visited`; a missing, unreadable, or unparseable
// reference is replaced with the empty string instead of failing the load.
//
// When `baseDir` is supplied it is preserved across the recursive chain, so
// every level resolves relative paths against it. Without it each level
// re-anchors to the directory of the file that introduced the directive.
export async function resolveFileDirectives(
  content: string,
  filepath: string,
  read: (path: string) => Promise<string | undefined>,
  visited: Set<string> = new Set(),
  baseDir?: string,
  env?: Record<string, string>,
): Promise<string> {
  const matches = fileDirectives(content)
  if (matches.length === 0) return resolveEnvDirectives(content, env)

  const current = path.resolve(filepath)
  const base = baseDir ?? path.dirname(current)
  const nextVisited = new Set(visited)
  nextVisited.add(current)

  let result = content
  for (const match of matches) {
    const directive = match[0]
    const target = resolveDirectiveDir(base, match[1].trim())
    if (nextVisited.has(target)) {
      result = result.replace(directive, () => "")
      continue
    }
    const raw = await read(target)
    if (raw === undefined) {
      result = result.replace(directive, () => "")
      continue
    }
    const parsed = parseOption(raw, env)
    if (!parsed) {
      result = result.replace(directive, () => "")
      continue
    }
    const resolved = await resolveFileDirectives(
      parsed.content,
      target,
      read,
      nextVisited,
      baseDir ?? path.dirname(target),
      env,
    )
    // Replace with a function so `$&`-style sequences in the included body are
    // not reinterpreted as replacement patterns.
    result = result.replace(directive, () => resolved)
  }
  return resolveEnvDirectives(result, env)
}
