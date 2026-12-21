/**
 * Pure, bounded diff helpers behind `GET /runs/:id/compare`: manifest,
 * request-parameter and run-metrics diffs, an LCS line diff for system prompts
 * and model response text, and JSON-path diffs for messages, tool definitions,
 * response tool calls, structured objects and final outputs. Every helper caps
 * its input and marks the result `truncated` instead of growing without bound.
 */

import {
  createMoney,
  currenciesEqual,
  multiplyMoney,
  subtractMoney,
  sumMoney,
  type Currency,
  type Money,
} from '@open-mercato/shared/lib/money'
import { GEN_AI_ATTRIBUTES, readLlmSpanMetadata, type LlmSpanMetadata } from './genAiAttributes'
import type { RunManifestView } from './runManifestView'

export type FieldDiff = { key: string; left: unknown; right: unknown }

export type TextDiffOp = 'equal' | 'added' | 'removed'
export type TextDiffLine = { op: TextDiffOp; text: string }
export type TextDiff = { changed: boolean; truncated: boolean; lines: TextDiffLine[] }

export type JsonDiffOp = 'added' | 'removed' | 'changed'
export type JsonDiffEntry = { path: string; op: JsonDiffOp; left?: unknown; right?: unknown }
export type JsonDiff = { changed: boolean; truncated: boolean; entries: JsonDiffEntry[] }

export type TextDiffLimits = { maxLines: number; maxChars: number }
export type JsonDiffLimits = { maxDepth: number; maxEntries: number; maxValueChars: number }

export const TEXT_DIFF_LIMITS: TextDiffLimits = { maxLines: 1000, maxChars: 200_000 }
export const JSON_DIFF_LIMITS: JsonDiffLimits = { maxDepth: 8, maxEntries: 200, maxValueChars: 2000 }

export type ValueTruncationMarker = { _truncated: true; originalChars: number }

