import fs from 'node:fs'
import path from 'node:path'
import { z } from 'zod'
import { countTokens } from '@open-mercato/shared/lib/ai/token-count'
import type { GeneratorExtension, ModuleScanContext } from '../extension'
import { resolveStandaloneSourceMirrorBase } from '../scanner'

/**
 * The slice of `PackageResolver` this extension needs. Kept structural (rather
 * than importing the full interface) so the extension stays testable with a
 * literal and carries no dependency on the resolver module.
 */
export type AgentFilesResolver = {
  isMonorepo(): boolean
  getRootDir(): string
  getAppDir(): string
  getOutputDir(): string
}

/**
 * Generator extension for the `agents/<id>/` file-defined-agent convention
 * (AGENT.md + OUTCOME.md). For every enabled module it scans the module's
 * `agents/` tree, validates each agent dir, and emits the registry manifest as
 * a deterministic fs side effect from `generateOutput()`:
 *
 *   - Monorepo: `packages/enterprise/src/modules/agent_orchestrator/generated/file-agents.generated.ts`
 *   - Standalone: `<app>/.mercato/generated/file-agents.generated.ts`
 *
 * The committed manifest stores raw JSON-Schema (recompiled to Zod at load by
 * `ensureAgentsLoaded`) and baked source/token metadata so the native file-agent
 * runtime never reads agent directories from disk at runtime.
 *
 * Generation FAILS (throws) on any malformed AGENT.md/OUTCOME.md/SKILL.md or
 * unsupported legacy workspace features (`kind: artifact`, truthy `files:`),
 * naming the offending dir. The CLI does not depend on `@open-mercato/core`, so
 * the small AGENT.md/OUTCOME.md/SKILL.md parsers are reimplemented here; they
 * MUST stay in sync with `lib/sdk/{agentMarkdown,skillMarkdown,defineFileAgent}.ts`.
 */

/** One sandboxed script carried as plain data (Phase 5). */
type DiscoveredScript = {
  name: string
  source: string
}

type DiscoveredSkill = {
  /** Skill id: frontmatter `id` or, when absent, the skill dir name. */
  id: string
  description: string
  instructions: string
  template?: string
  examples: string[]
  tools: string[]
  /** Sandboxed helper scripts (`scripts/*.ts`), Phase 5. */
  scripts: DiscoveredScript[]
}

type DiscoveredAgent = {
  moduleId: string
  dir: string
  id: string
  label: string
  description: string
  instructions: string
  resultKind: 'research' | 'proposal'
  outcomeSchema: Record<string, unknown>
  /** Effective allowlist: AGENT.md tools ∪ skill-contributed read-only tools. */
  tools: string[]
  skills: string[]
  subAgents: string[]
  /** Invoker ACL features from AGENT.md `requiredFeatures` (deduped; empty when undeclared). */
  requiredFeatures: string[]
  /** Opt-in native input attachment classes from AGENT.md `acceptedMediaTypes` (`image | pdf | file`). */
  acceptedMediaTypes: ('image' | 'pdf' | 'file')[]
  /** Resolved agent-local skill content (Phase 3). */
  skillsContent: DiscoveredSkill[]
  /**
   * Resolved sub-agents under `sub-agents/<subid>/` (Phase 4). Each is a full
   * file agent, constrained to research + non-delegating. Empty for a
   * sub-agent itself (depth cap = 1) and for primaries with no sub-agents.
   */
  subAgentsContent: DiscoveredAgent[]
  maxSteps?: number
  provider?: string
  model?: string
  /** Optional `modelSettings` declared in AGENT.md frontmatter (validated against HTTP call settings). */
  modelSettings?: Record<string, unknown>
  /** Optional `SAMPLE.json` example input for the Playground "Insert sample" button. */
  sampleInput?: unknown
  /** Optional `FACTS.json` declarations driving the Caseload facts panel. */
  facts?: DiscoveredFact[]
  /** Optional `GOVERNANCE.json` declarations, validated in full when the agent loads. */
  governance?: DiscoveredGovernance
  /** Optional judge rubrics from `rubrics/<key>.json`, validated in full when the agent loads. */
  evalRubrics?: Record<string, Record<string, unknown>>
  /** Baked token-usage breakdown of the agent's construction files (Phase: token accounting). */
  tokenUsage: FileAgentTokenUsage
  /** Baked raw content of every construction file, for the read-only Files tab (#12 files). */
  sourceFiles: FileAgentSourceFile[]
}

/**
 * Raw definition file baked into the manifest so the Files tab reads agent source
 * without runtime fs access. MIRRORS `FileAgentFile` in
 * `packages/enterprise/.../lib/tokens/types.ts` — the CLI cannot import the
 * enterprise package, so the shape is reimplemented here and MUST stay in sync.
 */
type FileAgentSourceFile = {
  path: string
  content: string
  tokens: number
  inContext: boolean
}

/**
 * Token-usage shape MIRRORED from
 * `packages/enterprise/src/modules/agent_orchestrator/lib/tokens/types.ts`. The
 * CLI cannot import `@open-mercato/enterprise`, so both the type and the walker
 * below are reimplemented here and MUST stay in sync — a parity test in the
 * enterprise module (`agent-token-usage.test.ts`) guards the numbers.
 */
type TokenizedFile = { path: string; tokens: number }
type SkillTokenUsage = { id: string; tokens: number; files: TokenizedFile[] }
type ToolTokenUsage = { name: string; path: string; tokens: number }
type SubAgentTokenUsage = { id: string; tokens: number }
type FileAgentTokenUsage = {
  total: number
  self: number
  agent: number
  outcome: number
  skills: SkillTokenUsage[]
  tools: ToolTokenUsage[]
  subAgents: SubAgentTokenUsage[]
}

type DiscoveredGovernance = {
  principal?: Record<string, unknown>
  integrity?: unknown[]
  untrustedInputs?: unknown[]
  modelSettings?: Record<string, unknown>
  outputRepair?: boolean
}

type DiscoveredFact = {
  label: string
  source: 'input' | 'payload' | 'output'
  path: string
  format?: 'text' | 'number' | 'boolean' | 'percent'
}

const FRONTMATTER_RE = /^---\s*\n([\s\S]*?)\n---\s*\n?([\s\S]*)$/
const JSON_FENCE_RE = /```json\s*\n([\s\S]*?)\n```/
const LIST_KEYS = ['tools', 'skills', 'subAgents', 'requiredFeatures', 'acceptedMediaTypes'] as const
const ACCEPTED_MEDIA_TYPE_SET = new Set(['image', 'pdf', 'file'])
const REQUIRED_FEATURE_RE = /^[A-Za-z0-9_][A-Za-z0-9_.*:-]*$/
/** Exact truthy tokens from `agent_orchestrator/lib/sdk/agentMarkdown.ts`. */
const TRUTHY_TOKENS = new Set(['enabled', 'true', 'yes', '1', 'on'])

/**
 * MIRRORS `aiAgentHttpCallSettingsSchema` in `@open-mercato/ai-assistant`
 * (`agent-call-contract.ts`). The CLI cannot depend on `@open-mercato/ai-assistant`,
 * so the schema is mirrored here and validated again at load time.
 */
const AGENT_MD_MODEL_SETTINGS_SCHEMA = z
  .object({
    temperature: z.number().min(0).max(2).optional(),
    topP: z.number().min(0).max(1).optional(),
    topK: z.number().int().min(1).max(1000).optional(),
    maxOutputTokens: z.number().int().min(1).max(32_768).optional(),
    seed: z.number().int().optional(),
    stopSequences: z.array(z.string().min(1).max(64)).max(4).optional(),
    presencePenalty: z.number().min(-2).max(2).optional(),
    frequencyPenalty: z.number().min(-2).max(2).optional(),
    reasoningEffort: z.enum(['none', 'low', 'medium', 'high']).optional(),
  })
  .strict()

function stripQuotes(value: string): string {
  return value.trim().replace(/^['"]/, '').replace(/['"]$/, '').trim()
}

function isQuoteStartBoundary(prev: string | undefined): boolean {
  return prev === undefined || /\s/.test(prev) || prev === '[' || prev === '{' || prev === ',' || prev === ':'
}

function stripInlineComment(value: string): string {
  const trimmed = value.trim()
  if (!trimmed) return ''
  let quote: '\'' | '"' | null = null
  let escaped = false
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]
    if (quote) {
      if (escaped) {
        escaped = false
        continue
      }
      if (quote === '"' && ch === '\\') {
        escaped = true
        continue
      }
      if (quote === '\'' && ch === '\'' && trimmed[i + 1] === '\'') {
        i += 1
        continue
      }
      if (ch === quote) {
        quote = null
      }
      continue
    }
    if ((ch === '"' || ch === '\'') && isQuoteStartBoundary(trimmed[i - 1])) {
      quote = ch
      continue
    }
    if (ch === '#' && (i === 0 || /\s/.test(trimmed[i - 1]))) {
      return trimmed.slice(0, i).trimEnd()
    }
  }
  return trimmed
}

