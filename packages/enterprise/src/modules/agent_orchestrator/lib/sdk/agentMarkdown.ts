/**
 * Minimal, purpose-built parser for an `agents/<id>/AGENT.md` file, mirroring
 * `skillMarkdown.ts`. The format is fully controlled by us (agents are authored
 * in-repo), so a tiny parser avoids pulling in a YAML/frontmatter dependency.
 * Supported frontmatter:
 *
 *   ---
 *   id: deals.health_check
 *   label: Deal health check
 *   description: Assess a deal and propose the next stage.
 *   provider: anthropic            # optional
 *   model: claude-sonnet-4-6       # optional
 *   modelSettings:                 # optional; inline JSON/flow object also accepted
 *     temperature: 0.2
 *     maxOutputTokens: 4096
 *     reasoningEffort: medium
 *   tools: [customers.get_deal]    # read-only tool ids; block list also accepted
 *   skills: [deals.stage_playbook]
 *   subAgents: [deals.activity_scan]
 *   requiredFeatures: [deals.health.run] # invoker ACL features; optional
 *   maxSteps: 12
 *   ---
 *   <markdown body → agent instructions>
 *
 * List keys (`tools`, `skills`, `subAgents`, `requiredFeatures`) accept BOTH the inline form
 * `tools: [a, b]` and a block list (`- a` lines). Everything after the closing
 * `---` is the instructions body (trimmed). Returns null when a required field
 * (id, label, description) is missing.
 */
import {
  aiAgentHttpCallSettingsSchema,
  type AiAgentHttpCallSettings,
} from '@open-mercato/ai-assistant/modules/ai_assistant/lib/agent-call-contract'
import type { FileAgentFilesConfig } from './defineAgent'
import { assertNotReservedCustomAgentId } from './agentDefinitionSource'

const FRONTMATTER_RE = /^---\s*\n([\s\S]*?)\n---\s*\n?([\s\S]*)$/

const LIST_KEYS = ['tools', 'skills', 'subAgents', 'requiredFeatures', 'acceptedMediaTypes'] as const
type ListKey = (typeof LIST_KEYS)[number]

const TRUTHY_TOKENS = new Set(['enabled', 'true', 'yes', '1', 'on'])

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
  if (cleaned.startsWith('[') && cleaned.endsWith(']')) {
    return parseModelSettingsInlineList(cleaned)
  }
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

function parseInlineObject(raw: string): Record<string, unknown> {
  const trimmed = stripInlineComment(raw)
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
    throw new Error('[internal] invalid modelSettings in AGENT.md: expected an object')
  } catch (err) {
    if (err instanceof Error && err.message.startsWith('[internal] invalid modelSettings')) {
      throw err
    }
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
      // Check for nested block list (`- item`) or nested block object (e.g. `providerOptions:`)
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
      if (sawNestedMapping) {
        result[entryKey] = {}
      } else {
        result[entryKey] = listItems
      }
      continue
    }
    result[entryKey] = parseModelSettingsScalar(entryValue)
    index += 1
  }
  return { rawSettings: result, nextIndex: index }
}

function validateAgentMarkdownModelSettings(
  rawSettings: Record<string, unknown>,
): AiAgentHttpCallSettings | undefined {
  const parsed = aiAgentHttpCallSettingsSchema.safeParse(rawSettings)
  if (!parsed.success) {
    const issues = parsed.error.issues.map(
      (issue) => `${issue.path.join('.') || 'modelSettings'}: ${issue.message}`,
    )
    throw new Error(`[internal] invalid modelSettings in AGENT.md: ${issues.join('; ')}`)
  }
  return Object.keys(parsed.data).length > 0 ? parsed.data : undefined
}

export type AgentMarkdown = {
  id: string
  label: string
  description: string
  provider?: string
  model?: string
  modelSettings?: AiAgentHttpCallSettings
  tools: string[]
  skills: string[]
  subAgents: string[]
  requiredFeatures: string[]
  acceptedMediaTypes: string[]
  maxSteps?: number
  files?: FileAgentFilesConfig
  instructions: string
}

