import type { StatusMap } from '@open-mercato/ui/primitives/status-badge'
import { formatTimeShort } from '../../../../components/types'
import { shortCaseId, subjectRefOf } from '../../../../components/subjectRef'
import { summarizeProposalActions } from '../../../../components/proposalFactsData'

export type Autonomy = 'auto' | 'review' | 'gated'
export type Health = 'good' | 'watch' | 'poor' | 'new'
export type Outcome = 'overridden' | 'applied' | 'pending' | 'failed' | 'completed'
export type WorkspaceTab = 'overview' | 'activity' | 'evaluation' | 'configuration' | 'files' | 'tokens'

export type RunRow = {
  id: string
  claim: string
  decision: string
  confidence: number | null
  outcome: Outcome
  when: string | null
  durationMs: number | null
  tokens: number | null
  inputTokens: number | null
  outputTokens: number | null
  /** The agent's headline answer, read from its output (e.g. a proposed status). */
  result: string | null
  /** A one-line explanation from the output (rationale or summary), when present. */
  resultDetail: string | null
  evalPassed: boolean | null
}

export type AgentMetrics = {
  overrideRate: number | null
  pending: number
  status: Health
  lastActive: string
  runCount: number
  errorCount: number
  recent: RunRow[]
}

export const statusVariant: StatusMap<Health> = { good: 'success', watch: 'warning', poor: 'error', new: 'neutral' }
export const outcomeVariant: Record<Outcome, 'success' | 'error' | 'neutral'> = {
  applied: 'success',
  overridden: 'error',
  failed: 'error',
  pending: 'neutral',
  completed: 'success',
}

const DISPOSED = ['approved', 'edited', 'rejected', 'auto_approved']
const OVERRIDDEN = ['edited', 'rejected']

export function titleCase(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1)
}

export function autonomyHintFallback(autonomy: Autonomy): string {
  if (autonomy === 'auto') return 'Runs autonomously and applies its output without human review.'
  if (autonomy === 'gated') return 'Every action is gated behind an explicit human approval.'
  return 'A human reviews every output before it is applied.'
}

function asString(value: unknown): string | null {
  return typeof value === 'string' ? value : null
}
function asNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value)
  return null
}
function asObject(value: unknown): Record<string, unknown> | null {
  if (typeof value === 'string' && value.trimStart().startsWith('{')) {
    try {
      return asObject(JSON.parse(value))
    } catch {
      return null
    }
  }
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null
}
function asBoolean(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null
}

const RESULT_HEADLINE_KEYS = ['proposedStatus', 'status', 'decision', 'verdict', 'outcome', 'label', 'title', 'titleEn', 'titlePl']
const RESULT_DETAIL_KEYS = ['rationale', 'summary', 'summaryEn', 'summaryPl', 'reason', 'explanation']

/** The headline and a one-line explanation of a run's output, read from its common fields. */
export function resultOf(output: unknown): { result: string | null; resultDetail: string | null; outputConfidence: number | null } {
  const outer = asObject(output)
  const proposal = asObject(outer?.proposal)
  if (proposal) return proposalResultOf(proposal)
  const data = asObject(outer?.data) ?? outer
  if (!data) return { result: null, resultDetail: null, outputConfidence: null }
  const pick = (keys: readonly string[]) => {
    for (const key of keys) {
      const value = data[key]
      if (typeof value === 'string' && value.trim()) return value.trim()
    }
    return null
  }
  return { result: pick(RESULT_HEADLINE_KEYS), resultDetail: pick(RESULT_DETAIL_KEYS), outputConfidence: asNumber(data.confidence) }
}