function parseInlineList(rawValue: string): string[] {
  return rawValue
    .replace(/^\[/, '')
    .replace(/\]$/, '')
    .split(',')
    .map((entry) => stripQuotes(entry))
    .filter(Boolean)
}

function splitTopLevelComma(inner: string): string[] {
  const parts: string[] = []
  let current = ''
  let quote: string | null = null
  let bracketDepth = 0
  let braceDepth = 0
  let escaped = false
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]
    if (escaped) {
      current += ch
      escaped = false
      continue
    }
    if (quote) {
      current += ch
      if (quote === '"' && ch === '\\') {
        escaped = true
      } else if (quote === '\'' && ch === '\'' && inner[i + 1] === '\'') {
        current += inner[i + 1]
        i += 1
      } else if (ch === quote) {
        quote = null
      }
      continue
    }
    if ((ch === '"' || ch === '\'') && isQuoteStartBoundary(inner[i - 1])) {
      quote = ch
      current += ch
      continue
    }
    if (ch === '[') bracketDepth += 1
    else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1)
    else if (ch === '{') braceDepth += 1
    else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1)
    if (ch === ',' && bracketDepth === 0 && braceDepth === 0) {
      parts.push(current)
      current = ''
      continue
    }
    current += ch
  }
  if (current.trim().length > 0) parts.push(current)
  return parts
}

function parseModelSettingsInlineList(raw: string): unknown[] {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (Array.isArray(parsed)) return parsed
  } catch {
    // Fall back to YAML flow-list splitting below.
  }
  const inner = raw.slice(1, -1).trim()
  if (!inner) return []
  return splitTopLevelComma(inner).map((item) => stripQuotes(item))
}

function parseModelSettingsScalar(raw: string): unknown {
  const cleaned = stripInlineComment(raw)
  if (!cleaned) return ''
  if (cleaned.startsWith('[') && cleaned.endsWith(']')) return parseModelSettingsInlineList(cleaned)
  if (cleaned.startsWith('{') && cleaned.endsWith('}')) {
    try {
      return JSON.parse(cleaned)
    } catch {
      return parseInlineObject(cleaned)
    }
  }
  if (
    (cleaned.startsWith('"') && cleaned.endsWith('"')) ||
    (cleaned.startsWith('\'') && cleaned.endsWith('\''))
  ) {
    return stripQuotes(cleaned)
  }
  if (cleaned === 'true') return true
  if (cleaned === 'false') return false
  if (cleaned === 'null') return null
  if (/^-?(?:\d+\.?\d*|\.\d+)$/.test(cleaned)) {
    const parsed = Number(cleaned)
    if (Number.isFinite(parsed)) return parsed
  }
  return cleaned
}

function parseInlineObject(raw: string): Record<string, unknown> {
  const trimmed = stripInlineComment(raw)
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
    throw new Error('[internal] invalid modelSettings in AGENT.md: expected an object')
  } catch (err) {
    if (err instanceof Error && err.message.startsWith('[internal] invalid modelSettings')) throw err
  }
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) {
    throw new Error('[internal] invalid modelSettings in AGENT.md: expected a YAML mapping or inline object')
  }
  const inner = trimmed.slice(1, -1).trim()
  if (!inner) return {}
  const result: Record<string, unknown> = {}
  for (const entry of splitTopLevelComma(inner)) {
    const colonIndex = entry.indexOf(':')
    if (colonIndex <= 0) {
      throw new Error(`[internal] invalid modelSettings entry in AGENT.md: "${entry.trim()}"`)
    }
    const key = stripQuotes(entry.slice(0, colonIndex))
    const valueRaw = entry.slice(colonIndex + 1).trim()
    if (!key) {
      throw new Error(`[internal] invalid modelSettings entry in AGENT.md: "${entry.trim()}"`)
    }
    result[key] = parseModelSettingsScalar(valueRaw)
  }
  return result
}

function parseModelSettingsBlock(
  lines: string[],
  startIndex: number,
  rawInlineValue: string,
): { rawSettings: Record<string, unknown>; nextIndex: number } {
  const cleanedInline = stripInlineComment(rawInlineValue)
  if (cleanedInline) {
    return { rawSettings: parseInlineObject(cleanedInline), nextIndex: startIndex + 1 }
  }
  const result: Record<string, unknown> = {}
  let index = startIndex + 1
  while (index < lines.length) {
    const line = lines[index]
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) {
      index += 1
      continue
    }
    const indentMatch = /^(\s+)(.*)$/.exec(line)
    if (!indentMatch) break
    const baseIndent = indentMatch[1].length
    const entryMatch = /^([A-Za-z0-9_]+):\s*(.*)$/.exec(indentMatch[2])
    if (!entryMatch) {
      throw new Error(`[internal] invalid modelSettings line in AGENT.md: "${trimmed}"`)
    }
    const entryKey = entryMatch[1]
    const entryValue = stripInlineComment(entryMatch[2])
    if (!entryValue) {
      const listItems: string[] = []
      let sawNestedMapping = false
      index += 1
      while (index < lines.length) {
        const subLine = lines[index]
        const subTrimmed = subLine.trim()
        if (!subTrimmed || subTrimmed.startsWith('#')) {
          index += 1
          continue
        }
        const subIndentMatch = /^(\s+)(.*)$/.exec(subLine)
        if (!subIndentMatch || subIndentMatch[1].length <= baseIndent) break
        if (/^-\s+/.test(subIndentMatch[2])) {
          listItems.push(stripQuotes(stripInlineComment(subIndentMatch[2].replace(/^-\s+/, ''))))
        } else {
          sawNestedMapping = true
        }
        index += 1
      }
      result[entryKey] = sawNestedMapping ? {} : listItems
      continue
    }
    result[entryKey] = parseModelSettingsScalar(entryValue)
    index += 1
  }
  return { rawSettings: result, nextIndex: index }
}

type AgentFrontmatter = {
  id?: string
  label?: string
  description?: string
  provider?: string
  model?: string
  modelSettings?: Record<string, unknown>
  tools: string[]
  skills: string[]
  subAgents: string[]
  requiredFeatures: string[]
  acceptedMediaTypes: string[]
  maxSteps?: number
  filesEnabled?: boolean
  instructions: string
}

function parseAgentMarkdown(raw: string): AgentFrontmatter | null {
  const match = FRONTMATTER_RE.exec(raw)
  if (!match) return null
  const [, frontmatterBlock, body] = match
  const meta: AgentFrontmatter = {
    tools: [],
    skills: [],
    subAgents: [],
    requiredFeatures: [],
    acceptedMediaTypes: [],
    instructions: body.trim(),
  }
  const lines = frontmatterBlock.split('\n')
  let index = 0
  while (index < lines.length) {
    const line = lines[index]
    if (!line.trim()) {
      index += 1
      continue
    }
    const lineMatch = /^([A-Za-z0-9_]+):\s*(.*)$/.exec(line)
    if (!lineMatch) {
      index += 1
      continue
    }
    const key = lineMatch[1]
    const rawValue = lineMatch[2].trim()
    if (key === 'modelSettings') {
      const { rawSettings, nextIndex } = parseModelSettingsBlock(lines, index, rawValue)
      const parsed = AGENT_MD_MODEL_SETTINGS_SCHEMA.safeParse(rawSettings)
      if (!parsed.success) {
        const issues = parsed.error.issues.map(
          (issue) => `${issue.path.join('.') || 'modelSettings'}: ${issue.message}`,
        )
        throw new Error(`[internal] invalid modelSettings in AGENT.md: ${issues.join('; ')}`)
      }
      if (Object.keys(parsed.data).length > 0) {
        meta.modelSettings = parsed.data
      }
      index = nextIndex
      continue
    }
    if ((LIST_KEYS as readonly string[]).includes(key)) {
      const listKey = key as (typeof LIST_KEYS)[number]
      if (rawValue.startsWith('[')) {
        meta[listKey] = parseInlineList(rawValue)
        index += 1
        continue
      }
      const items: string[] = []
      index += 1
      while (index < lines.length && /^\s*-\s+/.test(lines[index])) {
        items.push(stripQuotes(lines[index].replace(/^\s*-\s+/, '')))
        index += 1
      }
      meta[listKey] = items.filter(Boolean)
      continue
    }
    if (key === 'maxSteps') {
      const parsed = Number.parseInt(stripQuotes(rawValue), 10)
      if (!Number.isNaN(parsed)) meta.maxSteps = parsed
      index += 1
      continue
    }
    if (key === 'files') {
      meta.filesEnabled = TRUTHY_TOKENS.has(stripQuotes(rawValue).toLowerCase())
      index += 1
      continue
    }
    if (key === 'id' || key === 'label' || key === 'description' || key === 'provider' || key === 'model') {
      meta[key] = stripQuotes(rawValue)
    }
    index += 1
  }
  if (!meta.id || !meta.label || !meta.description) return null
  meta.requiredFeatures = Array.from(new Set(meta.requiredFeatures))
  meta.acceptedMediaTypes = Array.from(new Set(meta.acceptedMediaTypes))
  return meta
}