function stableStringify(value: unknown): string {
  if (value === undefined) return 'undefined'
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  const record = value as Record<string, unknown>
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort((first, second) => (first < second ? -1 : first > second ? 1 : 0))
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(',')}}`
}

export function valuesEqual(left: unknown, right: unknown): boolean {
  return stableStringify(left) === stableStringify(right)
}

function compareCodeUnits(first: string, second: string): number {
  return first < second ? -1 : first > second ? 1 : 0
}

function diffRecords(left: Record<string, unknown>, right: Record<string, unknown>): FieldDiff[] {
  const keys = Array.from(new Set([...Object.keys(left), ...Object.keys(right)])).sort(compareCodeUnits)
  const diffs: FieldDiff[] = []
  for (const key of keys) {
    const leftValue = left[key] ?? null
    const rightValue = right[key] ?? null
    if (!valuesEqual(leftValue, rightValue)) diffs.push({ key, left: leftValue, right: rightValue })
  }
  return diffs
}

/** Run-level facts held on `agent_runs` columns, keyed by column name. */
export type RunFactsSource = {
  definitionHash?: string | null
  entryPoint?: string | null
  channel?: string | null
  correlationId?: string | null
  invokerKind?: string | null
  captureLevel?: string | null
}

export function runFactsRecord(run: RunFactsSource): Record<string, unknown> {
  return {
    definition_hash: run.definitionHash ?? null,
    entry_point: run.entryPoint ?? null,
    channel: run.channel ?? null,
    correlation_id: run.correlationId ?? null,
    invoker_kind: run.invokerKind ?? null,
    capture_level: run.captureLevel ?? null,
  }
}

/**
 * Changed run facts: the promoted `agent_runs` columns (keyed by column name)
 * followed by the `run.manifest` diagnostics (keyed by attribute name). A
 * missing side reads as `null`.
 */
export function diffManifests(
  left: { run: RunFactsSource; manifest: RunManifestView | null },
  right: { run: RunFactsSource; manifest: RunManifestView | null },
): FieldDiff[] {
  return diffRecords(
    { ...runFactsRecord(left.run), ...(left.manifest ?? {}) },
    { ...runFactsRecord(right.run), ...(right.manifest ?? {}) },
  )
}

/** The `gen_ai.request.*` view of an llm span's normalized metadata. */
export function requestParamsRecord(metadata: LlmSpanMetadata | null): Record<string, unknown> {
  if (!metadata) return {}
  const params = metadata.params
  const entries: Array<[string, unknown]> = [
    [GEN_AI_ATTRIBUTES.requestModel, metadata.requestModel],
    [GEN_AI_ATTRIBUTES.requestTemperature, params.temperature],
    [GEN_AI_ATTRIBUTES.requestTopP, params.topP],
    [GEN_AI_ATTRIBUTES.requestTopK, params.topK],
    [GEN_AI_ATTRIBUTES.requestMaxTokens, params.maxTokens],
    [GEN_AI_ATTRIBUTES.requestSeed, params.seed],
    [GEN_AI_ATTRIBUTES.requestStopSequences, params.stopSequences],
    [GEN_AI_ATTRIBUTES.requestPresencePenalty, params.presencePenalty],
    [GEN_AI_ATTRIBUTES.requestFrequencyPenalty, params.frequencyPenalty],
  ]
  return Object.fromEntries(entries.filter(([, value]) => value !== undefined))
}

/** Changed `gen_ai.request.*` parameters between two llm steps. */
export function diffRequestParams(left: LlmSpanMetadata | null, right: LlmSpanMetadata | null): FieldDiff[] {
  return diffRecords(requestParamsRecord(left), requestParamsRecord(right))
}

function boundLines(text: string, limits: TextDiffLimits): { lines: string[]; truncated: boolean } {
  const clipped = text.length > limits.maxChars ? text.slice(0, limits.maxChars) : text
  const lines = clipped.split('\n')
  const truncatedLines = lines.length > limits.maxLines
  return {
    lines: truncatedLines ? lines.slice(0, limits.maxLines) : lines,
    truncated: clipped.length !== text.length || truncatedLines,
  }
}

function lcsLineOps(left: string[], right: string[]): TextDiffLine[] {
  const rows = left.length + 1
  const columns = right.length + 1
  const table = new Uint32Array(rows * columns)
  for (let row = left.length - 1; row >= 0; row -= 1) {
    for (let column = right.length - 1; column >= 0; column -= 1) {
      table[row * columns + column] =
        left[row] === right[column]
          ? table[(row + 1) * columns + column + 1] + 1
          : Math.max(table[(row + 1) * columns + column], table[row * columns + column + 1])
    }
  }
  const ops: TextDiffLine[] = []
  let row = 0
  let column = 0
  while (row < left.length && column < right.length) {
    if (left[row] === right[column]) {
      ops.push({ op: 'equal', text: left[row] })
      row += 1
      column += 1
    } else if (table[(row + 1) * columns + column] >= table[row * columns + column + 1]) {
      ops.push({ op: 'removed', text: left[row] })
      row += 1
    } else {
      ops.push({ op: 'added', text: right[column] })
      column += 1
    }
  }
  for (; row < left.length; row += 1) ops.push({ op: 'removed', text: left[row] })
  for (; column < right.length; column += 1) ops.push({ op: 'added', text: right[column] })
  return ops
}

/**
 * Line diff (longest common subsequence) of two texts. Input is capped at
 * `maxChars` characters and `maxLines` lines per side; the common prefix and
 * suffix are matched before the quadratic LCS table is built.
 */
export function diffTextLines(
  left: string | null,
  right: string | null,
  limits: TextDiffLimits = TEXT_DIFF_LIMITS,
): TextDiff {
  const leftBound = left === null ? { lines: [], truncated: false } : boundLines(left, limits)
  const rightBound = right === null ? { lines: [], truncated: false } : boundLines(right, limits)
  const leftLines = leftBound.lines
  const rightLines = rightBound.lines
  let prefix = 0
  while (prefix < leftLines.length && prefix < rightLines.length && leftLines[prefix] === rightLines[prefix]) {
    prefix += 1
  }
  let suffix = 0
  while (
    suffix < leftLines.length - prefix &&
    suffix < rightLines.length - prefix &&
    leftLines[leftLines.length - 1 - suffix] === rightLines[rightLines.length - 1 - suffix]
  ) {
    suffix += 1
  }
  const middle = lcsLineOps(
    leftLines.slice(prefix, leftLines.length - suffix),
    rightLines.slice(prefix, rightLines.length - suffix),
  )
  const lines: TextDiffLine[] = [
    ...leftLines.slice(0, prefix).map((text) => ({ op: 'equal' as const, text })),
    ...middle,
    ...leftLines.slice(leftLines.length - suffix).map((text) => ({ op: 'equal' as const, text })),
  ]
  return {
    changed: lines.some((line) => line.op !== 'equal'),
    truncated: leftBound.truncated || rightBound.truncated,
    lines,
  }
}

const IDENTIFIER_PATTERN = /^[A-Za-z_$][A-Za-z0-9_$]*$/

function childPath(path: string, key: string | number): string {
  if (typeof key === 'number') return `${path}[${key}]`
  return IDENTIFIER_PATTERN.test(key) ? `${path}.${key}` : `${path}[${JSON.stringify(key)}]`
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** A value small enough to return in a diff entry, or a truncation marker. */
export function boundDiffValue(value: unknown, maxChars: number): unknown {
  if (value === undefined) return undefined
  const serialized = stableStringify(value)
  if (serialized.length <= maxChars) return value
  const marker: ValueTruncationMarker = { _truncated: true, originalChars: serialized.length }
  return marker
}

type JsonDiffState = { entries: JsonDiffEntry[]; truncated: boolean; stopped: boolean; limits: JsonDiffLimits }

function pushEntry(state: JsonDiffState, entry: JsonDiffEntry): void {
  if (state.entries.length >= state.limits.maxEntries) {
    state.truncated = true
    state.stopped = true
    return
  }
  state.entries.push({
    path: entry.path,
    op: entry.op,
    ...(entry.left !== undefined ? { left: boundDiffValue(entry.left, state.limits.maxValueChars) } : {}),
    ...(entry.right !== undefined ? { right: boundDiffValue(entry.right, state.limits.maxValueChars) } : {}),
  })
}

function walkJson(left: unknown, right: unknown, path: string, depth: number, state: JsonDiffState): void {
  if (state.stopped) return
  if (valuesEqual(left, right)) return
  if (left === undefined) {
    pushEntry(state, { path, op: 'added', right })
    return
  }
  if (right === undefined) {
    pushEntry(state, { path, op: 'removed', left })
    return
  }
  const bothArrays = Array.isArray(left) && Array.isArray(right)
  const bothRecords = isPlainRecord(left) && isPlainRecord(right)
  if ((!bothArrays && !bothRecords) || depth >= state.limits.maxDepth) {
    if ((bothArrays || bothRecords) && depth >= state.limits.maxDepth) state.truncated = true
    pushEntry(state, { path, op: 'changed', left, right })
    return
  }
  if (bothArrays) {
    const leftItems = left as unknown[]
    const rightItems = right as unknown[]
    const length = Math.max(leftItems.length, rightItems.length)
    for (let index = 0; index < length; index += 1) {
      walkJson(leftItems[index], rightItems[index], childPath(path, index), depth + 1, state)
      if (state.stopped) return
    }
    return
  }
  const leftRecord = left as Record<string, unknown>
  const rightRecord = right as Record<string, unknown>
  const keys = Array.from(new Set([...Object.keys(leftRecord), ...Object.keys(rightRecord)])).sort(compareCodeUnits)
  for (const key of keys) {
    walkJson(leftRecord[key], rightRecord[key], childPath(path, key), depth + 1, state)
    if (state.stopped) return
  }
}

/**
 * Structural diff of two JSON values as `$`-rooted paths (arrays aligned by
 * index). Stops descending at `maxDepth` (reporting the subtree as changed),
 * stops after `maxEntries` entries, and replaces values longer than
 * `maxValueChars` serialized characters with a truncation marker.
 */
export function diffJsonPaths(left: unknown, right: unknown, limits: JsonDiffLimits = JSON_DIFF_LIMITS): JsonDiff {
  const state: JsonDiffState = { entries: [], truncated: false, stopped: false, limits }
  walkJson(left ?? null, right ?? null, '$', 0, state)
  return { changed: state.entries.length > 0, truncated: state.truncated, entries: state.entries }
}

export type RequestContentView = { system: string | null; messages: unknown[]; tools: unknown[] }

/** The comparable parts of an `om.llm_request.v1` artifact payload, read defensively. */
export function readRequestContent(payload: unknown): RequestContentView {
  if (!isPlainRecord(payload)) return { system: null, messages: [], tools: [] }
  return {
    system: typeof payload.system === 'string' ? payload.system : null,
    messages: Array.isArray(payload.messages) ? payload.messages : [],
    tools: Array.isArray(payload.tools) ? payload.tools : [],
  }
}

export type RequestContentDiff = { systemPrompt: TextDiff; messages: JsonDiff; tools: JsonDiff }

/** System-prompt, messages and tool-definition diffs of two captured requests. */
export function diffRequestContent(
  leftPayload: unknown,
  rightPayload: unknown,
  textLimits: TextDiffLimits = TEXT_DIFF_LIMITS,
  jsonLimits: JsonDiffLimits = JSON_DIFF_LIMITS,
): RequestContentDiff {
  const left = readRequestContent(leftPayload)
  const right = readRequestContent(rightPayload)
  return {
    systemPrompt: diffTextLines(left.system, right.system, textLimits),
    messages: diffJsonPaths(left.messages, right.messages, jsonLimits),
    tools: diffJsonPaths(left.tools, right.tools, jsonLimits),
  }
}

export type ResponseToolCallView = {
  id: string | null
  name: string
  arguments: unknown
}

export type ResponseContentView = {
  finishReason: string | null
  text: string | null
  toolCalls: ResponseToolCallView[]
  hasObject: boolean
  object: unknown
}

function readToolCallPart(part: Record<string, unknown>): ResponseToolCallView {
  const id =
    typeof part.toolCallId === 'string' ? part.toolCallId : typeof part.id === 'string' ? part.id : null
  const name =
    typeof part.toolName === 'string' ? part.toolName : typeof part.name === 'string' ? part.name : ''
  const args =
    part.input !== undefined
      ? part.input
      : part.args !== undefined
        ? part.args
        : part.arguments !== undefined
          ? part.arguments
          : null
  return { id, name, arguments: args }
}

/** The comparable parts of an `om.llm_response.v1` artifact payload, read defensively. */
export function readResponseContent(payload: unknown): ResponseContentView {
  if (!isPlainRecord(payload)) {
    return { finishReason: null, text: null, toolCalls: [], hasObject: false, object: undefined }
  }
  const finishReason =
    typeof payload.finishReason === 'string' && payload.finishReason.length > 0 ? payload.finishReason : null
  const textParts: string[] = []
  const toolCalls: ResponseToolCallView[] = []
  if (typeof payload.content === 'string') {
    textParts.push(payload.content)
  } else if (Array.isArray(payload.content)) {
    for (const part of payload.content) {
      if (typeof part === 'string') {
        textParts.push(part)
        continue
      }
      if (!isPlainRecord(part)) continue
      if (part.type === 'text' && typeof part.text === 'string') {
        textParts.push(part.text)
      } else if (part.type === 'tool-call' || part.type === 'tool_call') {
        toolCalls.push(readToolCallPart(part))
      }
    }
  }
  const hasObject = Object.prototype.hasOwnProperty.call(payload, 'object') && payload.object !== undefined
  return {
    finishReason,
    text: textParts.length > 0 ? textParts.join('\n') : null,
    toolCalls,
    hasObject,
    object: hasObject ? payload.object : undefined,
  }
}

export type ResponseContentDiff = {
  text: TextDiff
  toolCalls: JsonDiff
  object?: JsonDiff
  finishReason: FieldDiff | null
}

/** Line diff for response text plus JSON-path diffs for tool calls and structured output of two captured responses. */
export function diffResponseContent(
  leftPayload: unknown,
  rightPayload: unknown,
  textLimits: TextDiffLimits = TEXT_DIFF_LIMITS,
  jsonLimits: JsonDiffLimits = JSON_DIFF_LIMITS,
): ResponseContentDiff {
  const left = readResponseContent(leftPayload)
  const right = readResponseContent(rightPayload)
  const finishReason: FieldDiff | null =
    left.finishReason !== right.finishReason
      ? { key: 'finishReason', left: left.finishReason, right: right.finishReason }
      : null
  return {
    text: diffTextLines(left.text, right.text, textLimits),
    toolCalls: diffJsonPaths(left.toolCalls, right.toolCalls, jsonLimits),
    ...(left.hasObject || right.hasObject
      ? { object: diffJsonPaths(left.object ?? null, right.object ?? null, jsonLimits) }
      : {}),
    finishReason,
  }
}

/** Structural JSON-path diff of two runs' final outputs, bounded by `JSON_DIFF_LIMITS`. */
export function diffFinalOutput(
  leftOutput: unknown,
  rightOutput: unknown,
  limits: JsonDiffLimits = JSON_DIFF_LIMITS,
): JsonDiff {
  return diffJsonPaths(leftOutput, rightOutput, limits)
}

export type GuardrailSummary = {
  pass: number
  warn: number
  block: number
  total: number
}

export type RunCompareMetrics = {
  durationMs: number | null
  inputTokens: number | null
  outputTokens: number | null
  cachedInputTokens: number | null
  reasoningTokens: number | null
  totalTokens: number | null
  cost: Money | null
  llmSteps: number
  toolCalls: number
  guardrails: GuardrailSummary
}

export type RunCompareMetricsDelta = RunCompareMetrics

export type RunMetricsComparison = {
  left: RunCompareMetrics
  right: RunCompareMetrics
  delta: RunCompareMetricsDelta
}

export type RunMetricsInput = {
  run: {
    latencyMs?: number | null
    inputTokens?: number | null
    outputTokens?: number | null
    costMinor?: number | null
    currency?: string | null
    createdAt?: Date | string | null
    completedAt?: Date | string | null
  }
  spans: ReadonlyArray<{
    kind: string
    parentSpanId?: string | null
    durationMs?: number | null
    attributes?: unknown
  }>
  llmMetadata?: ReadonlyArray<LlmSpanMetadata>
  currencies?: ReadonlyMap<string, Currency>
  toolCallCount: number
  guardrailChecks: ReadonlyArray<{ result: string }>
}

const MICROS_UNIT_SCALE = '0.000001'
const ISO_CURRENCY_CODE_PATTERN = /^[A-Z]{3}$/

function normalizeCurrencyCode(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null
  const normalized = value.trim().toUpperCase()
  return ISO_CURRENCY_CODE_PATTERN.test(normalized) ? normalized : null
}

function minorUnitScale(decimalPlaces: number): string {
  if (decimalPlaces <= 0) return '1'
  return `0.${'0'.repeat(decimalPlaces - 1)}1`
}

function microsToMoney(micros: number, currency: Currency): Money {
  return multiplyMoney(createMoney(String(micros), currency), MICROS_UNIT_SCALE)
}

function minorToMoney(minor: number, currency: Currency): Money {
  return multiplyMoney(createMoney(String(minor), currency), minorUnitScale(currency.decimalPlaces))
}

/** Distinct normalized ISO currency codes referenced by a run's cost fields and LLM steps. */
export function collectRunCostCurrencyCodes(
  run: Pick<RunMetricsInput['run'], 'currency'>,
  llmMetadata: ReadonlyArray<LlmSpanMetadata>,
): string[] {
  const codes = new Set<string>()
  const runCode = normalizeCurrencyCode(run.currency)
  if (runCode) codes.add(runCode)
  for (const meta of llmMetadata) {
    const stepCode = normalizeCurrencyCode(meta.costCurrency)
    if (stepCode) codes.add(stepCode)
  }
  return Array.from(codes)
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

export function sumOptionalNumbers(values: ReadonlyArray<number | null | undefined>): number | null {
  let sum = 0
  let count = 0
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value)) {
      sum += value
      count += 1
    }
  }
  return count > 0 ? sum : null
}

function toTimestampMs(value: Date | string | null | undefined): number | null {
  if (!value) return null
  const ms = value instanceof Date ? value.getTime() : Date.parse(value)
  return Number.isFinite(ms) ? ms : null
}

function resolveDurationMs(
  run: RunMetricsInput['run'],
  spans: RunMetricsInput['spans'],
  llmSpans: RunMetricsInput['spans'],
  llmMeta: ReadonlyArray<LlmSpanMetadata>,
): number | null {
  const recorded = finiteNumber(run.latencyMs)
  if (recorded !== null) return recorded
  const createdMs = toTimestampMs(run.createdAt)
  const completedMs = toTimestampMs(run.completedAt)
  if (createdMs !== null && completedMs !== null && completedMs >= createdMs) {
    return completedMs - createdMs
  }
  const llmDuration = sumOptionalNumbers(llmSpans.map((span, index) => llmMeta[index]?.latencyMs ?? span.durationMs))
  if (llmDuration !== null) return llmDuration
  const rootSpans = spans.filter((span) => !span.parentSpanId)
  return sumOptionalNumbers((rootSpans.length > 0 ? rootSpans : spans).map((span) => span.durationMs))
}

function summarizeGuardrails(checks: ReadonlyArray<{ result: string }>): GuardrailSummary {
  let pass = 0
  let warn = 0
  let block = 0
  for (const check of checks) {
    if (check.result === 'pass') pass += 1
    else if (check.result === 'warn') warn += 1
    else if (check.result === 'block') block += 1
  }
  return { pass, warn, block, total: pass + warn + block }
}

/**
 * Convert a run's cost inputs into a single `Money` amount only when every
 * contributing amount carries a known, matching resolved currency. Mixed or
 * unknown currencies suppress the total rather than mislabeling it.
 */
function resolveRunCost(
  run: RunMetricsInput['run'],
  llmMeta: ReadonlyArray<LlmSpanMetadata>,
  currencies?: ReadonlyMap<string, Currency>,
): Money | null {
  if (!currencies || currencies.size === 0) return null
  const contributingSteps = llmMeta
    .map((meta) => ({
      costMicros: finiteNumber(meta.costMicros),
      currencyCode: normalizeCurrencyCode(meta.costCurrency),
    }))
    .filter((entry): entry is { costMicros: number; currencyCode: string | null } => entry.costMicros !== null)

  if (contributingSteps.length > 0) {
    let commonCurrency: Currency | null = null
    const stepAmounts: Money[] = []
    for (const step of contributingSteps) {
      const currency = step.currencyCode ? (currencies.get(step.currencyCode) ?? null) : null
      if (!currency) return null
      if (commonCurrency && !currenciesEqual(commonCurrency, currency)) return null
      commonCurrency = currency
      stepAmounts.push(microsToMoney(step.costMicros, currency))
    }
    return commonCurrency ? sumMoney(commonCurrency, stepAmounts) : null
  }

  const costMinor = finiteNumber(run.costMinor)
  if (costMinor === null) return null
  const runCurrencyCode = normalizeCurrencyCode(run.currency)
  const runCurrency = runCurrencyCode ? (currencies.get(runCurrencyCode) ?? null) : null
  if (!runCurrency) return null
  return minorToMoney(costMinor, runCurrency)
}

/** Aggregate run-level duration, token usage, cost, step/tool counts and guardrail verdicts. */
export function summarizeRunMetrics(input: RunMetricsInput): RunCompareMetrics {
  const llmSpans = input.spans.filter((span) => span.kind === 'llm')
  const llmMeta = input.llmMetadata ?? llmSpans.map((span) => readLlmSpanMetadata(span.attributes))
  const inputTokens = finiteNumber(input.run.inputTokens) ?? sumOptionalNumbers(llmMeta.map((meta) => meta.usage.inputTokens))
  const outputTokens = finiteNumber(input.run.outputTokens) ?? sumOptionalNumbers(llmMeta.map((meta) => meta.usage.outputTokens))
  const cachedInputTokens = sumOptionalNumbers(llmMeta.map((meta) => meta.usage.cachedInputTokens))
  const reasoningTokens = sumOptionalNumbers(llmMeta.map((meta) => meta.usage.reasoningTokens))
  const totalTokens =
    inputTokens !== null || outputTokens !== null ? (inputTokens ?? 0) + (outputTokens ?? 0) : null
  const cost = resolveRunCost(input.run, llmMeta, input.currencies)
  const toolSpanCount = input.spans.filter((span) => span.kind === 'tool').length
  return {
    durationMs: resolveDurationMs(input.run, input.spans, llmSpans, llmMeta),
    inputTokens,
    outputTokens,
    cachedInputTokens,
    reasoningTokens,
    totalTokens,
    cost,
    llmSteps: llmSpans.length,
    toolCalls: input.toolCallCount > 0 ? input.toolCallCount : toolSpanCount,
    guardrails: summarizeGuardrails(input.guardrailChecks),
  }
}

function subtractNullable(left: number | null, right: number | null): number | null {
  return left !== null && right !== null ? left - right : null
}

/** Compute left-minus-right metric deltas (`null` when a side is missing or currencies are not comparable). */
export function diffRunMetrics(left: RunCompareMetrics, right: RunCompareMetrics): RunCompareMetricsDelta {
  const cost =
    left.cost !== null && right.cost !== null && currenciesEqual(left.cost.currency, right.cost.currency)
      ? subtractMoney(left.cost, right.cost)
      : null
  return {
    durationMs: subtractNullable(left.durationMs, right.durationMs),
    inputTokens: subtractNullable(left.inputTokens, right.inputTokens),
    outputTokens: subtractNullable(left.outputTokens, right.outputTokens),
    cachedInputTokens: subtractNullable(left.cachedInputTokens, right.cachedInputTokens),
    reasoningTokens: subtractNullable(left.reasoningTokens, right.reasoningTokens),
    totalTokens: subtractNullable(left.totalTokens, right.totalTokens),
    cost,
    llmSteps: left.llmSteps - right.llmSteps,
    toolCalls: left.toolCalls - right.toolCalls,
    guardrails: {
      pass: left.guardrails.pass - right.guardrails.pass,
      warn: left.guardrails.warn - right.guardrails.warn,
      block: left.guardrails.block - right.guardrails.block,
      total: left.guardrails.total - right.guardrails.total,
    },
  }
}
