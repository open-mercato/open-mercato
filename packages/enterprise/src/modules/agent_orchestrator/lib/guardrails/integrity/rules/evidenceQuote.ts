import type {
  EvidenceQuoteCitableSources,
  EvidenceQuoteRule,
  EvidenceQuoteToolResultSource,
  GuardrailCheck,
} from '../../../../data/validators'
import { codepointToUtf16Offset, findQuote, graphemeLength } from '../normalize'
import {
  IntegrityPathError,
  isValidIntegrityPath,
  parseIntegrityPath,
  readAll,
  removeAllAt,
  writeAt,
  type IntegrityPathSegment,
} from '../paths'
import {
  MAX_EVIDENCE_VIOLATIONS,
  type IntegrityRuleContext,
  type IntegrityRuleOutcome,
  type IntegrityViolation,
} from '../types'

export type EvidenceQuoteViolationReason =
  | 'quote_missing'
  | 'source_missing'
  | 'too_short'
  | 'not_found'
  | 'ambiguous_source'

type ItemVerdict =
  | { kind: 'violation'; reason: EvidenceQuoteViolationReason; ambiguous?: boolean }
  | {
      kind: 'match'
      quote: { segments: IntegrityPathSegment[]; value: string }
      source: string
      start: number
      end: number
      ambiguous: boolean
      claimedStart: unknown
      claimedEnd: unknown
    }

function firstMatch(value: unknown, path: string): { value: unknown; segments: IntegrityPathSegment[] } | null {
  const [match] = readAll(value, path)
  if (!match) return null
  return { value: match.value, segments: match.concretePath ? parseIntegrityPath(match.concretePath) : [] }
}

function readValue(value: unknown, path: string): unknown {
  return firstMatch(value, path)?.value
}

