import type { EntityManager } from '@mikro-orm/postgresql'
import {
  AgentCorrection,
  AgentEvalCase,
  type AgentEvalCaseSourceType,
  type CorrectionAction,
} from '../../data/entities'
import { canonicalInputKey } from '../eval/canonicalInputKey'

export type DraftEvalCaseInput = {
  tenantId: string
  organizationId: string
  sourceType: AgentEvalCaseSourceType
  /** FK id → agent_corrections or agent_runs (per sourceType); null for a manual case. */
  sourceId: string | null
  agentDefinitionId: string
  processType?: string | null
  input: unknown
  expected?: unknown | null
}

/**
 * Draft an `AgentEvalCase` (status `draft`) from a correction or a golden run.
 * Shared field-mapping for both flywheel write paths so the two sources can
 * never drift.
 */
export async function draftEvalCase(
  em: EntityManager,
  input: DraftEvalCaseInput,
): Promise<AgentEvalCase> {
  const evalCase = em.create(AgentEvalCase, {
    tenantId: input.tenantId,
    organizationId: input.organizationId,
    sourceType: input.sourceType,
    sourceId: input.sourceId,
    agentDefinitionId: input.agentDefinitionId,
    processType: input.processType ?? null,
    input: input.input,
    // Canonical-hash match key over the plaintext input (input is decrypted here;
    // encrypted at flush). Powers the online golden-match lookup in evaluateRun.
    inputKey: canonicalInputKey(input.input),
    expected: input.expected ?? null,
    status: 'draft',
  })
  em.persist(evalCase)
  await em.flush()
  return evalCase
}

export type RecordCorrectionInput = {
  tenantId: string
  organizationId: string
  proposalId: string
  agentRunId?: string | null
  workflowInstanceId?: string | null
  stepId?: string | null
  agentDefinitionId: string
  correctedByUserId: string
  action: CorrectionAction
  /** The agent's original proposal payload. */
  proposedValue: unknown
  /** Human-supplied corrected payload; null/undefined on a plain reject. */
  correctedValue?: unknown | null
  /** Mandatory, non-empty (enforced again here as a backstop to the Zod gate). */
  reason: string
  /** Run input copied into the auto-drafted eval case (the regression case input). */
  evalInput: unknown
  processType?: string | null
}

export type RecordCorrectionResult = { correctionId: string; evalCaseId: string }

/**
 * Record an append-only `AgentCorrection` and auto-draft an `AgentEvalCase`
 * (status `draft`) from it — the flywheel's write step. Both rows and their
 * link commit in one transaction, so a failed draft leaves no orphan correction
 * and the caller can retry. Pure over the EntityManager (no command bus /
 * request scope) so it is unit-testable and reusable by both the disposition
 * hook and the explicit corrections route.
 */
export async function recordCorrection(
  em: EntityManager,
  input: RecordCorrectionInput,
): Promise<RecordCorrectionResult> {
  const reason = input.reason?.trim()
  if (!reason) throw new Error('[internal] correction reason is required')

  return em.transactional(async (trx) => {
    const correction = trx.create(AgentCorrection, {
      tenantId: input.tenantId,
      organizationId: input.organizationId,
      workflowInstanceId: input.workflowInstanceId ?? null,
      stepId: input.stepId ?? null,
      agentRunId: input.agentRunId ?? null,
      proposalId: input.proposalId,
      correctedByUserId: input.correctedByUserId,
      action: input.action,
      proposedValue: input.proposedValue,
      correctedValue: input.correctedValue ?? null,
      reason,
    })
    trx.persist(correction)
    await trx.flush()

    const evalCase = await draftEvalCase(trx, {
      tenantId: input.tenantId,
      organizationId: input.organizationId,
      sourceType: 'correction',
      sourceId: correction.id,
      agentDefinitionId: input.agentDefinitionId,
      processType: input.processType ?? null,
      input: input.evalInput,
      expected: input.correctedValue ?? null,
    })

    correction.evalCaseId = evalCase.id
    await trx.flush()

    return { correctionId: correction.id, evalCaseId: evalCase.id }
  })
}
