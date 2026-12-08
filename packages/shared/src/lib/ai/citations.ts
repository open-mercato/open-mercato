import { z } from 'zod'
import { createLogger } from '../logger'

const logger = createLogger('ai_assistant').child({ component: 'citations' })

export const AI_CITATIONS_COMPONENT_ID = 'ai_assistant:citations'
export const AI_CITATIONS_MAX_PER_CALL = 20
export const AI_CITATION_CANDIDATES_MAX_PER_CALL = 100

function hasControlOrWhitespace(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code <= 0x20 || (code >= 0x7f && code <= 0x9f)) return true
  }
  return /[\s\u200b-\u200f\u2028-\u202e\u2060-\u2064\ufeff]/.test(value)
}

export function isSafeHref(value: unknown): boolean {
  if (typeof value !== 'string' || value.length === 0) return false
  if (hasControlOrWhitespace(value)) return false
  if (value.includes('\\')) return false
  if (value.startsWith('/')) return !value.startsWith('//')
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    return false
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
  if (!parsed.hostname) return false
  return value.toLowerCase().startsWith(`${parsed.protocol}//`)
}

export const aiCitationSchema = z.object({
  kind: z.string().regex(/^[a-z0-9_.:-]{1,64}$/),
  ref: z.string().min(1).max(512),
  label: z.string().max(200).optional(),
  version: z.string().max(64).optional(),
  quote: z.string().max(1000).optional(),
  locator: z.string().max(200).optional(),
  href: z.string().max(2048).refine(isSafeHref, { message: 'Unsafe citation href' }).optional(),
  steps: z.array(z.string().max(64)).max(20).optional(),
})

export type AiCitation = z.infer<typeof aiCitationSchema>

export const aiCitationCandidateSchema = aiCitationSchema.extend({
  aliases: z.array(z.string().min(1).max(200)).max(5).optional(),
})

export type AiCitationCandidate = z.infer<typeof aiCitationCandidateSchema>

export type AiRunCitation = AiCitation & { cited?: boolean }

export interface AiCitationDeclarationResult {
  accepted: number
  rejected: string[]
}

export interface AiCitationCandidateCollector {
  register(candidates: readonly AiCitationCandidate[]): void
  declare(refs: readonly string[]): AiCitationDeclarationResult
}

export interface AiCitationsPartPayload {
  citations: AiCitation[]
  read?: AiCitation[]
  readTotal?: number
  /** @deprecated Only used by the legacy per-call emission path; the end-of-turn part renders its own headings. */
  title?: string
}

export interface EmitCitationsOptions {
  /** @deprecated Ignored when the tool context carries a citation candidate collector. */
  title?: string
  /**
   * Register candidates only: when the context has no candidate collector
   * (agent without `meta.cite_sources`, MCP, `/tools/execute`), emit nothing
   * instead of the legacy per-call Sources part. Use for tools that newly
   * offer records, so opted-out agents do not list every record they read.
   */
  candidatesOnly?: boolean
}

export interface ToRecordCitationInput {
  entityId: string
  recordId: string
  label?: string | null
  href?: string | null
  aliases?: ReadonlyArray<string | null | undefined>
}

export function toRecordCitation(input: ToRecordCitationInput): AiCitationCandidate {
  const citation: AiCitationCandidate = { kind: 'record', ref: `${input.entityId}:${input.recordId}` }
  const label = typeof input.label === 'string' ? input.label.trim().slice(0, 200) : ''
  if (label) citation.label = label
  if (typeof input.href === 'string' && input.href.length <= 2048 && isSafeHref(input.href)) citation.href = input.href
  const aliases: string[] = []
  for (const alias of input.aliases ?? []) {
    if (typeof alias !== 'string') continue
    const trimmed = alias.trim()
    if (!trimmed || trimmed.length > 200 || trimmed === input.recordId || aliases.includes(trimmed)) continue
    aliases.push(trimmed)
    if (aliases.length >= 5) break
  }
  if (aliases.length > 0) citation.aliases = aliases
  return citation
}

export function citationIdentityKey(citation: Pick<AiCitation, 'kind' | 'ref' | 'locator'>): string {
  return JSON.stringify([citation.kind, citation.ref, citation.locator ?? null])
}