type Frontmatter = {
  id?: string
  label?: string
  description?: string
  provider?: string
  model?: string
  modelSettings?: AiAgentHttpCallSettings
  tools?: string[]
  skills?: string[]
  subAgents?: string[]
  requiredFeatures?: string[]
  acceptedMediaTypes?: string[]
  maxSteps?: number
  filesEnabled?: boolean
  filesBash?: boolean
}

function isListKey(key: string): key is ListKey {
  return (LIST_KEYS as readonly string[]).includes(key)
}

function parseInlineList(rawValue: string): string[] {
  return rawValue
    .replace(/^\[/, '')
    .replace(/\]$/, '')
    .split(',')
    .map((entry) => stripQuotes(entry))
    .filter(Boolean)
}

function parseFrontmatter(block: string): Frontmatter {
  const result: Frontmatter = {}
  const lines = block.split('\n')
  let index = 0
  while (index < lines.length) {
    const line = lines[index]
    if (!line.trim()) {
      index += 1
      continue
    }
    const match = /^([A-Za-z0-9_]+):\s*(.*)$/.exec(line)
    if (!match) {
      index += 1
      continue
    }
    const key = match[1]
    const rawValue = match[2].trim()
    if (key === 'modelSettings') {
      const { rawSettings, nextIndex } = parseModelSettingsBlock(lines, index, rawValue)
      const validated = validateAgentMarkdownModelSettings(rawSettings)
      if (validated) result.modelSettings = validated
      index = nextIndex
      continue
    }
    if (isListKey(key)) {
      if (rawValue.startsWith('[')) {
        result[key] = parseInlineList(rawValue)
        index += 1
        continue
      }
      // Block list: subsequent `- item` lines.
      const items: string[] = []
      index += 1
      while (index < lines.length && /^\s*-\s+/.test(lines[index])) {
        items.push(stripQuotes(lines[index].replace(/^\s*-\s+/, '')))
        index += 1
      }
      result[key] = items.filter(Boolean)
      continue
    }
    if (key === 'maxSteps') {
      const parsed = Number.parseInt(stripQuotes(rawValue), 10)
      if (!Number.isNaN(parsed)) result.maxSteps = parsed
      index += 1
      continue
    }
    if (key === 'files') {
      result.filesEnabled = TRUTHY_TOKENS.has(stripQuotes(rawValue).toLowerCase())
      index += 1
      continue
    }
    if (key === 'filesBash') {
      result.filesBash = TRUTHY_TOKENS.has(stripQuotes(rawValue).toLowerCase())
      index += 1
      continue
    }
    if (key === 'id' || key === 'label' || key === 'description' || key === 'provider' || key === 'model') {
      result[key] = stripQuotes(rawValue)
    }
    index += 1
  }
  return result
}

export function parseAgentMarkdown(raw: string): AgentMarkdown | null {
  const match = FRONTMATTER_RE.exec(raw)
  if (!match) return null
  const [, frontmatterBlock, body] = match
  const meta = parseFrontmatter(frontmatterBlock)
  if (!meta.id || !meta.label || !meta.description) return null
  assertNotReservedCustomAgentId(meta.id)
  return {
    id: meta.id,
    label: meta.label,
    description: meta.description,
    provider: meta.provider,
    model: meta.model,
    ...(meta.modelSettings ? { modelSettings: meta.modelSettings } : {}),
    tools: meta.tools ?? [],
    skills: meta.skills ?? [],
    subAgents: meta.subAgents ?? [],
    requiredFeatures: meta.requiredFeatures ?? [],
    acceptedMediaTypes: meta.acceptedMediaTypes ?? [],
    maxSteps: meta.maxSteps,
    files: meta.filesEnabled
      ? { enabled: true, inputs: true, outputs: true, bash: meta.filesBash ?? false }
      : undefined,
    instructions: body.trim(),
  }
}