function assertAcceptedMediaTypesValid(mediaTypes: string[], dir: string): ('image' | 'pdf' | 'file')[] {
  const invalid = mediaTypes.find((entry) => !ACCEPTED_MEDIA_TYPE_SET.has(entry))
  if (invalid !== undefined) {
    throw new Error(
      `[internal] invalid acceptedMediaTypes entry "${invalid}" in AGENT.md at ${dir}; expected one of: image, pdf, file`,
    )
  }
  return mediaTypes as ('image' | 'pdf' | 'file')[]
}

function assertRequiredFeaturesValid(features: string[], dir: string): void {
  const invalid = features.find((feature) => feature.length > 200 || !REQUIRED_FEATURE_RE.test(feature))
  if (invalid !== undefined) {
    throw new Error(`[internal] invalid requiredFeatures entry "${invalid}" in AGENT.md at ${dir}`)
  }
  if (features.length > 50) {
    throw new Error(`[internal] too many requiredFeatures (max 50) in AGENT.md at ${dir}`)
  }
}

function parseOutcomeKind(frontmatterBlock: string): 'research' | 'proposal' | 'artifact' | null {
  for (const line of frontmatterBlock.split('\n')) {
    const match = /^kind:\s*(.*)$/.exec(line.trim())
    if (!match) continue
    const value = stripQuotes(match[1])
    if (value === 'research' || value === 'proposal' || value === 'artifact') return value
    return null
  }
  return null
}

function parseOutcomeMarkdown(
  raw: string,
): {
  kind: 'research' | 'proposal' | 'artifact'
  schema?: Record<string, unknown>
  prose: string
} | null {
  const frontmatterMatch = FRONTMATTER_RE.exec(raw)
  if (!frontmatterMatch) return null
  const [, frontmatterBlock, body] = frontmatterMatch
  const kind = parseOutcomeKind(frontmatterBlock)
  if (!kind) return null
  const fenceMatch = JSON_FENCE_RE.exec(body)
  // An artifact agent declares no schema — its envelope is the fixed file list —
  // so its whole OUTCOME.md is guidance.
  if (!fenceMatch) {
    return kind === 'artifact' ? { kind, prose: body.trim() } : null
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(fenceMatch[1])
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null
  const prose = body.slice(fenceMatch.index + fenceMatch[0].length).trim()
  return { kind, schema: parsed as Record<string, unknown>, prose }
}

// Keep in sync with `agent_orchestrator/lib/sdk/outcomeSchema.ts` (the CLI cannot
// import @open-mercato/core). Mirrors `jsonSchemaToZod`'s supported subset so a
// schema that parses as JSON but could NOT compile to Zod fails generation LOUDLY
// here, instead of parsing fine and being silently dropped at load time (M2).
const OUTCOME_UNSUPPORTED_KEYWORDS = [
  'oneOf', 'anyOf', 'allOf', 'not', '$ref', 'format', 'patternProperties', 'pattern',
  'additionalItems', 'propertyNames', 'if', 'then', 'else',
] as const
const OUTCOME_SUPPORTED_TYPES = ['object', 'array', 'string', 'number', 'integer', 'boolean']

/** Throw (failing `yarn generate`) when an OUTCOME schema node is outside the supported subset. */
function assertOutcomeSchemaSupported(node: unknown, where: string, path = '$'): void {
  if (typeof node !== 'object' || node === null || Array.isArray(node)) {
    throw new Error(`[internal] malformed OUTCOME.md at ${where}: schema node at ${path} must be an object`)
  }
  const schema = node as Record<string, unknown>
  for (const keyword of OUTCOME_UNSUPPORTED_KEYWORDS) {
    if (keyword in schema) {
      throw new Error(`[internal] malformed OUTCOME.md at ${where}: unsupported keyword "${keyword}" at ${path}`)
    }
  }
  if ('const' in schema) return
  const type = schema.type
  if (typeof type !== 'string' || !OUTCOME_SUPPORTED_TYPES.includes(type)) {
    throw new Error(`[internal] malformed OUTCOME.md at ${where}: missing/unsupported "type" at ${path}`)
  }
  if (type === 'object' && schema.properties != null) {
    if (typeof schema.properties !== 'object' || schema.properties === null || Array.isArray(schema.properties)) {
      throw new Error(`[internal] malformed OUTCOME.md at ${where}: "properties" at ${path} must be an object`)
    }
    for (const [key, child] of Object.entries(schema.properties as Record<string, unknown>)) {
      assertOutcomeSchemaSupported(child, where, `${path}.${key}`)
    }
  }
  if (type === 'array') {
    if (schema.items == null) {
      throw new Error(`[internal] malformed OUTCOME.md at ${where}: array at ${path} requires "items"`)
    }
    assertOutcomeSchemaSupported(schema.items, where, `${path}[]`)
  }
}

/**
 * JSON paths of the objects in an OUTCOME schema that declare no properties.
 * The runtime compiles such an object to an empty, stripping one, so whatever the
 * model puts in it is dropped on every runtime — an author almost certainly meant
 * to list its properties. Generation warns rather than fails: the schema is valid.
 */
function findOpenOutcomeObjects(node: unknown, path = '$'): string[] {
  if (typeof node !== 'object' || node === null || Array.isArray(node)) return []
  const schema = node as Record<string, unknown>
  if (schema.type === 'object') {
    const properties =
      typeof schema.properties === 'object' && schema.properties !== null && !Array.isArray(schema.properties)
        ? (schema.properties as Record<string, unknown>)
        : {}
    const keys = Object.keys(properties)
    if (keys.length === 0) return [path]
    return keys.flatMap((key) => findOpenOutcomeObjects(properties[key], `${path}.${key}`))
  }
  if (schema.type === 'array') return findOpenOutcomeObjects(schema.items, `${path}[]`)
  return []
}

function warnOpenOutcomeObjects(schema: Record<string, unknown> | undefined, where: string): void {
  if (!schema) return
  for (const openPath of findOpenOutcomeObjects(schema)) {
    console.warn(
      `[internal] OUTCOME.md at ${where}: the object at ${openPath} declares no properties, so it always validates to {} and any content the agent returns there is dropped. List its properties.`,
    )
  }
}

/**
 * Read the optional `agents/<id>/SAMPLE.json` example input emitted into the
 * manifest for the Playground "Insert sample" button. Pure JSON (no markdown),
 * so a missing file is fine; a malformed one fails generation LOUDLY (naming the
 * dir) rather than being silently dropped. Must stay in sync with
 * `lib/sdk/defineFileAgent.ts` `loadSampleInput`.
 */
function discoverSampleInput(dir: string): unknown {
  const samplePath = path.join(dir, 'SAMPLE.json')
  if (!fs.existsSync(samplePath)) return undefined
  try {
    return JSON.parse(fs.readFileSync(samplePath, 'utf8'))
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    throw new Error(`[internal] malformed SAMPLE.json at ${dir}: ${detail}`)
  }
}

const FACT_SOURCES = ['input', 'payload', 'output'] as const
const FACT_FORMATS = ['text', 'number', 'boolean', 'percent'] as const

/**
 * Read the optional `agents/<id>/FACTS.json` declarations that drive the
 * Caseload decision panel's facts grid (label + dot-path into the run input,
 * proposal payload, or run output). Accepts `{ "facts": [...] }` or a bare
 * array. A missing file is fine; a malformed one fails generation LOUDLY
 * (naming the dir). Must stay in sync with `lib/sdk/defineFileAgent.ts`
 * `loadFacts`.
 */
function discoverFacts(dir: string): DiscoveredFact[] | undefined {
  const factsPath = path.join(dir, 'FACTS.json')
  if (!fs.existsSync(factsPath)) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(fs.readFileSync(factsPath, 'utf8'))
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    throw new Error(`[internal] malformed FACTS.json at ${dir}: ${detail}`)
  }
  const entries = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object' && Array.isArray((parsed as { facts?: unknown }).facts)
      ? ((parsed as { facts: unknown[] }).facts)
      : null
  if (!entries) {
    throw new Error(`[internal] malformed FACTS.json at ${dir}: expected an array or { "facts": [...] }`)
  }
  return entries.map((entry, index) => {
    const fact = entry as Partial<DiscoveredFact> | null
    if (
      !fact ||
      typeof fact.label !== 'string' ||
      !fact.label.trim() ||
      typeof fact.path !== 'string' ||
      !fact.path.trim() ||
      !FACT_SOURCES.includes(fact.source as (typeof FACT_SOURCES)[number])
    ) {
      throw new Error(
        `[internal] malformed FACTS.json at ${dir}: entry ${index} needs label (string), source (${FACT_SOURCES.join('|')}), path (string)`,
      )
    }
    if (fact.format !== undefined && !FACT_FORMATS.includes(fact.format as (typeof FACT_FORMATS)[number])) {
      throw new Error(
        `[internal] malformed FACTS.json at ${dir}: entry ${index} format must be one of ${FACT_FORMATS.join('|')}`,
      )
    }
    return {
      label: fact.label.trim(),
      source: fact.source as DiscoveredFact['source'],
      path: fact.path.trim(),
      ...(fact.format !== undefined ? { format: fact.format as DiscoveredFact['format'] } : {}),
    }
  })
}

