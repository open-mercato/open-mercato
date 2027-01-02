/**
 * Deferred INVOKE_AGENT completion.
 *
 * An agent hosted by an external runtime answers the worker's bridge call with
 * `pending` and reports its final outcome minutes later. The orchestrator hands
 * that outcome to this service (DI `workflowDeferredAgentCompletion`), which
 * claims the parked step attempt in a short transaction and then applies the
 * outcome through the same tail the worker uses, so `outputMapping`, outcome
 * routing, the error and guardrail handles and fail-stop behave exactly as for
 * a synchronous run.
 */

import type { EntityManager } from '@mikro-orm/core'
import type { EntityManager as PostgreSqlEntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { StepInstance, WorkflowInstance } from '../data/entities'
import type { StepInstanceStatus } from '../data/entities'
import type { WorkflowActivityJobInvokeAgent } from './activity-queue-types'
import {
  applyInvokeAgentOutcome,
  type InvokeAgentOutcomeOrError,
} from './activity-worker-handler'
import {
  readDeferredEnvelope,
  removeEnvelope,
  restoreEnvelope,
  type DeferredInvokeAgentEnvelope,
} from './invoke-agent-deferred-envelope'
import { reportErrorSafely } from './report-error-safely'

const logger = createLogger('workflows').child({ component: 'invoke-agent-deferred-completion' })

export const WORKFLOW_DEFERRED_AGENT_COMPLETION_DI_KEY = 'workflowDeferredAgentCompletion'

export type DeferredInvokeAgentResult =
  | { kind: 'research'; data: unknown }
  | { kind: 'auto_approved'; proposalId: string; payload: unknown }
  | { kind: 'none_proposed'; proposalId: string; payload: unknown }
  | { kind: 'artifact'; artifacts: unknown[]; summary?: string }
  | { kind: 'user_task'; proposalId: string }
  | { kind: 'guardrail_blocked'; evidenceRef: Record<string, unknown> }
  | { kind: 'error'; code: string; message?: string }

export type DeferredInvokeAgentCompletionInput = {
  tenantId: string
  organizationId: string
  workflowInstanceId: string
  invocationId: string
  runId: string
  result: DeferredInvokeAgentResult
}

export type DeferredInvokeAgentCompletionStatus = 'resumed' | 'parked' | 'failed' | 'ignored'

export type WorkflowDeferredAgentCompletion = {
  complete(input: DeferredInvokeAgentCompletionInput): Promise<{ status: DeferredInvokeAgentCompletionStatus }>
}

const RESOLVED_STEP_ATTEMPT_STATUSES: ReadonlySet<StepInstanceStatus> = new Set<StepInstanceStatus>([
  'COMPLETED',
  'FAILED',
  'SKIPPED',
  'CANCELLED',
])

type ClaimRejection =
  | 'instance_not_found'
  | 'instance_not_paused'
  | 'attempt_not_found'
  | 'attempt_resolved'
  | 'not_current_step'
  | 'attempt_superseded'
  | 'envelope_missing'
  | 'run_id_mismatch'
  | 'scope_mismatch'
  | 'claimed_concurrently'

type ClaimResult =
  | { claimed: true; envelope: DeferredInvokeAgentEnvelope }
  | { claimed: false; reason: ClaimRejection }

type TransactionalEntityManager = EntityManager & {
  fork?: () => EntityManager
}

function forkEntityManager(em: EntityManager): EntityManager {
  const scoped = em as TransactionalEntityManager
  return typeof scoped.fork === 'function' ? scoped.fork() : em
}

async function claimDeferredAttempt(
  em: EntityManager,
  input: DeferredInvokeAgentCompletionInput,
): Promise<ClaimResult> {
  return em.transactional(async (trx): Promise<ClaimResult> => {
    const instance = await findOneWithDecryption(
      trx as PostgreSqlEntityManager,
      WorkflowInstance,
      {
        id: input.workflowInstanceId,
        tenantId: input.tenantId,
        organizationId: input.organizationId,
      },
      undefined,
      { tenantId: input.tenantId, organizationId: input.organizationId },
    )
    if (!instance) return { claimed: false, reason: 'instance_not_found' }
    if (instance.status !== 'PAUSED' && instance.status !== 'FORKED') return { claimed: false, reason: 'instance_not_paused' }

    const attempt = await trx.findOne(StepInstance, {
      id: input.invocationId,
      workflowInstanceId: input.workflowInstanceId,
      tenantId: input.tenantId,
      organizationId: input.organizationId,
    })
    if (!attempt) return { claimed: false, reason: 'attempt_not_found' }
    if (RESOLVED_STEP_ATTEMPT_STATUSES.has(attempt.status)) return { claimed: false, reason: 'attempt_resolved' }
    if (instance.status === 'FORKED') {
      const { isAgentBranchParked } = await import('./parallel-handler')
      if (!(await isAgentBranchParked(trx, instance, attempt))) return { claimed: false, reason: 'not_current_step' }
    } else if (instance.currentStepId !== attempt.stepId) {
      return { claimed: false, reason: 'not_current_step' }
    }
    if (attempt.createdAt) {
      const newerAttempt = await trx.findOne(StepInstance, {
        workflowInstanceId: input.workflowInstanceId,
        stepId: attempt.stepId,
        tenantId: input.tenantId,
        organizationId: input.organizationId,
        ...(attempt.branchInstanceId ? { branchInstanceId: attempt.branchInstanceId } : {}),
        id: { $ne: attempt.id },
        createdAt: { $gt: attempt.createdAt },
      })
      if (newerAttempt) return { claimed: false, reason: 'attempt_superseded' }
    }

    const envelope = readDeferredEnvelope(attempt.outputData)
    if (!envelope) return { claimed: false, reason: 'envelope_missing' }
    if (envelope.runId !== undefined && envelope.runId !== input.runId) {
      return { claimed: false, reason: 'run_id_mismatch' }
    }
    if (
      envelope.job.stepInstanceId !== input.invocationId ||
      envelope.job.workflowInstanceId !== input.workflowInstanceId ||
      envelope.job.tenantId !== input.tenantId ||
      envelope.job.organizationId !== input.organizationId
    ) {
      return { claimed: false, reason: 'scope_mismatch' }
    }

    const removed = await removeEnvelope(
      trx,
      { stepInstanceId: input.invocationId, tenantId: input.tenantId, organizationId: input.organizationId },
      { runId: input.runId, inTransaction: true },
    )
    if (!removed) return { claimed: false, reason: 'claimed_concurrently' }
    return { claimed: true, envelope }
  })
}

const RESERVED_ERROR_KEYS = new Set(['message', 'stack', 'name', 'code', 'cause'])

function omitReservedErrorKeys(evidenceRef: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(evidenceRef).filter(([key]) => !RESERVED_ERROR_KEYS.has(key)))
}

