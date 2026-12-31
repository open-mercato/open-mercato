import {
  AI_AGENT_REASONING_EFFORTS,
  aiAgentCallSettingsSchema,
  aiAgentReasoningEffortSchema,
  mergeCallSettings,
  type AiAgentCallSettings,
} from '@open-mercato/ai-assistant/modules/ai_assistant/lib/agent-call-contract'
import { z } from 'zod'
import { aggregateEvalToolMode, type EvalCaseToolOutcome, type EvalToolMode } from './toolFixtures'

const evalToolModeSchema = z.enum(['live', 'replay', 'record', 'mixed', 'unsupported_runtime'])

const caseModeCountsSchema = z.object({
  live: z.number().int().min(0),
  replay: z.number().int().min(0),
  record: z.number().int().min(0),
  mixed: z.number().int().min(0),
  unsupported_runtime: z.number().int().min(0),
})

export const evalRunToolSummarySchema = z.object({
  mode: evalToolModeSchema,
  requested: z.enum(['record', 'replay']),
  onMiss: z.enum(['error', 'live']).nullable(),
  cases: caseModeCountsSchema,
  misses: z.number().int().min(0),
  summaryFidelityCases: z.number().int().min(0),
})

export type EvalRunToolSummary = z.infer<typeof evalRunToolSummarySchema>

/**
 * Normalizes eval-run call settings to the declared keys only. Returns null when
 * nothing is set, so a run without overrides stores a null `call_settings` and
 * keeps the agent's `modelSettings` as the effective settings.
 */
export function normalizeEvalRunCallSettings(
  callSettings: AiAgentCallSettings | null | undefined,
): AiAgentCallSettings | null {
  if (!callSettings) return null
  const picked = mergeCallSettings(undefined, callSettings)
  return Object.keys(picked).length ? picked : null
}

/**
 * Reads a suite run's `call_settings` column. A malformed value yields null
 * rather than throwing: replay then falls back to the agent's own
 * `modelSettings` instead of failing every case.
 */
export function readEvalRunCallSettings(callSettings: unknown): AiAgentCallSettings | null {
  if (callSettings === null || callSettings === undefined) return null
  const parsed = aiAgentCallSettingsSchema.safeParse(callSettings)
  if (!parsed.success) return null
  return normalizeEvalRunCallSettings(parsed.data)
}

export type EvalCliCallSettingsResult =
  | { ok: true; value: AiAgentCallSettings | null }
  | { ok: false; message: string }

function parseCliNumber(raw: string): number | null {
  const value = Number(raw)
  return raw.trim() === '' || !Number.isFinite(value) ? null : value
}

/** Parses the eval CLI `--temperature`/`--seed`/`--max-output-tokens`/`--reasoning-effort` flags into eval-run call settings. */
export function parseEvalCliCallSettings(args: {
  temperature?: string
  seed?: string
  maxOutputTokens?: string
  reasoningEffort?: string
}): EvalCliCallSettingsResult {
  const settings: AiAgentCallSettings = {}
  if (args.temperature !== undefined) {
    const temperature = parseCliNumber(args.temperature)
    if (temperature === null || temperature < 0) {
      return { ok: false, message: '--temperature must be a number greater than or equal to 0' }
    }
    settings.temperature = temperature
  }
  if (args.seed !== undefined) {
    const seed = parseCliNumber(args.seed)
    if (seed === null || !Number.isInteger(seed)) {
      return { ok: false, message: '--seed must be an integer' }
    }
    settings.seed = seed
  }
  if (args.maxOutputTokens !== undefined) {
    const maxOutputTokens = parseCliNumber(args.maxOutputTokens)
    if (maxOutputTokens === null || !Number.isInteger(maxOutputTokens) || maxOutputTokens < 1) {
      return { ok: false, message: '--max-output-tokens must be a positive integer' }
    }
    settings.maxOutputTokens = maxOutputTokens
  }
  if (args.reasoningEffort !== undefined) {
    const parsedEffort = aiAgentReasoningEffortSchema.safeParse(args.reasoningEffort.trim())
    if (!parsedEffort.success) {
      return {
        ok: false,
        message: `--reasoning-effort must be one of: ${AI_AGENT_REASONING_EFFORTS.join(', ')}`,
      }
    }
    settings.reasoningEffort = parsedEffort.data
  }
  const parsed = aiAgentCallSettingsSchema.safeParse(settings)
  if (!parsed.success) return { ok: false, message: '--temperature/--seed/--max-output-tokens/--reasoning-effort are invalid' }
  return { ok: true, value: normalizeEvalRunCallSettings(parsed.data) }
}

/**
 * The operator the CLI gate records when started without `--user`. Only this
 * exact value makes an eval replay run its cases as the agent's principal; every
 * other operator (a user, an API key) keeps its own identity.
 */
export const EVAL_CLI_SENTINEL_OPERATOR = 'ci'

const evalOperatorUserIdSchema = z.string().uuid()

function isEvalOperatorUserId(userId: string): boolean {
  return evalOperatorUserIdSchema.safeParse(userId).success
}

export type EvalCliOperatorResult = { ok: true; value: string | null } | { ok: false; message: string }

/** Parses the eval CLI `--user` flag (falling back to `OM_EVAL_USER_ID`) into the operator user id. */
export function parseEvalCliOperator(flag: string | undefined, envValue: string | undefined): EvalCliOperatorResult {
  const raw = flag ?? (envValue && envValue.trim() !== '' ? envValue : undefined)
  if (raw === undefined) return { ok: true, value: null }
  const trimmed = raw.trim()
  if (!isEvalOperatorUserId(trimmed)) {
    return { ok: false, message: '--user (or OM_EVAL_USER_ID) must be a user id (UUID)' }
  }
  return { ok: true, value: trimmed }
}

/**
 * Builds the `tool_summary` a record/replay suite run stores: the
 * requested mode, the effective suite mode (`mixed` when any case fell back to
 * live tools) and per-mode case counts. Only counts, never tool names or args.
 */
export function buildEvalRunToolSummary(
  requested: { mode: 'record' | 'replay'; onMiss?: 'error' | 'live' },
  outcomes: ReadonlyArray<EvalCaseToolOutcome>,
): EvalRunToolSummary {
  const cases: EvalRunToolSummary['cases'] = { live: 0, replay: 0, record: 0, mixed: 0, unsupported_runtime: 0 }
  for (const outcome of outcomes) cases[outcome.mode] += 1
  return {
    mode: aggregateEvalToolMode(outcomes.map((outcome) => outcome.mode)),
    requested: requested.mode,
    onMiss: requested.mode === 'replay' ? requested.onMiss ?? 'error' : null,
    cases,
    misses: outcomes.reduce((sum, outcome) => sum + outcome.misses, 0),
    summaryFidelityCases: outcomes.filter((outcome) => outcome.summaryFidelity).length,
  }
}

/** Reads a suite run's `tool_summary` column; a malformed value reads as none. */
export function readEvalRunToolSummary(toolSummary: unknown): EvalRunToolSummary | null {
  const parsed = evalRunToolSummarySchema.safeParse(toolSummary)
  return parsed.success ? parsed.data : null
}

/** The suite run's tool mode for the report; runs without record/replay are `live`. */
export function readEvalRunToolMode(toolSummary: unknown): EvalToolMode {
  return readEvalRunToolSummary(toolSummary)?.mode ?? 'live'
}

/** The suite run's model mode for the report: `scripted` only when every case replayed a model fixture. */
export function readEvalRunModelMode(modelMode: unknown): 'live' | 'scripted' {
  return modelMode === 'scripted' ? 'scripted' : 'live'
}