const GOVERNANCE_FILE = 'GOVERNANCE.json'
const RUBRICS_DIR = 'rubrics'
/** MIRRORS `RUBRIC_KEY_PATTERN` in agent_orchestrator `lib/eval/rubrics/index.ts`. */
const RUBRIC_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,99}$/
const GOVERNANCE_OBJECT_KEYS = ['principal', 'modelSettings'] as const
const GOVERNANCE_LIST_KEYS = ['integrity', 'untrustedInputs'] as const
const GOVERNANCE_BOOLEAN_KEYS = ['outputRepair'] as const

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Read the optional `agents/<id>/rubrics/<key>.json` judge rubrics an
 * `llm_judge` assertion can name with `{ "rubricRef": "<key>" }`. The file name
 * (without `.json`) is the key; the content is a judge rubric object. Only the
 * shape and key are checked here — the CLI cannot import the enterprise rubric
 * schema — and the loader validates each rubric with `parseAgentEvalRubrics`.
 */
function discoverEvalRubrics(dir: string): Record<string, Record<string, unknown>> | undefined {
  const rubricsDir = path.join(dir, RUBRICS_DIR)
  if (!fs.existsSync(rubricsDir) || !fs.statSync(rubricsDir).isDirectory()) return undefined
  const rubrics: Record<string, Record<string, unknown>> = {}
  const files = fs
    .readdirSync(rubricsDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b))
  for (const fileName of files) {
    const key = fileName.slice(0, -'.json'.length)
    const where = path.join(rubricsDir, fileName)
    if (!RUBRIC_KEY_PATTERN.test(key)) {
      throw new Error(
        `[internal] malformed rubric file ${where}: the file name is the rubric key and may use letters, digits, "_", ".", ":" or "-" (max 100)`,
      )
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(fs.readFileSync(where, 'utf8'))
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err)
      throw new Error(`[internal] malformed rubric file ${where}: ${detail}`)
    }
    if (!isPlainObject(parsed)) {
      throw new Error(`[internal] malformed rubric file ${where}: expected a JSON object`)
    }
    if (typeof parsed.promptTemplate !== 'string' || !isPlainObject(parsed.scoring)) {
      throw new Error(
        `[internal] malformed rubric file ${where}: "promptTemplate" (string) and "scoring" (object) are required`,
      )
    }
    rubrics[key] = parsed
  }
  return Object.keys(rubrics).length > 0 ? rubrics : undefined
}

/**
 * Read the optional `agents/<id>/GOVERNANCE.json`: the same `principal`,
 * `integrity`, `untrustedInputs` and `modelSettings` declarations `defineAgent`
 * accepts. Only the top-level shape is checked here — an unknown key, a key of
 * the wrong type, or invalid JSON fails generation LOUDLY. The agent loader
 * validates every declaration with the `defineAgent` parsers and refuses to
 * register an agent whose declaration does not parse.
 */
function discoverGovernance(dir: string): DiscoveredGovernance | undefined {
  const governancePath = path.join(dir, GOVERNANCE_FILE)
  if (!fs.existsSync(governancePath)) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(fs.readFileSync(governancePath, 'utf8'))
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    throw new Error(`[internal] malformed ${GOVERNANCE_FILE} at ${dir}: ${detail}`)
  }
  if (!isPlainObject(parsed)) {
    throw new Error(`[internal] malformed ${GOVERNANCE_FILE} at ${dir}: expected a JSON object`)
  }
  const allowed = [...GOVERNANCE_OBJECT_KEYS, ...GOVERNANCE_LIST_KEYS, ...GOVERNANCE_BOOLEAN_KEYS] as readonly string[]
  const unknownKey = Object.keys(parsed).find((key) => !allowed.includes(key))
  if (unknownKey) {
    throw new Error(
      `[internal] malformed ${GOVERNANCE_FILE} at ${dir}: unknown key "${unknownKey}" (allowed: ${allowed.join(', ')})`,
    )
  }
  const governance: DiscoveredGovernance = {}
  for (const key of GOVERNANCE_OBJECT_KEYS) {
    const value = parsed[key]
    if (value === undefined) continue
    if (!isPlainObject(value)) {
      throw new Error(`[internal] malformed ${GOVERNANCE_FILE} at ${dir}: "${key}" must be an object`)
    }
    governance[key] = value
  }
  for (const key of GOVERNANCE_LIST_KEYS) {
    const value = parsed[key]
    if (value === undefined) continue
    if (!Array.isArray(value)) {
      throw new Error(`[internal] malformed ${GOVERNANCE_FILE} at ${dir}: "${key}" must be an array`)
    }
    governance[key] = value
  }
  for (const key of GOVERNANCE_BOOLEAN_KEYS) {
    const value = parsed[key]
    if (value === undefined) continue
    if (typeof value !== 'boolean') {
      throw new Error(`[internal] malformed ${GOVERNANCE_FILE} at ${dir}: "${key}" must be a boolean`)
    }
    governance[key] = value
  }
  return Object.keys(governance).length > 0 ? governance : undefined
}

type SkillFrontmatter = {
  id?: string
  label?: string
  description?: string
  tools: string[]
}

/**
 * Parse an agent-local SKILL.md frontmatter (in sync with
 * `lib/sdk/skillMarkdown.ts`). Agent-local skills may omit `moduleId` and `id`
 * (the dir name is then authoritative); only a parseable frontmatter block is
 * required. Returns null when there is no frontmatter block.
 */
function parseSkillMarkdown(raw: string): { meta: SkillFrontmatter; body: string } | null {
  const match = FRONTMATTER_RE.exec(raw)
  if (!match) return null
  const [, frontmatterBlock, body] = match
  const meta: SkillFrontmatter = { tools: [] }
  const lines = frontmatterBlock.split('\n')
  let index = 0
  while (index < lines.length) {
    const line = lines[index]
    if (!line.trim()) {
      index += 1
      continue
    }
    const lineMatch = /^([A-Za-z0-9_]+):\s*(.*)$/.exec(line)
    if (!lineMatch) {
      index += 1
      continue
    }
    const key = lineMatch[1]
    const rawValue = lineMatch[2].trim()
    if (key === 'tools') {
      if (rawValue.startsWith('[')) {
        meta.tools = parseInlineList(rawValue)
        index += 1
        continue
      }
      const items: string[] = []
      index += 1
      while (index < lines.length && /^\s*-\s+/.test(lines[index])) {
        items.push(stripQuotes(lines[index].replace(/^\s*-\s+/, '')))
        index += 1
      }
      meta.tools = items.filter(Boolean)
      continue
    }
    if (key === 'id' || key === 'label' || key === 'description') {
      meta[key] = stripQuotes(rawValue)
    }
    index += 1
  }
  return { meta, body: body.trim() }
}

function listExampleBodies(skillDir: string): string[] {
  const examplesDir = path.join(skillDir, 'examples')
  if (!fs.existsSync(examplesDir) || !fs.statSync(examplesDir).isDirectory()) return []
  return fs
    .readdirSync(examplesDir)
    .filter((name) => name.endsWith('.md'))
    .sort((a, b) => a.localeCompare(b))
    .map((name) => fs.readFileSync(path.join(examplesDir, name), 'utf8').trim())
    .filter(Boolean)
}

/**
 * Basic parse validation of a script source (Phase 5). The script runs in the
 * `isolated-vm` sandbox server-side (never copied to the container), so we only
 * cheaply assert it defines a `run` function — a missing `run` would fail at
 * runtime, so we fail generation early naming the file. We do NOT execute it.
 */
function validateScriptSource(file: string, source: string): void {
  const definesRun = /(^|\b)(async\s+)?function\s+run\b/.test(source) || /\brun\s*=/.test(source)
  if (!definesRun) {
    throw new Error(
      `[internal] malformed agent script at ${file}: must define a \`run(args)\` function`,
    )
  }
}

/**
 * Read sandboxed scripts from a `scripts/` dir (`*.ts` / `*.js`), Phase 5. Each
 * file's basename (no extension) is the script name; the raw source is carried
 * as plain data. Validates each parses (basic). Ordered by filename.
 */
function listScripts(scriptsDir: string): DiscoveredScript[] {
  if (!fs.existsSync(scriptsDir) || !fs.statSync(scriptsDir).isDirectory()) return []
  const scripts: DiscoveredScript[] = []
  for (const name of fs
    .readdirSync(scriptsDir)
    .filter((entry) => (entry.endsWith('.ts') || entry.endsWith('.js')) && !entry.endsWith('.d.ts'))
    .sort((a, b) => a.localeCompare(b))) {
    const file = path.join(scriptsDir, name)
    const source = fs.readFileSync(file, 'utf8')
    validateScriptSource(file, source)
    scripts.push({ name: name.replace(/\.(ts|js)$/, ''), source })
  }
  return scripts
}