function buildCodedError(code: string, message: string | undefined, extra: Record<string, unknown> = {}): Error {
  return Object.assign(new Error(message && message.length > 0 ? message : code), extra, { code })
}

export function toInvokeAgentOutcomeOrError(result: DeferredInvokeAgentResult): InvokeAgentOutcomeOrError {
  switch (result.kind) {
    case 'research':
      return { ok: true, outcome: { kind: 'research', data: result.data } }
    case 'auto_approved':
      return { ok: true, outcome: { kind: 'auto_approved', proposalId: result.proposalId, payload: result.payload } }
    case 'none_proposed':
      return { ok: true, outcome: { kind: 'none_proposed', proposalId: result.proposalId, payload: result.payload } }
    case 'artifact':
      return {
        ok: true,
        outcome: {
          kind: 'artifact',
          artifacts: result.artifacts,
          ...(result.summary !== undefined ? { summary: result.summary } : {}),
        },
      }
    case 'user_task':
      return { ok: true, outcome: { kind: 'user_task', proposalId: result.proposalId } }
    case 'guardrail_blocked':
      return {
        ok: false,
        error: buildCodedError('agent_guardrail_blocked', undefined, {
          ...omitReservedErrorKeys(result.evidenceRef),
          guardrailBlocked: true,
        }),
      }
    case 'error':
      return { ok: false, error: buildCodedError(result.code, result.message) }
  }
}