function proposalResultOf(proposal: Record<string, unknown>): { result: string | null; resultDetail: string | null; outputConfidence: number | null } {
  const options = Array.isArray(proposal.options) ? proposal.options : []
  const lead = asObject(options[0])
  const actions = Array.isArray(lead?.actions) ? lead.actions : []
  const actionNames = actions
    .map((action) => asObject(action)?.type)
    .filter((type): type is string => typeof type === 'string' && type.length > 0)
    .map((type) => type.split('.').slice(1).join('.') || type)
  const rationale = [proposal.rationale, lead?.rationale].find((value): value is string => typeof value === 'string' && value.trim().length > 0)
  return {
    result: actionNames.length > 0 ? actionNames.join(' · ') : null,
    resultDetail: rationale?.trim() ?? null,
    outputConfidence: asNumber(lead?.confidence) ?? asNumber(proposal.confidence),
  }
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function subjectOf(input: Record<string, unknown> | null, runId: string): string {
  const ref = subjectRefOf(input)
  if (!ref) return shortCaseId(runId)
  return UUID_PATTERN.test(ref) ? shortCaseId(ref) : ref
}
function fieldOf(item: Record<string, unknown>, ...keys: string[]): string {
  for (const key of keys) {
    const v = asString(item[key])
    if (v) return v
  }
  return ''
}

/**
 * Joins run rows to their proposals and returns every run as a display row,
 * newest first. Shared by the header/Overview metrics and the Activity tab so
 * outcome derivation lives in exactly one place.
 */
export function buildRunRows(
  runs: Array<Record<string, unknown>>,
  proposals: Array<Record<string, unknown>>,
): RunRow[] {
  const proposalByRun = new Map<string, Record<string, unknown>>()
  for (const proposal of proposals) {
    const runId = fieldOf(proposal, 'run_id', 'runId')
    if (runId) proposalByRun.set(runId, proposal)
  }
  const sortedRuns = [...runs].sort(
    (a, b) =>
      Date.parse(fieldOf(b, 'created_at', 'createdAt') || '') - Date.parse(fieldOf(a, 'created_at', 'createdAt') || ''),
  )
  return sortedRuns.map((run) => {
    const runId = fieldOf(run, 'id')
    const input = asObject(run.input)
    const proposal = proposalByRun.get(runId)
    const payload = proposal ? asObject(proposal.payload) : null
    const disposition = proposal ? fieldOf(proposal, 'disposition') || 'pending' : 'pending'
    let outcome: Outcome = 'pending'
    if (run.status === 'error') outcome = 'failed'
    else if (!proposal) outcome = run.status === 'ok' ? 'completed' : 'pending'
    else if (OVERRIDDEN.includes(disposition)) outcome = 'overridden'
    else if (disposition === 'approved' || disposition === 'auto_approved') outcome = 'applied'
    const { result, resultDetail, outputConfidence } = resultOf(run.output)
    const inputTokens = asNumber(run.input_tokens ?? run.inputTokens)
    const outputTokens = asNumber(run.output_tokens ?? run.outputTokens)
    return {
      id: runId,
      claim: subjectOf(input, runId),
      decision:
        (proposal && summarizeProposalActions(proposal.payload)?.typeLabel) ||
        (payload && fieldOf(payload, 'decision', 'action', 'label')) ||
        fieldOf(run, 'result_kind', 'resultKind') ||
        '—',
      confidence: (proposal ? asNumber(proposal.confidence) : null) ?? asNumber(run.confidence) ?? outputConfidence,
      outcome,
      when: fieldOf(run, 'created_at', 'createdAt') || null,
      durationMs: asNumber(run.latency_ms ?? run.latencyMs),
      tokens: inputTokens == null && outputTokens == null ? null : (inputTokens ?? 0) + (outputTokens ?? 0),
      inputTokens,
      outputTokens,
      result,
      resultDetail,
      evalPassed: asBoolean(run.eval_passed ?? run.evalPassed),
    }
  })
}

/**
 * Derives the agent's health, override rate, pending count and the six most
 * recent runs. Extracted from the pre-refactor single-scroll page so the header
 * and Overview tab share one computation.
 */
export function computeAgentMetrics(
  runs: Array<Record<string, unknown>>,
  proposals: Array<Record<string, unknown>>,
): AgentMetrics {
  let disposed = 0
  let overrides = 0
  let pending = 0
  for (const proposal of proposals) {
    const disposition = fieldOf(proposal, 'disposition') || 'pending'
    if (disposition === 'pending') pending += 1
    if (DISPOSED.includes(disposition)) disposed += 1
    if (OVERRIDDEN.includes(disposition)) overrides += 1
  }
  const overrideRate = disposed > 0 ? overrides / disposed : null
  const errorCount = runs.filter((run) => run.status === 'error').length
  const errorRate = runs.length > 0 ? errorCount / runs.length : 0
  let status: Health = 'new'
  if (runs.length > 0 || disposed > 0) {
    if ((overrideRate ?? 0) > 0.3 || errorRate > 0.2) status = 'poor'
    else if ((overrideRate ?? 0) > 0.15) status = 'watch'
    else status = 'good'
  }

  const rows = buildRunRows(runs, proposals)
  const lastActive = formatTimeShort(rows[0]?.when ?? null) ?? ''
  return { overrideRate, pending, status, lastActive, runCount: runs.length, errorCount, recent: rows.slice(0, 6) }
}

export type RuntimeTokenUsage = {
  count: number
  inputTotal: number
  outputTotal: number
  inputAvg: number
  outputAvg: number
}

function toTokenNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value)
  return null
}

/**
 * Actual token consumption across the agent's fetched runs (input/output token
 * columns the runtime records per run). Works for every runtime — unlike the
 * baked construction-file estimate, which only file-defined (OpenCode) agents
 * carry. Returns null when no run reported tokens.
 */
export function computeRuntimeTokens(runs: Array<Record<string, unknown>>): RuntimeTokenUsage | null {
  let inputTotal = 0
  let outputTotal = 0
  let count = 0
  for (const run of runs) {
    const input = toTokenNumber(run.input_tokens ?? run.inputTokens)
    const output = toTokenNumber(run.output_tokens ?? run.outputTokens)
    if (input == null && output == null) continue
    inputTotal += input ?? 0
    outputTotal += output ?? 0
    count += 1
  }
  if (count === 0) return null
  return { count, inputTotal, outputTotal, inputAvg: Math.round(inputTotal / count), outputAvg: Math.round(outputTotal / count) }
}

/**
 * Buckets runs into per-day counts for the Overview sparkline (oldest→newest).
 * Locale-neutral: uses day-resolution epoch buckets, not formatted dates.
 */
export function runVolumeByDay(runs: Array<Record<string, unknown>>, days: number, nowMs: number): number[] {
  const buckets = new Array<number>(days).fill(0)
  const dayMs = 86_400_000
  const todayStart = Math.floor(nowMs / dayMs)
  for (const run of runs) {
    const iso = fieldOf(run, 'created_at', 'createdAt')
    const parsed = iso ? Date.parse(iso) : NaN
    if (!Number.isFinite(parsed)) continue
    const dayIndex = Math.floor(parsed / dayMs)
    const offset = todayStart - dayIndex
    if (offset >= 0 && offset < days) buckets[days - 1 - offset] += 1
  }
  return buckets
}