/** Synthetic skill id under which an agent's LOCAL sandboxed tool files register. */
const AGENT_TOOLS_SKILL_ID = '__agent_tools__'
const TOOL_REF_RE = /^\s*\/\/\s*@ref:?\s+(\S+)/

/**
 * Discover `agents/<id>/tools/*.ts` local tool files (Phase 5). Reference-form
 * files (first line `// @ref <defineAiTool id>`) contribute the id to `refs`
 * (unioned into the allowlist, flows through the central ACL + propose-only
 * gate). Any other file is a LOCAL sandboxed tool: carried as a script run via
 * `run_skill_script` under the synthetic `__agent_tools__` skill. Must stay in
 * sync with `lib/sdk/defineFileAgent.ts` `loadToolFiles`.
 */
function discoverToolFiles(agentDir: string): { refs: string[]; scripts: DiscoveredScript[] } {
  const toolsBase = path.join(agentDir, 'tools')
  if (!fs.existsSync(toolsBase) || !fs.statSync(toolsBase).isDirectory()) {
    return { refs: [], scripts: [] }
  }
  const refs: string[] = []
  const scripts: DiscoveredScript[] = []
  for (const name of fs
    .readdirSync(toolsBase)
    .filter((entry) => (entry.endsWith('.ts') || entry.endsWith('.js')) && !entry.endsWith('.d.ts'))
    .sort((a, b) => a.localeCompare(b))) {
    const file = path.join(toolsBase, name)
    const source = fs.readFileSync(file, 'utf8')
    const firstLine = source.split('\n', 1)[0] ?? ''
    const refMatch = TOOL_REF_RE.exec(firstLine)
    if (refMatch) {
      refs.push(refMatch[1])
      continue
    }
    validateScriptSource(file, source)
    scripts.push({ name: name.replace(/\.(ts|js)$/, ''), source })
  }
  return { refs, scripts }
}

/**
 * Discover the agent's referenced skills under `agents/<id>/skills/<skill_id>/`.
 * For each id in AGENT.md `skills:` we look up the matching dir (by frontmatter
 * id or dir name). FAILS generation when a referenced SKILL.md is malformed
 * (present dir but unparseable frontmatter). A referenced id with no dir is
 * skipped (the loader warns identically at runtime).
 */
function discoverAgentSkills(agentDir: string, skillIds: string[]): DiscoveredSkill[] {
  if (skillIds.length === 0) return []
  const skillsBase = path.join(agentDir, 'skills')
  if (!fs.existsSync(skillsBase) || !fs.statSync(skillsBase).isDirectory()) return []

  const bySkillId = new Map<string, DiscoveredSkill>()
  for (const entry of fs.readdirSync(skillsBase, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const skillDir = path.join(skillsBase, entry.name)
    const skillPath = path.join(skillDir, 'SKILL.md')
    if (!fs.existsSync(skillPath)) continue
    const parsed = parseSkillMarkdown(fs.readFileSync(skillPath, 'utf8'))
    if (!parsed) {
      throw new Error(`[internal] malformed SKILL.md at ${skillDir}: missing frontmatter block`)
    }
    const id = parsed.meta.id || entry.name
    const templatePath = path.join(skillDir, 'TEMPLATE.md')
    const template = fs.existsSync(templatePath)
      ? fs.readFileSync(templatePath, 'utf8').trim() || undefined
      : undefined
    bySkillId.set(id, {
      id,
      description: parsed.meta.description ?? '',
      instructions: parsed.body,
      template,
      examples: listExampleBodies(skillDir),
      tools: parsed.meta.tools,
      scripts: listScripts(path.join(skillDir, 'scripts')),
    })
  }

  const resolved: DiscoveredSkill[] = []
  for (const skillId of skillIds) {
    const skill = bySkillId.get(skillId)
    if (skill) resolved.push(skill)
  }
  return resolved
}

/**
 * Discover and validate the sub-agents under `agents/<id>/sub-agents/<subid>/`
 * (Phase 4). Each is a full file agent (AGENT.md + OUTCOME.md) constrained to:
 *   1. OUTCOME `kind: research` (sub-agents inform; only the primary proposes);
 *   2. NO `subAgents` of its own (depth cap = 1).
 * FAILS generation (throws, naming the dir) on a malformed sub-agent OR a
 * constraint violation — in sync with `lib/sdk/defineFileAgent.ts` `loadSubAgentDir`.
 */
function discoverSubAgents(agentDir: string): DiscoveredAgent[] {
  const base = path.join(agentDir, 'sub-agents')
  if (!fs.existsSync(base) || !fs.statSync(base).isDirectory()) return []
  const subAgents: DiscoveredAgent[] = []
  for (const entry of fs.readdirSync(base, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === '__tests__') continue
    const dir = path.join(base, entry.name)
    const agentMdPath = path.join(dir, 'AGENT.md')
    const outcomePath = path.join(dir, 'OUTCOME.md')
    if (!fs.existsSync(agentMdPath) || !fs.existsSync(outcomePath)) {
      throw new Error(
        `[internal] malformed sub-agent at ${dir}: both AGENT.md and OUTCOME.md are required`,
      )
    }
    const agent = parseAgentMarkdown(fs.readFileSync(agentMdPath, 'utf8'))
    if (!agent) {
      throw new Error(`[internal] malformed AGENT.md at ${dir}: missing id/label/description`)
    }
    assertRequiredFeaturesValid(agent.requiredFeatures, dir)
    const acceptedMediaTypes = assertAcceptedMediaTypesValid(agent.acceptedMediaTypes, dir)
    if (agent.filesEnabled) {
      throw new Error(
        `[internal] unsupported AGENT.md at ${dir}: "files" workspace mode is not supported by the native file-agent runtime. Remove the "files" frontmatter key or set "files: false".`,
      )
    }
    const outcome = parseOutcomeMarkdown(fs.readFileSync(outcomePath, 'utf8'))
    if (!outcome) {
      throw new Error(`[internal] malformed OUTCOME.md at ${dir}: missing kind or JSON-Schema block`)
    }
    if (outcome.kind === 'artifact') {
      throw new Error(
        `[internal] unsupported OUTCOME.md at ${dir}: "kind: artifact" is not supported by the native file-agent runtime. Use "kind: research" for sub-agents.`,
      )
    }
    if (outcome.schema) assertOutcomeSchemaSupported(outcome.schema, dir)
    warnOpenOutcomeObjects(outcome.schema, dir)
    if (outcome.kind !== 'research') {
      throw new Error(
        `[internal] sub-agent at ${dir} must be research (kind: research); only the primary proposes`,
      )
    }
    if (agent.subAgents.length > 0) {
      throw new Error(
        `[internal] sub-agent at ${dir} may not declare subAgents (depth cap = 1); sub-agents may not delegate further`,
      )
    }
    const skillsContent = discoverAgentSkills(dir, agent.skills)
    const skillTools = skillsContent.flatMap((skill) => skill.tools)
    const toolFiles = discoverToolFiles(dir)
    const effectiveSkillsContent =
      toolFiles.scripts.length > 0
        ? [
            ...skillsContent,
            {
              id: AGENT_TOOLS_SKILL_ID,
              description: '',
              instructions: '',
              examples: [],
              tools: [],
              scripts: toolFiles.scripts,
            },
          ]
        : skillsContent
    const effectiveTools = Array.from(
      new Set([...agent.tools, ...skillTools, ...toolFiles.refs]),
    )
    subAgents.push({
      moduleId: '',
      dir,
      id: agent.id!,
      label: agent.label!,
      description: agent.description!,
      instructions: agent.instructions,
      resultKind: outcome.kind,
      outcomeSchema: outcome.schema!,
      tools: effectiveTools,
      skills: agent.skills,
      subAgents: [],
      requiredFeatures: agent.requiredFeatures,
      acceptedMediaTypes,
      skillsContent: effectiveSkillsContent,
      subAgentsContent: [],
      maxSteps: agent.maxSteps,
      provider: agent.provider,
      model: agent.model,
      ...(agent.modelSettings ? { modelSettings: agent.modelSettings } : {}),
      sampleInput: discoverSampleInput(dir),
      facts: discoverFacts(dir),
      governance: discoverGovernance(dir),
      evalRubrics: discoverEvalRubrics(dir),
      tokenUsage: discoverAgentTokenUsage(dir),
      sourceFiles: collectAgentFiles(dir),
    })
  }
  return subAgents
}

// --- Token accounting (MIRRORS lib/tokens/computeAgentTokenUsage.ts) ---

const TOKEN_TOOL_EXTENSIONS = ['.ts', '.js']

/**
 * MIRRORS `toPosixRelativePath` in lib/tokens/computeAgentTokenUsage.ts.
 *
 * These relative paths are baked into `file-agents.generated.ts` and split into
 * a folder tree in the browser, so they must be `/`-separated whatever machine
 * ran `yarn generate`. `path.join` answers with the native separator, which on
 * Windows baked backslashes into the artifact and flattened the Files tab.
 */
function toPosixRelativePath(relativePath: string): string {
  return relativePath.split(path.sep).join('/')
}

function tokenCountFile(agentDir: string, relativePath: string): TokenizedFile | null {
  const absolute = path.join(agentDir, relativePath)
  if (!fs.existsSync(absolute) || !fs.statSync(absolute).isFile()) return null
  return { path: toPosixRelativePath(relativePath), tokens: countTokens(fs.readFileSync(absolute, 'utf8')) }
}

function tokenListFiles(dir: string, extensions?: string[]): string[] {
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return []
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .filter((name) => !extensions || extensions.includes(path.extname(name)))
    .sort((a, b) => a.localeCompare(b))
}

function tokenListDirs(dir: string): string[] {
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return []
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name !== '__tests__')
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b))
}