async function restoreClaimedEnvelope(
  em: EntityManager,
  input: DeferredInvokeAgentCompletionInput,
  envelope: DeferredInvokeAgentEnvelope,
): Promise<boolean> {
  try {
    return await restoreEnvelope(
      em,
      { stepInstanceId: input.invocationId, tenantId: input.tenantId, organizationId: input.organizationId },
      { ...envelope, state: 'pending', runId: input.runId },
    )
  } catch (restoreError: unknown) {
    logger.error('deferred invoke_agent envelope could not be restored after a failed completion', {
      workflowInstanceId: input.workflowInstanceId,
      invocationId: input.invocationId,
      runId: input.runId,
      err: restoreError,
    })
    reportErrorSafely(restoreError, { module: 'workflows', code: 'workflows.invoke_agent_deferred_restore_failed' })
    return false
  }
}

export class DeferredInvokeAgentNotAppliedError extends Error {
  readonly code = 'deferred_invoke_agent_not_applied'
  readonly retryable = true

  constructor(readonly envelopeRestored: boolean) {
    super('[internal] deferred_invoke_agent_not_applied: the step could not be resumed; retry the completion')
  }
}

function rebuildJobPayload(envelope: DeferredInvokeAgentEnvelope): WorkflowActivityJobInvokeAgent {
  return { ...envelope.job, input: {} }
}

export async function completeDeferredInvokeAgent(
  container: AwilixContainer,
  input: DeferredInvokeAgentCompletionInput,
): Promise<{ status: DeferredInvokeAgentCompletionStatus }> {
  const baseEm = container.resolve<EntityManager>('em')

  const claim = await claimDeferredAttempt(forkEntityManager(baseEm), input)
  if (!claim.claimed) {
    logger.info('deferred invoke_agent completion ignored', {
      workflowInstanceId: input.workflowInstanceId,
      invocationId: input.invocationId,
      runId: input.runId,
      reason: claim.reason,
    })
    return { status: 'ignored' }
  }

  const em = forkEntityManager(baseEm)
  const payload = rebuildJobPayload(claim.envelope)
  try {
    const instance = await findOneWithDecryption(
      em as PostgreSqlEntityManager,
      WorkflowInstance,
      {
        id: input.workflowInstanceId,
        tenantId: input.tenantId,
        organizationId: input.organizationId,
      },
      undefined,
      { tenantId: input.tenantId, organizationId: input.organizationId },
    )
    if (!instance) {
      await restoreClaimedEnvelope(forkEntityManager(baseEm), input, claim.envelope)
      return { status: 'ignored' }
    }
    const status = await applyInvokeAgentOutcome(em, container, instance, payload, toInvokeAgentOutcomeOrError(input.result))
    if (status === 'parked' && input.result.kind !== 'user_task') {
      throw new DeferredInvokeAgentNotAppliedError(false)
    }
    return { status }
  } catch (error: unknown) {
    const restored = await restoreClaimedEnvelope(forkEntityManager(baseEm), input, claim.envelope)
    logger.error('deferred invoke_agent completion claimed the attempt but could not apply the outcome', {
      workflowInstanceId: input.workflowInstanceId,
      invocationId: input.invocationId,
      runId: input.runId,
      envelopeRestored: restored,
      err: error,
    })
    reportErrorSafely(error, { module: 'workflows', code: 'workflows.invoke_agent_deferred_completion_failed' })
    if (error instanceof DeferredInvokeAgentNotAppliedError) throw new DeferredInvokeAgentNotAppliedError(restored)
    throw error
  }
}

export function createWorkflowDeferredAgentCompletion(container: AwilixContainer): WorkflowDeferredAgentCompletion {
  return {
    complete: (input) => completeDeferredInvokeAgent(container, input),
  }
}
