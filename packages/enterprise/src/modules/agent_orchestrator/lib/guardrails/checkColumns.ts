import type { GuardrailCheck } from '../../data/validators'

/**
 * The first-class attributes of a guardrail check, persisted as typed
 * `agent_guardrail_checks` columns. Rules keep producing them inside the
 * in-memory `evidence`; `splitGuardrailCheckColumns` lifts them out so the
 * stored `evidence` keeps only rule-specific pointers, counts and reason codes.
 */
export type GuardrailCheckColumns = {
  ruleId: string | null
  outcome: string | null
  holdsAutoApproval: boolean
  droppedCount: number | null
  repairedCount: number | null
  shadow: boolean
}

const PROMOTED_EVIDENCE_KEYS = ['ruleId', 'outcome', 'holdsAutoApproval', 'dropped', 'repaired', 'shadow'] as const

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

function count(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : null
}

export function splitGuardrailCheckColumns(
  check: Pick<GuardrailCheck, 'evidence'>,
): { columns: GuardrailCheckColumns; evidence: Record<string, unknown> | null } {
  const source = (check.evidence ?? null) as Record<string, unknown> | null
  const columns: GuardrailCheckColumns = {
    ruleId: nonEmptyString(source?.ruleId),
    outcome: nonEmptyString(source?.outcome),
    holdsAutoApproval: source?.holdsAutoApproval === true,
    droppedCount: count(source?.dropped),
    repairedCount: count(source?.repaired),
    shadow: source?.shadow === true,
  }
  if (!source) return { columns, evidence: null }
  const residual: Record<string, unknown> = { ...source }
  for (const key of PROMOTED_EVIDENCE_KEYS) delete residual[key]
  return { columns, evidence: Object.keys(residual).length > 0 ? residual : null }
}