function normalizeWith<T extends AiCitation>(
  schema: z.ZodType<T>,
  citations: readonly unknown[],
  cap: number,
): T[] {
  const accepted: T[] = []
  const seen = new Set<string>()
  let invalid = 0
  for (const candidate of citations) {
    const parsed = schema.safeParse(candidate)
    if (!parsed.success) {
      invalid += 1
      continue
    }
    const key = citationIdentityKey(parsed.data)
    if (seen.has(key)) continue
    seen.add(key)
    accepted.push(parsed.data)
  }
  if (invalid > 0) logger.warn('Dropped invalid citations', { invalid })
  if (accepted.length > cap) {
    logger.warn('Citations capped per call', { emitted: accepted.length, cap })
    return accepted.slice(0, cap)
  }
  return accepted
}

export function normalizeCitations(citations: readonly unknown[]): AiCitation[] {
  return normalizeWith(aiCitationSchema, citations, AI_CITATIONS_MAX_PER_CALL)
}

export function normalizeCitationCandidates(citations: readonly unknown[]): AiCitationCandidate[] {
  return normalizeWith(aiCitationCandidateSchema, citations, AI_CITATION_CANDIDATES_MAX_PER_CALL)
}

function stripAliases(candidate: AiCitationCandidate): AiCitation {
  const { aliases: _aliases, ...citation } = candidate
  return citation
}

type CitationUiContext = {
  uiParts?: { enqueue(part: { componentId: string; payload: AiCitationsPartPayload }): void }
  citationCandidates?: Pick<AiCitationCandidateCollector, 'register'>
}

export function emitCitations(
  ctx: CitationUiContext | null | undefined,
  citations: readonly unknown[],
  options: EmitCitationsOptions = {},
): AiCitation[] {
  const source = Array.isArray(citations) ? citations : []
  if (ctx?.citationCandidates) {
    const candidates = normalizeCitationCandidates(source)
    if (candidates.length > 0) ctx.citationCandidates.register(candidates)
    return candidates.slice(0, AI_CITATIONS_MAX_PER_CALL).map(stripAliases)
  }
  if (options.candidatesOnly) return normalizeCitations(source)
  const accepted = normalizeCitations(source)
  if (accepted.length === 0 || !ctx?.uiParts) return accepted
  const title = typeof options.title === 'string' ? options.title.trim().slice(0, 200) : ''
  const payload: AiCitationsPartPayload = title ? { citations: accepted, title } : { citations: accepted }
  ctx.uiParts.enqueue({ componentId: AI_CITATIONS_COMPONENT_ID, payload })
  return accepted
}

export const AI_RUN_CITATIONS_MAX = 50

function readObject(value: unknown): Record<string, unknown> | null {
  if (typeof value === 'string') {
    if (!value.includes(AI_CITATIONS_COMPONENT_ID)) return null
    try {
      return readObject(JSON.parse(value))
    } catch {
      return null
    }
  }
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function readCitationParts(result: unknown): unknown[] {
  const envelope = readObject(result)
  if (!envelope) return []
  const parts: unknown[] = Array.isArray(envelope.uiParts) ? [...envelope.uiParts] : []
  if (envelope.uiPart !== undefined) parts.push(envelope.uiPart)
  const citations: unknown[] = []
  for (const part of parts) {
    const record = readObject(part)
    if (!record || record.componentId !== AI_CITATIONS_COMPONENT_ID) continue
    const payload = readObject(record.payload !== undefined ? record.payload : record.props)
    if (payload && Array.isArray(payload.citations)) citations.push(...payload.citations)
  }
  return citations
}

export function collectRunCitations(toolResults: readonly unknown[]): AiCitation[] {
  const accepted: AiCitation[] = []
  const seen = new Set<string>()
  for (const result of toolResults) {
    for (const candidate of readCitationParts(result)) {
      const parsed = aiCitationSchema.safeParse(candidate)
      if (!parsed.success) continue
      const key = citationIdentityKey(parsed.data)
      if (seen.has(key)) continue
      seen.add(key)
      if (accepted.length >= AI_RUN_CITATIONS_MAX) {
        logger.warn('Run citations capped', { cap: AI_RUN_CITATIONS_MAX })
        return accepted
      }
      accepted.push(parsed.data)
    }
  }
  return accepted
}