function normalizeName(name: string): string {
  return name.replace(/__/g, '.')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseToolResult(result: unknown): unknown {
  if (typeof result !== 'string') return result
  const trimmed = result.trim()
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return result
  try {
    return JSON.parse(trimmed)
  } catch {
    return result
  }
}

function isNotFound(result: unknown): boolean {
  return isRecord(result) && result.found === false
}

function citableKey(value: unknown): string | null {
  if (typeof value === 'string') return value.length > 0 ? value : null
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return null
}

function resolveToolResultSources(
  ctx: IntegrityRuleContext,
  source: EvidenceQuoteToolResultSource,
  item: unknown,
): string[] {
  const expectedKey = source.match ? citableKey(readValue(item, source.match.itemPath)) : null
  if (source.match && expectedKey === null) return []

  const tools = new Set(source.tools.map(normalizeName))
  const calls = source.includeSubRuns ? [...ctx.toolCalls, ...(ctx.subRunToolCalls ?? [])] : ctx.toolCalls
  const candidates: string[] = []
  const seenMatchedTexts = source.match ? new Set<string>() : null

  for (const call of calls) {
    if (call.error || !tools.has(normalizeName(call.toolName))) continue
    const parsed = parseToolResult(call.result)
    if (isNotFound(parsed)) continue
    const records = source.items ? readAll(parsed, source.items).map((entry) => entry.value) : [parsed]
    for (const record of records) {
      if (source.match) {
        const matched = readAll(record, source.match.resultPath).some(
          ({ value }) => citableKey(value) === expectedKey,
        )
        if (!matched) continue
      }
      if (source.text) {
        for (const { value } of readAll(record, source.text)) {
          if (typeof value !== 'string') continue
          if (seenMatchedTexts) {
            if (seenMatchedTexts.has(value)) continue
            seenMatchedTexts.add(value)
          }
          candidates.push(value)
        }
      } else if (typeof record === 'string') {
        candidates.push(record)
      }
    }
  }
  return candidates
}

function resolveCitableSources(
  ctx: IntegrityRuleContext,
  source: EvidenceQuoteCitableSources,
  item: unknown,
): string[] {
  const expectedKey = source.match ? citableKey(readValue(item, source.match.itemPath)) : null
  if (source.match && expectedKey === null) return []

  const allowedKinds = source.sourceKinds ? new Set(source.sourceKinds) : null
  const candidates: string[] = []
  const seenMatchedTexts = source.match ? new Set<string>() : null

  for (const entry of ctx.citableSources ?? []) {
    if (allowedKinds && !allowedKinds.has(entry.sourceKind)) continue
    if (source.match && entry[source.match.field] !== expectedKey) continue
    if (typeof entry.text !== 'string') continue
    if (seenMatchedTexts) {
      if (seenMatchedTexts.has(entry.text)) continue
      seenMatchedTexts.add(entry.text)
    }
    candidates.push(entry.text)
  }
  return candidates
}

function resolveSources(ctx: IntegrityRuleContext, rule: EvidenceQuoteRule, item: unknown): string[] {
  if ('input' in rule.source) {
    const source = readValue(ctx.input, rule.source.input)
    return typeof source === 'string' ? [source] : []
  }
  if ('fromItem' in rule.source) {
    const inputPath = readValue(item, rule.source.fromItem)
    if (typeof inputPath !== 'string' || !isValidIntegrityPath(inputPath)) return []
    const source = readValue(ctx.input, inputPath)
    return typeof source === 'string' ? [source] : []
  }
  if ('fromToolResult' in rule.source) {
    return resolveToolResultSources(ctx, rule.source.fromToolResult, item)
  }
  return resolveCitableSources(ctx, rule.source.fromCitableSources, item)
}

function evaluateItem(ctx: IntegrityRuleContext, rule: EvidenceQuoteRule, item: unknown): ItemVerdict {
  const quoteMatch = firstMatch(item, rule.quote)
  if (!quoteMatch || typeof quoteMatch.value !== 'string') return { kind: 'violation', reason: 'quote_missing' }
  const sources = resolveSources(ctx, rule, item)
  if (sources.length === 0) return { kind: 'violation', reason: 'source_missing' }
  if (graphemeLength(quoteMatch.value.trim(), rule.locale) < rule.minChars) return { kind: 'violation', reason: 'too_short' }
  const claimedStart = rule.offsets ? readValue(item, rule.offsets.start) : undefined
  const claimedEnd = rule.offsets ? readValue(item, rule.offsets.end) : undefined
  const findOptions = {
    normalize: rule.normalize,
    caseInsensitive: rule.caseInsensitive,
    locale: rule.locale,
    offsetUnit: rule.offsetUnit,
    hintStart: typeof claimedStart === 'number' && Number.isFinite(claimedStart) ? claimedStart : undefined,
  }
  let matched: { source: string; start: number; end: number; ambiguous: boolean } | null = null
  for (const source of sources) {
    const found = findQuote(source, quoteMatch.value, findOptions)
    if (!found.found) continue
    if (matched) return { kind: 'violation', reason: 'ambiguous_source', ambiguous: true }
    matched = { source, start: found.start, end: found.end, ambiguous: found.ambiguous }
  }
  if (!matched) return { kind: 'violation', reason: 'not_found' }
  return {
    kind: 'match',
    quote: { segments: quoteMatch.segments, value: quoteMatch.value },
    source: matched.source,
    start: matched.start,
    end: matched.end,
    ambiguous: matched.ambiguous,
    claimedStart,
    claimedEnd,
  }
}

function writeRelative(output: unknown, itemSegments: IntegrityPathSegment[], relative: IntegrityPathSegment[], value: unknown): unknown {
  return writeAt(output, [...itemSegments, ...relative], value)
}

function writeOffset(output: unknown, itemSegments: IntegrityPathSegment[], path: string, value: number): unknown {
  try {
    return writeRelative(output, itemSegments, parseIntegrityPath(path), value)
  } catch (error) {
    if (error instanceof IntegrityPathError) return output
    throw error
  }
}

function canonicalSlice(rule: EvidenceQuoteRule, source: string, start: number, end: number): string {
  if (rule.offsetUnit === 'codepoint') {
    return source.slice(codepointToUtf16Offset(source, start), codepointToUtf16Offset(source, end))
  }
  return source.slice(start, end)
}

function isDroppable(concretePath: string): boolean {
  const segments = parseIntegrityPath(concretePath)
  return segments.length > 0 && segments[segments.length - 1].type === 'index'
}

/**
 * The `evidence_quote` rule: every item at `items` must quote its source (from
 * run input, an item-selected input field, successful tool results, or context
 * citable sources). Offsets are never trusted — they are recomputed and written
 * back, and a disagreement counts as a repair. When a quote matches more than
 * one distinct candidate source, the rule fails closed with `ambiguous_source`
 * rather than guessing which source it came from. `repair` cannot fix a quote
 * that is missing or ambiguous across sources, so a miss under
 * `onViolation: 'repair'` is kept and flagged exactly like `flag`. A flag is
 * recorded on the check row (`holdsAutoApproval`), which holds auto-approval.
 * Evidence is redacted: counts and item paths only, never quote or source text.
 */
export function evaluateEvidenceQuote(ctx: IntegrityRuleContext, rule: EvidenceQuoteRule): IntegrityRuleOutcome {
  const items = readAll(ctx.output, rule.items)
  const violations: IntegrityViolation[] = []
  const dropPaths: string[] = []
  let output = ctx.output
  let repaired = 0
  let ambiguous = 0

  for (const { value: item, concretePath } of items) {
    const verdict = evaluateItem(ctx, rule, item)
    if (verdict.kind === 'violation') {
      if (verdict.ambiguous) ambiguous += 1
      violations.push({ itemPath: concretePath, reason: verdict.reason })
      if (rule.onViolation === 'drop' && isDroppable(concretePath)) dropPaths.push(concretePath)
      continue
    }
    if (verdict.ambiguous) ambiguous += 1
    const itemSegments = parseIntegrityPath(concretePath)
    let itemRepaired = false
    if (rule.offsets && (verdict.claimedStart !== verdict.start || verdict.claimedEnd !== verdict.end)) {
      itemRepaired = true
      output = writeOffset(output, itemSegments, rule.offsets.start, verdict.start)
      output = writeOffset(output, itemSegments, rule.offsets.end, verdict.end)
    }
    if (rule.repairQuote) {
      const canonical = canonicalSlice(rule, verdict.source, verdict.start, verdict.end)
      if (canonical !== verdict.quote.value) {
        itemRepaired = true
        output = writeRelative(output, itemSegments, verdict.quote.segments, canonical)
      }
    }
    if (itemRepaired) repaired += 1
  }

  const blocked = violations.length > 0 && rule.onViolation === 'block'
  if (dropPaths.length > 0 && !blocked) output = removeAllAt(output, dropPaths)
  const holdsAutoApproval = !blocked && violations.length > dropPaths.length
  const result: GuardrailCheck['result'] = blocked
    ? 'block'
    : violations.length > 0 || repaired > 0
      ? 'warn'
      : 'pass'
  const check: GuardrailCheck = {
    kind: 'evidence_quote',
    result,
    guardrailSetVersion: ctx.guardrailSetVersion,
    evidence: {
      ruleId: rule.id,
      items: items.length,
      violations: violations.slice(0, MAX_EVIDENCE_VIOLATIONS),
      dropped: blocked ? 0 : dropPaths.length,
      repaired,
      ambiguous,
      ...(holdsAutoApproval ? { holdsAutoApproval: true } : {}),
    },
  }
  if (blocked) return { output: ctx.output, check, changed: false, blocked: true }
  return { output, check, changed: output !== ctx.output, blocked: false }
}