function tokenComputeSkills(agentDir: string): SkillTokenUsage[] {
  return tokenListDirs(path.join(agentDir, 'skills')).map((skillId) => {
    const skillRel = path.join('skills', skillId)
    const files: TokenizedFile[] = []
    for (const name of ['SKILL.md', 'TEMPLATE.md']) {
      const file = tokenCountFile(agentDir, path.join(skillRel, name))
      if (file) files.push(file)
    }
    for (const subdir of ['examples', 'scripts']) {
      for (const name of tokenListFiles(path.join(agentDir, skillRel, subdir))) {
        const file = tokenCountFile(agentDir, path.join(skillRel, subdir, name))
        if (file) files.push(file)
      }
    }
    return { id: skillId, tokens: files.reduce((sum, f) => sum + f.tokens, 0), files }
  })
}

function tokenComputeTools(agentDir: string): ToolTokenUsage[] {
  return tokenListFiles(path.join(agentDir, 'tools'), TOKEN_TOOL_EXTENSIONS).map((name) => {
    const rel = path.join('tools', name)
    return {
      name: name.replace(/\.[^.]+$/, ''),
      path: toPosixRelativePath(rel),
      tokens: countTokens(fs.readFileSync(path.join(agentDir, rel), 'utf8')),
    }
  })
}

function discoverAgentTokenUsage(agentDir: string, depth = 0): FileAgentTokenUsage {
  const agent = tokenCountFile(agentDir, 'AGENT.md')?.tokens ?? 0
  const outcome = tokenCountFile(agentDir, 'OUTCOME.md')?.tokens ?? 0
  const skills = tokenComputeSkills(agentDir)
  const tools = tokenComputeTools(agentDir)

  const subAgents: SubAgentTokenUsage[] = []
  if (depth === 0) {
    for (const subId of tokenListDirs(path.join(agentDir, 'sub-agents'))) {
      const nested = discoverAgentTokenUsage(path.join(agentDir, 'sub-agents', subId), depth + 1)
      subAgents.push({ id: subId, tokens: nested.total })
    }
  }

  const self =
    agent +
    outcome +
    skills.reduce((sum, s) => sum + s.tokens, 0) +
    tools.reduce((sum, t) => sum + t.tokens, 0)
  const total = self + subAgents.reduce((sum, s) => sum + s.tokens, 0)

  return { total, self, agent, outcome, skills, tools, subAgents }
}

// --- Raw source-file collection (feeds the read-only Files tab, #12 files) ---

/** Files present at the agent root but NOT part of the constructed prompt. */
const AGENT_AUX_FILES = ['SAMPLE.json', 'FACTS.json', GOVERNANCE_FILE]

/**
 * Walks every construction file of a file-defined agent and returns its raw
 * content + `o200k_base` token count, paths relative to the agent root. Recurses
 * `sub-agents/<id>/` once (depth cap = 1, matching `discoverAgentTokenUsage`),
 * prefixing nested paths with `sub-agents/<id>/`. The `inContext` sum of a tree
 * equals `discoverAgentTokenUsage(...).total`, so the Files tab and the baked
 * token estimate stay consistent.
 */
function collectAgentFiles(agentDir: string, prefix = '', depth = 0): FileAgentSourceFile[] {
  const files: FileAgentSourceFile[] = []
  const add = (relativePath: string, inContext: boolean): void => {
    const absolute = path.join(agentDir, relativePath)
    if (!fs.existsSync(absolute) || !fs.statSync(absolute).isFile()) return
    const content = fs.readFileSync(absolute, 'utf8')
    files.push({ path: toPosixRelativePath(path.join(prefix, relativePath)), content, tokens: countTokens(content), inContext })
  }
  add('AGENT.md', true)
  add('OUTCOME.md', true)
  for (const name of AGENT_AUX_FILES) add(name, false)
  for (const name of tokenListFiles(path.join(agentDir, RUBRICS_DIR), ['.json'])) {
    add(path.join(RUBRICS_DIR, name), false)
  }
  for (const skillId of tokenListDirs(path.join(agentDir, 'skills'))) {
    const skillRel = path.join('skills', skillId)
    for (const name of ['SKILL.md', 'TEMPLATE.md']) add(path.join(skillRel, name), true)
    for (const subdir of ['examples', 'scripts']) {
      for (const name of tokenListFiles(path.join(agentDir, skillRel, subdir))) {
        add(path.join(skillRel, subdir, name), true)
      }
    }
  }
  for (const name of tokenListFiles(path.join(agentDir, 'tools'), TOKEN_TOOL_EXTENSIONS)) {
    add(path.join('tools', name), true)
  }
  if (depth === 0) {
    for (const subId of tokenListDirs(path.join(agentDir, 'sub-agents'))) {
      files.push(
        ...collectAgentFiles(
          path.join(agentDir, 'sub-agents', subId),
          path.join(prefix, 'sub-agents', subId),
          depth + 1,
        ),
      )
    }
  }
  return files
}

/** Walk up from a known in-repo path until a dir containing both `packages` and `apps` is found. */
function findRepoRoot(start: string): string | null {
  let current = path.resolve(start)
  for (let depth = 0; depth < 40; depth += 1) {
    if (
      fs.existsSync(path.join(current, 'packages')) &&
      fs.existsSync(path.join(current, 'apps'))
    ) {
      return current
    }
    const parent = path.dirname(current)
    if (parent === current) break
    current = parent
  }
  return null
}

/**
 * Where this extension's manifest lands. The two layouts differ because a
 * standalone app has no `packages/` tree to host the manifest: the enterprise
 * module lives under `node_modules/`, which `yarn install` rewrites.
 *
 * | Artifact | Monorepo                                                      | Standalone                |
 * |----------|---------------------------------------------------------------|---------------------------|
 * | manifest | `packages/enterprise/src/modules/agent_orchestrator/generated/` | `<app>/.mercato/generated/` |
 *
 * The standalone manifest sits in the generated output dir that
 * `findGeneratedFile()` already probes (`generated-registry-loader.ts` resolves
 * `<cwd>/.mercato/generated/<file>` for exactly this case), so the runtime
 * loader reaches it with no new resolution logic. It is regenerated on every
 * `yarn generate`, which both `scripts/dev.mjs` setup and
 * `docker/scripts/init-or-migrate.sh` run before the app boots.
 */
type AgentFilesTargets = {
  layout: 'monorepo' | 'standalone'
  manifestPath: string
}

function resolveAgentFilesTargets(
  resolver: AgentFilesResolver | undefined,
  fallbackRepoRoot: string | null,
): AgentFilesTargets | null {
  if (resolver && !resolver.isMonorepo()) {
    return {
      layout: 'standalone',
      manifestPath: path.join(resolver.getOutputDir(), 'file-agents.generated.ts'),
    }
  }
  // Monorepo. Prefer the resolver's root, falling back to the walk-up probe so
  // unit tests that construct the extension without a resolver keep working.
  const repoRoot = resolver?.getRootDir() ?? fallbackRepoRoot
  if (!repoRoot) return null
  return {
    layout: 'monorepo',
    manifestPath: path.join(
      repoRoot,
      'packages',
      'enterprise',
      'src',
      'modules',
      'agent_orchestrator',
      'generated',
      'file-agents.generated.ts',
    ),
  }
}

function listAgentDirs(agentsBase: string): string[] {
  if (!fs.existsSync(agentsBase)) return []
  return fs
    .readdirSync(agentsBase, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name !== '__tests__')
    .map((entry) => path.join(agentsBase, entry.name))
}

const ORCHESTRATOR_MODULE_ID = 'agent_orchestrator'

/**
 * Render one agent descriptor as a key-per-line object literal at `indent`.
 * Used for both top-level agents and nested sub-agents (Phase 4). A primary that
 * declares sub-agents emits them as a nested `subAgentDescriptors` array so
 * `ensureAgentsLoaded` can register each sub-agent too (research, individually
 * runnable file agents). A nested sub-agent carries no `subAgentDescriptors`
 * (depth cap = 1).
 */
