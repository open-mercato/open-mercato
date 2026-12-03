import {
  AI_CITATIONS_COMPONENT_ID,
  type AiCitationRef,
  type AiCitationsPartPayload,
} from './registry'

function readOptionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function readCitation(value: unknown): AiCitationRef | null {
  if (!value || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  const kind = readOptionalString(record.kind)
  const ref = readOptionalString(record.ref)
  if (!kind || !ref) return null
  const citation: AiCitationRef = { kind, ref }
  const label = readOptionalString(record.label)
  if (label) citation.label = label
  const version = readOptionalString(record.version)
  if (version) citation.version = version
  const quote = readOptionalString(record.quote)
  if (quote) citation.quote = quote
  const locator = readOptionalString(record.locator)
  if (locator) citation.locator = locator
  const href = readOptionalString(record.href)
  if (href) citation.href = href
  if (Array.isArray(record.steps)) {
    const steps = record.steps.filter((step): step is string => typeof step === 'string')
    if (steps.length > 0) citation.steps = steps
  }
  return citation
}

function citationKey(citation: AiCitationRef): string {
  return JSON.stringify([citation.kind, citation.ref, citation.locator ?? null])
}

function readCitationList(source: unknown): AiCitationRef[] {
  if (!Array.isArray(source)) return []
  const citations: AiCitationRef[] = []
  const seen = new Set<string>()
  for (const candidate of source) {
    const citation = readCitation(candidate)
    if (!citation) continue
    const key = citationKey(citation)
    if (seen.has(key)) continue
    seen.add(key)
    citations.push(citation)
  }
  return citations
}

function readCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined
}

export function readCitationsPayload(payload: unknown): AiCitationsPartPayload {
  if (!payload || typeof payload !== 'object') return { citations: [] }
  const record = payload as Record<string, unknown>
  const result: AiCitationsPartPayload = { citations: readCitationList(record.citations) }
  if (Array.isArray(record.read)) {
    result.read = readCitationList(record.read)
    const readTotal = readCount(record.readTotal)
    if (readTotal !== undefined) result.readTotal = Math.max(readTotal, result.read.length)
  }
  const title = typeof record.title === 'string' ? record.title.trim() : ''
  if (title) result.title = title
  return result
}

export function isTurnCitationsPayload(payload: unknown): boolean {
  return (
    !!payload &&
    typeof payload === 'object' &&
    Array.isArray((payload as Record<string, unknown>).read)
  )
}

export interface MergeableAiUiPart {
  componentId: string
  payload?: unknown
}

function mergeTurnPayloads(
  turnPayloads: AiCitationsPartPayload[],
  legacyPayloads: AiCitationsPartPayload[],
): AiCitationsPartPayload {
  const citations: AiCitationRef[] = []
  const read: AiCitationRef[] = []
  const seenCitations = new Set<string>()
  const seenRead = new Set<string>()
  let readTotal = 0
  let hasReadTotal = false
  for (const payload of turnPayloads) {
    for (const citation of payload.citations) {
      const key = citationKey(citation)
      if (seenCitations.has(key)) continue
      seenCitations.add(key)
      citations.push(citation)
    }
    const entries = payload.read ?? []
    for (const citation of entries) {
      const key = citationKey(citation)
      if (seenRead.has(key)) continue
      seenRead.add(key)
      read.push(citation)
    }
    if (payload.readTotal !== undefined) hasReadTotal = true
    readTotal += payload.readTotal ?? entries.length
  }
  for (const payload of legacyPayloads) {
    for (const citation of payload.citations) {
      const key = citationKey(citation)
      if (seenRead.has(key) || seenCitations.has(key)) continue
      seenRead.add(key)
      read.push(citation)
      readTotal += 1
    }
  }
  const merged: AiCitationsPartPayload = { citations, read }
  if (hasReadTotal) merged.readTotal = Math.max(readTotal, read.length)
  return merged
}

function mergeLegacyPayloads(payloads: AiCitationsPartPayload[]): AiCitationsPartPayload {
  const title = payloads.find((payload) => payload.title)?.title
  return readCitationsPayload({
    citations: payloads.flatMap((payload) => payload.citations),
    ...(title ? { title } : {}),
  })
}

/**
 * Merges every `ai_assistant:citations` part of one assistant message into a
 * single block placed after the message's other parts. When the message
 * carries an end-of-turn part (payload with a `read` field), legacy per-tool
 * entries join the "Records read" list; otherwise they are the Sources.
 */
export function collectMessageCitations<T extends MergeableAiUiPart>(parts: readonly T[]): T[] {
  const others: T[] = []
  const citationParts: T[] = []
  for (const part of parts) {
    if (part.componentId === AI_CITATIONS_COMPONENT_ID) citationParts.push(part)
    else others.push(part)
  }
  if (citationParts.length === 0) return [...others]
  const turnParts = citationParts.filter((part) => isTurnCitationsPayload(part.payload))
  if (turnParts.length > 0) {
    const legacyParts = citationParts.filter((part) => !isTurnCitationsPayload(part.payload))
    const payload = mergeTurnPayloads(
      turnParts.map((part) => readCitationsPayload(part.payload)),
      legacyParts.map((part) => readCitationsPayload(part.payload)),
    )
    return [...others, { ...turnParts[0], payload }]
  }
  const payload = mergeLegacyPayloads(citationParts.map((part) => readCitationsPayload(part.payload)))
  return [...others, { ...citationParts[0], payload }]
}

/**
 * @deprecated Use `collectMessageCitations`, which merges every citations part
 * of a message (not only consecutive ones) and places the block after the
 * other parts. Kept as an alias for one minor version.
 */
export function mergeConsecutiveCitationParts<T extends MergeableAiUiPart>(parts: readonly T[]): T[] {
  return collectMessageCitations(parts)
}