function renderDescriptor(agent: DiscoveredAgent, indent: string): string {
  const optional: string[] = []
  if (agent.subAgentsContent.length > 0) {
    const nested = agent.subAgentsContent
      .map((sub) => renderDescriptor(sub, `${indent}  `))
      .join('\n')
    optional.push(`${indent}  subAgentDescriptors: [\n${nested}\n${indent}  ],`)
  }
  if (agent.requiredFeatures.length > 0) {
    optional.push(`${indent}  requiredFeatures: ${JSON.stringify(agent.requiredFeatures)},`)
  }
  if (agent.acceptedMediaTypes.length > 0) {
    optional.push(`${indent}  acceptedMediaTypes: ${JSON.stringify(agent.acceptedMediaTypes)},`)
  }
  if (agent.maxSteps != null) optional.push(`${indent}  maxSteps: ${agent.maxSteps},`)
  if (agent.provider != null) optional.push(`${indent}  provider: ${JSON.stringify(agent.provider)},`)
  if (agent.model != null) optional.push(`${indent}  model: ${JSON.stringify(agent.model)},`)
  if (agent.modelSettings !== undefined) {
    optional.push(`${indent}  modelSettings: ${JSON.stringify(agent.modelSettings)},`)
  }
  if (agent.sampleInput !== undefined) {
    optional.push(`${indent}  sampleInput: ${JSON.stringify(agent.sampleInput)},`)
  }
  if (agent.facts !== undefined) {
    optional.push(`${indent}  facts: ${JSON.stringify(agent.facts)},`)
  }
  if (agent.governance !== undefined) {
    optional.push(`${indent}  governance: ${JSON.stringify(agent.governance)},`)
  }
  if (agent.evalRubrics !== undefined) {
    optional.push(`${indent}  evalRubrics: ${JSON.stringify(agent.evalRubrics)},`)
  }
  const skillsContent = agent.skillsContent.map((skill) => ({
    id: skill.id,
    instructions: skill.instructions,
    ...(skill.template != null ? { template: skill.template } : {}),
    examples: skill.examples,
    tools: skill.tools,
    ...(skill.scripts.length > 0 ? { scripts: skill.scripts } : {}),
  }))
  return [
    `${indent}{`,
    `${indent}  id: ${JSON.stringify(agent.id)},`,
    `${indent}  moduleId: ${JSON.stringify(agent.moduleId)},`,
    `${indent}  label: ${JSON.stringify(agent.label)},`,
    `${indent}  description: ${JSON.stringify(agent.description)},`,
    `${indent}  instructions: ${JSON.stringify(agent.instructions)},`,
    `${indent}  resultKind: ${JSON.stringify(agent.resultKind)},`,
    ...(agent.outcomeSchema ? [`${indent}  outcomeSchema: ${JSON.stringify(agent.outcomeSchema)},`] : []),
    `${indent}  tools: ${JSON.stringify(agent.tools)},`,
    `${indent}  skills: ${JSON.stringify(agent.skills)},`,
    `${indent}  subAgents: ${JSON.stringify(agent.subAgents)},`,
    `${indent}  skillsContent: ${JSON.stringify(skillsContent)},`,
    `${indent}  tokenUsage: ${JSON.stringify(agent.tokenUsage)},`,
    `${indent}  sourceFiles: ${JSON.stringify(agent.sourceFiles)},`,
    ...optional,
    `${indent}},`,
  ].join('\n')
}

/**
 * Type-only import paths baked into `file-agents.generated.ts`.
 *
 * Monorepo: the manifest lives next to `lib/` under `agent_orchestrator/`, so
 * module-relative paths resolve. Standalone: the same file lands in
 * `<app>/.mercato/generated/`, where those relatives do not exist — use the
 * public `@open-mercato/enterprise/...` package exports instead (#6227 / #6236).
 */
const MANIFEST_TYPE_IMPORTS = {
  monorepo: {
    outcomeSchema: '../lib/sdk/outcomeSchema',
    tokensTypes: '../lib/tokens/types',
  },
  standalone: {
    outcomeSchema: '@open-mercato/enterprise/modules/agent_orchestrator/lib/sdk/outcomeSchema',
    tokensTypes: '@open-mercato/enterprise/modules/agent_orchestrator/lib/tokens/types',
  },
} as const

function renderManifestAliasStub(): string {
  return `// AUTO-GENERATED by mercato generate registry — DO NOT EDIT BY HAND.
//
// Monorepo-only re-export of the committed file-agent manifest, so the static
// \`@/.mercato/generated/file-agents.generated\` import in importFileAgentsManifest()
// resolves instead of warning on every compile.
export * from '@open-mercato/enterprise/modules/agent_orchestrator/generated/file-agents.generated'
`
}

function renderManifest(
  agents: DiscoveredAgent[],
  options: { layout: 'monorepo' | 'standalone' } = { layout: 'monorepo' },
): string {
  const descriptors = agents.map((agent) => renderDescriptor(agent, '  ')).join('\n')
  const typeImports = MANIFEST_TYPE_IMPORTS[options.layout]

  return `// AUTO-GENERATED by mercato generate registry — DO NOT EDIT BY HAND.
//
// Committed, generator-owned manifest of file-defined native agents,
// discovered from \`agents/<id>/\` directories across every enabled module. It
// stores PLAIN data (raw JSON-Schema, not a Zod instance) so this file is pure
// data and travels with the repo (survives \`yarn clean-generated\`).
// \`ensureAgentsLoaded()\` recompiles each \`outcomeSchema\` to Zod via
// \`compileOutcome\` at load time and registers it with \`runtime:'native'\`.
//
// Regenerate with \`yarn generate\`.
import type { JsonSchemaNode, OutcomeKind } from '${typeImports.outcomeSchema}'
import type { AgentTokenUsage, FileAgentFile } from '${typeImports.tokensTypes}'

export type FileAgentScript = {
  name: string
  source: string
}

export type FileAgentSkillContent = {
  id: string
  instructions: string
  template?: string
  examples: string[]
  tools: string[]
  /**
   * Sandboxed helper scripts (Phase 5). Carried as plain source; run server-side
   * in the Code Mode \`isolated-vm\` sandbox via the \`run_skill_script\` tool.
   * The synthetic skill id \`__agent_tools__\` carries an agent's LOCAL
   * \`tools/*.ts\` sources.
   */
  scripts?: FileAgentScript[]
}

export type FileAgentFact = {
  /** Human label shown in the Caseload facts grid. */
  label: string
  /** Where to resolve the value: run input, proposal payload, or run output. */
  source: 'input' | 'payload' | 'output'
  /** Dot-path into the source (array indexes allowed), e.g. "actions.0.payload.amount". */
  path: string
  format?: 'text' | 'number' | 'boolean' | 'percent'
}

export type FileAgentGovernance = {
  principal?: Record<string, unknown>
  integrity?: unknown[]
  untrustedInputs?: unknown[]
  modelSettings?: Record<string, unknown>
  outputRepair?: boolean
}

export type FileAgentDescriptor = {
  id: string
  moduleId: string
  label: string
  description: string
  instructions: string
  resultKind: OutcomeKind
  outcomeSchema?: JsonSchemaNode
  tools: string[]
  skills: string[]
  subAgents: string[]
  skillsContent?: FileAgentSkillContent[]
  /**
   * Baked token-usage estimate of the agent's construction files (AGENT.md,
   * OUTCOME.md, skills, tools, sub-agents), counted with the shared
   * \`o200k_base\` tokenizer. Surfaced on the Agent detail page and the
   * \`agent_orchestrator token-usage\` CLI. An estimate, not an exact count.
   */
  tokenUsage?: AgentTokenUsage
  /**
   * Baked raw content of every construction file (AGENT.md, OUTCOME.md, skills,
   * tools, sub-agents, and auxiliary SAMPLE.json/FACTS.json/GOVERNANCE.json), for the read-only
   * Files tab. Each carries its \`o200k_base\` token count; paths are relative to
   * the agent root (sub-agent files prefixed \`sub-agents/<id>/\`). Baked so the
   * runtime never reads agent dirs from disk.
   */
  sourceFiles?: FileAgentFile[]
  /**
   * Nested descriptors for this agent's sub-agents (Phase 4). Each is an
   * research-kind, non-delegating file agent registered individually (depth cap =
   * 1). Absent for agents without sub-agents and for sub-agents themselves.
   */
  subAgentDescriptors?: FileAgentDescriptor[]
  /**
   * ACL features the invoker must hold to run this agent, from AGENT.md
   * \`requiredFeatures\`. Absent when the agent declares none.
   */
  requiredFeatures?: string[]
  /**
   * Opt-in native input attachment media-type classes from AGENT.md
   * \`acceptedMediaTypes\` (\`image | pdf | file\`). Absent when undeclared.
   */
  acceptedMediaTypes?: ('image' | 'pdf' | 'file')[]
  maxSteps?: number
  provider?: string
  model?: string
  /**
   * Optional HTTP-safe model call settings declared in AGENT.md \`modelSettings\`
   * frontmatter (\`temperature\`, \`maxOutputTokens\`, \`seed\`, \`reasoningEffort\`, …).
   */
  modelSettings?: Record<string, unknown>
  /**
   * Optional example \`input\` for the Playground "Insert sample" button, read
   * from \`agents/<id>/SAMPLE.json\`. Any JSON value the agent accepts as input.
   */
  sampleInput?: unknown
  /**
   * Optional fact declarations for the Caseload decision panel, read from
   * \`agents/<id>/FACTS.json\`. Each maps a labelled dot-path into the run
   * input / proposal payload / run output.
   */
  facts?: FileAgentFact[]
  /**
   * Optional governance declarations read from \`agents/<id>/GOVERNANCE.json\`:
   * the same \`principal\`, \`integrity\`, \`untrustedInputs\` and
   * \`modelSettings\` keys \`defineAgent\` accepts, as plain JSON. The loader
   * validates them with the \`defineAgent\` parsers.
   */
  governance?: FileAgentGovernance
  /**
   * Optional judge rubrics read from \`agents/<id>/rubrics/<key>.json\`, keyed by
   * file name. An \`llm_judge\` assertion names one with \`{ "rubricRef": "<key>" }\`;
   * it shadows a built-in of the same key. The loader validates them with
   * \`parseAgentEvalRubrics\`, exactly as \`defineAgent({ evalRubrics })\`.
   */
  evalRubrics?: Record<string, Record<string, unknown>>
}

export const fileAgentDescriptors: FileAgentDescriptor[] = [${
    descriptors ? `\n${descriptors}\n` : ''
  }]
`
}

export function createAgentFilesExtension(resolver?: AgentFilesResolver): GeneratorExtension {
  const discovered: DiscoveredAgent[] = []
  const seenIds = new Set<string>()
  let repoRoot: string | null = null
  let sawOrchestratorModule = false

  function scanAgentsTree(moduleId: string, baseDir: string): void {
    for (const dir of listAgentDirs(baseDir)) {
      const agentMdPath = path.join(dir, 'AGENT.md')
      const outcomePath = path.join(dir, 'OUTCOME.md')
      // Only treat a dir as an agent if at least one convention file exists.
      const hasAgentMd = fs.existsSync(agentMdPath)
      const hasOutcome = fs.existsSync(outcomePath)
      if (!hasAgentMd && !hasOutcome) continue
      if (!hasAgentMd || !hasOutcome) {
        throw new Error(
          `[internal] malformed file agent at ${dir}: both AGENT.md and OUTCOME.md are required`,
        )
      }
      const agent = parseAgentMarkdown(fs.readFileSync(agentMdPath, 'utf8'))
      if (!agent) {
        throw new Error(`[internal] malformed AGENT.md at ${dir}: missing id/label/description`)
      }
      assertRequiredFeaturesValid(agent.requiredFeatures, dir)
      const acceptedMediaTypes = assertAcceptedMediaTypesValid(agent.acceptedMediaTypes, dir)
      if (agent.filesEnabled) {
        throw new Error(
          `[internal] unsupported AGENT.md at ${dir}: "files" workspace mode is not supported by the native file-agent runtime. Remove the "files" frontmatter key or set "files: false".`,
        )
      }
      const outcome = parseOutcomeMarkdown(fs.readFileSync(outcomePath, 'utf8'))
      if (!outcome) {
        throw new Error(`[internal] malformed OUTCOME.md at ${dir}: missing kind or JSON-Schema block`)
      }
      if (outcome.kind === 'artifact') {
        throw new Error(
          `[internal] unsupported OUTCOME.md at ${dir}: "kind: artifact" is not supported by the native file-agent runtime. Use "kind: research" or "kind: proposal", or define an external runtime agent.`,
        )
      }
      if (outcome.schema) assertOutcomeSchemaSupported(outcome.schema, dir)
      warnOpenOutcomeObjects(outcome.schema, dir)
      // The id is the registry/dup key — constrain it to a safe charset
      // (module.entity-style: lowercase alnum + . _ -).
      if (!/^[a-z0-9][a-z0-9._-]*$/.test(agent.id!)) {
        throw new Error(
          `[internal] invalid agent id "${agent.id}" at ${dir}: use lowercase [a-z0-9._-] (e.g. "module.agent")`,
        )
      }
      if (seenIds.has(agent.id!)) {
        // Surface accidental collisions at generate time instead of silently
        // dropping the later agent (the registry would only skip it at load).
        console.warn(`[internal] duplicate file-agent id "${agent.id}" at ${dir}; keeping the first, skipping this one.`)
        continue
      }
      seenIds.add(agent.id!)
      // Phase 3: resolve agent-local skills and UNION their read-only tools into
      // the agent allowlist (deduped), matching the loader.
      const skillsContent = discoverAgentSkills(dir, agent.skills)
      const skillTools = skillsContent.flatMap((skill) => skill.tools)
      // Phase 5: local tool files — reference ids union into the allowlist; local
      // sandboxed tool sources register under the synthetic `__agent_tools__` skill.
      const toolFiles = discoverToolFiles(dir)
      const effectiveSkillsContent =
        toolFiles.scripts.length > 0
          ? [
              ...skillsContent,
              {
                id: AGENT_TOOLS_SKILL_ID,
                description: '',
                instructions: '',
                examples: [],
                tools: [],
                scripts: toolFiles.scripts,
              },
            ]
          : skillsContent
      const effectiveTools = Array.from(
        new Set([...agent.tools, ...skillTools, ...toolFiles.refs]),
      )
      // Phase 4: discover + validate sub-agents (throws on a malformed/proposal/
      // self-delegating sub-agent).
      const subAgentsContent = discoverSubAgents(dir)
      discovered.push({
        moduleId,
        dir,
        id: agent.id!,
        label: agent.label!,
        description: agent.description!,
        instructions: agent.instructions,
        resultKind: outcome.kind,
        outcomeSchema: outcome.schema!,
        tools: effectiveTools,
        skills: agent.skills,
        subAgents: agent.subAgents,
        requiredFeatures: agent.requiredFeatures,
        acceptedMediaTypes,
        skillsContent: effectiveSkillsContent,
        subAgentsContent,
        maxSteps: agent.maxSteps,
        provider: agent.provider,
        model: agent.model,
        ...(agent.modelSettings ? { modelSettings: agent.modelSettings } : {}),
        sampleInput: discoverSampleInput(dir),
        facts: discoverFacts(dir),
        governance: discoverGovernance(dir),
        evalRubrics: discoverEvalRubrics(dir),
        tokenUsage: discoverAgentTokenUsage(dir),
        sourceFiles: collectAgentFiles(dir),
      })
    }
  }

  return {
    id: 'registry.agent-files',
    outputFiles: [],
    usesSharedImportIds: false,
    scanModule(ctx: ModuleScanContext) {
      if (ctx.moduleId === ORCHESTRATOR_MODULE_ID) sawOrchestratorModule = true
      if (!repoRoot) {
        repoRoot = findRepoRoot(ctx.roots.pkgBase) ?? findRepoRoot(ctx.roots.appBase)
      }
      const pkgScanBase = resolveStandaloneSourceMirrorBase(ctx.roots.pkgBase) ?? ctx.roots.pkgBase
      scanAgentsTree(ctx.moduleId, path.join(pkgScanBase, 'agents'))
      scanAgentsTree(ctx.moduleId, path.join(ctx.roots.appBase, 'agents'))
    },
    generateOutput() {
      const sorted = [...discovered].sort((a, b) => a.id.localeCompare(b.id))

      const targets = resolveAgentFilesTargets(resolver, repoRoot)

      if (!targets) {
        // No layout resolved (e.g. an isolated unit test constructing the
        // extension without a resolver and without in-repo module roots). Skip
        // the fs side effect; the empty-Map return keeps the contract intact.
        // Stay silent only when there is nothing to emit — otherwise the run
        // would drop real agents without saying so (the pre-2026-09 behaviour).
        if (sawOrchestratorModule || sorted.length > 0) {
          console.warn(
            '[agent-files] Could not resolve an output root, so the file-agent manifest ' +
              'was NOT written. ' +
              `Discovered ${sorted.length} file agent(s). ` +
              'In a standalone app this means the generator ran without a package resolver.',
          )
        }
        return new Map<string, string>()
      }

      if (!sawOrchestratorModule && sorted.length === 0) {
        // Neither the orchestrator (the manifest's only consumer) nor any agent
        // module is part of this run — the enterprise agents flag is off. The
        // committed manifest belongs to modules that are merely switched off,
        // so pruning it here would delete tracked artifacts on every
        // `yarn generate`. Leave the tree untouched.
        return new Map<string, string>()
      }

      const { layout, manifestPath } = targets
      fs.mkdirSync(path.dirname(manifestPath), { recursive: true })
      fs.writeFileSync(manifestPath, renderManifest(sorted, { layout }), 'utf8')

      return resolver && layout === 'monorepo'
        ? new Map([['file-agents.generated.ts', renderManifestAliasStub()]])
        : new Map<string, string>()
    },
  }
}
