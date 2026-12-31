/**
 * Step progress (sub-status + human-readable run-log message).
 *
 * A running step can be long-lived and externally driven (a voice call, a
 * deferred agent run, a slow integration). The step state machine has nothing
 * to say about WHERE such a step is, so an external activity reports it here
 * as a short `subStatus` key (`ringing`, `on_call`, …) and/or a `message` the
 * run log shows verbatim. Neither is a state-machine status: a sub-status never
 * moves the step, never resumes or fails the run, and is kept on the row after
 * the step leaves ACTIVE as the last progress it reported.
 *
 * Three ways in, one implementation:
 * - `POST /api/workflows/instances/[id]/step-progress` (external runtimes);
 * - the `workflows.step.progress_reported` inbound event (optional peers that
 *   must not import core workflows);
 * - `context.reportProgress(...)` inside an EXECUTE_FUNCTION function.
 */

import type { EntityManager } from '@mikro-orm/core'
import type { EntityManager as PostgreSqlEntityManager } from '@mikro-orm/postgresql'
import { z } from 'zod'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { StepInstance, WorkflowEvent, WorkflowInstance } from '../data/entities'
import { reportErrorSafely } from './report-error-safely'
import { emitStepChanged } from './step-state-events'

const logger = createLogger('workflows')

export const STEP_PROGRESS_EVENT_TYPE = 'STEP_PROGRESS' as const

export const STEP_SUB_STATUS_MAX_LENGTH = 64
export const STEP_PROGRESS_MESSAGE_MAX_LENGTH = 500

/** Machine key: lower-case snake/kebab/dot segments, so it is safe as an i18n key suffix. */
export const STEP_SUB_STATUS_PATTERN = /^[a-z][a-z0-9_.-]*$/

export const stepSubStatusSchema = z
  .string()
  .trim()
  .min(1)
  .max(STEP_SUB_STATUS_MAX_LENGTH)
  .regex(STEP_SUB_STATUS_PATTERN)

export const stepProgressMessageSchema = z.string().trim().min(1).max(STEP_PROGRESS_MESSAGE_MAX_LENGTH)

export const stepProgressBodySchema = z
  .object({
    stepId: z.string().trim().min(1).max(100).optional(),
    stepInstanceId: z.string().uuid().optional(),
    subStatus: stepSubStatusSchema.nullable().optional(),
    message: stepProgressMessageSchema.optional(),
  })
  .refine((value) => Boolean(value.stepId || value.stepInstanceId), {
    message: 'stepId or stepInstanceId is required',
    path: ['stepId'],
  })
  .refine((value) => value.subStatus !== undefined || value.message !== undefined, {
    message: 'subStatus or message is required',
    path: ['subStatus'],
  })

export type StepProgressBody = z.infer<typeof stepProgressBodySchema>

export type ReportStepProgressInput = StepProgressBody & {
  instanceId: string
  tenantId: string
  organizationId: string
  userId?: string | null
}

export type ReportStepProgressResult =
  | {
      ok: true
      stepInstanceId: string
      stepId: string
      status: string
      subStatus: string | null
      subStatusChanged: boolean
      logged: boolean
    }
  | { ok: false; reason: 'instance_not_found' | 'step_not_found' | 'step_not_active' }

const ACTIVE_STEP_STATUS = 'ACTIVE'

async function resolveStepInstance(
  em: EntityManager,
  input: ReportStepProgressInput
): Promise<StepInstance | null> {
  const scope = {
    workflowInstanceId: input.instanceId,
    tenantId: input.tenantId,
    organizationId: input.organizationId,
  }
  if (input.stepInstanceId) {
    return em.findOne(StepInstance, {
      ...scope,
      id: input.stepInstanceId,
      ...(input.stepId ? { stepId: input.stepId } : {}),
    })
  }
  const [latest] = await em.find(
    StepInstance,
    { ...scope, stepId: input.stepId! },
    { orderBy: [{ enteredAt: 'DESC' }, { createdAt: 'DESC' }, { id: 'DESC' }], limit: 1 }
  )
  return latest ?? null
}

/**
 * Apply a progress report to a step attempt.
 *
 * - A sub-status is applied only while the attempt is ACTIVE; reporting one for
 *   a finished attempt answers `step_not_active` (a late webhook must never
 *   rewrite history).
 * - A message alone is logged against any attempt of the instance — a message
 *   that arrives just after the step finished is still worth reading.
 * - Idempotent: repeating the current sub-status with no message writes
 *   nothing and publishes nothing.
 */
export async function reportStepProgress(
  em: EntityManager,
  input: ReportStepProgressInput,
  options?: { resolvedInstance?: WorkflowInstance }
): Promise<ReportStepProgressResult> {
  const preloaded = options?.resolvedInstance
  const instance =
    preloaded &&
    preloaded.id === input.instanceId &&
    preloaded.tenantId === input.tenantId &&
    preloaded.organizationId === input.organizationId &&
    preloaded.deletedAt == null
      ? preloaded
      : await findOneWithDecryption(
          em as PostgreSqlEntityManager,
          WorkflowInstance,
          {
            id: input.instanceId,
            tenantId: input.tenantId,
            organizationId: input.organizationId,
            deletedAt: null,
          },
          undefined,
          {
            tenantId: input.tenantId,
            organizationId: input.organizationId,
          },
        )
  if (!instance) return { ok: false, reason: 'instance_not_found' }

  const stepInstance = await resolveStepInstance(em, input)
  if (!stepInstance) return { ok: false, reason: 'step_not_found' }

  const wantsSubStatus = input.subStatus !== undefined
  if (wantsSubStatus && stepInstance.status !== ACTIVE_STEP_STATUS) {
    return { ok: false, reason: 'step_not_active' }
  }

  const previousSubStatus = stepInstance.subStatus ?? null
  const nextSubStatus = wantsSubStatus ? input.subStatus ?? null : previousSubStatus
  const subStatusChanged = wantsSubStatus && nextSubStatus !== previousSubStatus
  const message = input.message ?? null

  if (!subStatusChanged && !message) {
    return {
      ok: true,
      stepInstanceId: stepInstance.id,
      stepId: stepInstance.stepId,
      status: stepInstance.status,
      subStatus: previousSubStatus,
      subStatusChanged: false,
      logged: false,
    }
  }

  const now = new Date()
  if (subStatusChanged) {
    stepInstance.subStatus = nextSubStatus
    stepInstance.updatedAt = now
  }
  const logEntry = em.create(WorkflowEvent, {
    workflowInstanceId: instance.id,
    stepInstanceId: stepInstance.id,
    ...(stepInstance.branchInstanceId ? { branchInstanceId: stepInstance.branchInstanceId } : {}),
    eventType: STEP_PROGRESS_EVENT_TYPE,
    eventData: {
      stepId: stepInstance.stepId,
      subStatus: nextSubStatus,
      previousSubStatus,
      ...(message ? { message } : {}),
    },
    ...(input.userId ? { userId: input.userId } : {}),
    tenantId: instance.tenantId,
    organizationId: instance.organizationId,
    occurredAt: now,
  })
  em.persist(logEntry)
  await em.flush()

  await emitStepChanged(em, stepInstance, {
    previousStatus: stepInstance.status,
    previousSubStatus,
  })

  return {
    ok: true,
    stepInstanceId: stepInstance.id,
    stepId: stepInstance.stepId,
    status: stepInstance.status,
    subStatus: nextSubStatus,
    subStatusChanged,
    logged: true,
  }
}

export type StepProgressReporter = (report: {
  subStatus?: string | null
  message?: string
}) => Promise<boolean>

/**
 * Bind a reporter for a step attempt, handed to EXECUTE_FUNCTION functions as
 * `context.reportProgress`. Best-effort: an invalid report or a refused one
 * answers `false` and never throws into the function — progress is telemetry,
 * not part of the activity's result.
 */
export function createStepProgressReporter(
  em: EntityManager,
  target: {
    instanceId: string
    stepInstanceId: string
    tenantId: string
    organizationId: string
    userId?: string | null
  }
): StepProgressReporter {
  return async (report) => {
    const parsed = stepProgressBodySchema.safeParse({
      stepInstanceId: target.stepInstanceId,
      ...(report.subStatus !== undefined ? { subStatus: report.subStatus } : {}),
      ...(report.message !== undefined ? { message: report.message } : {}),
    })
    if (!parsed.success) return false
    try {
      const result = await reportStepProgress(em, {
        ...parsed.data,
        instanceId: target.instanceId,
        tenantId: target.tenantId,
        organizationId: target.organizationId,
        userId: target.userId ?? null,
      })
      return result.ok
    } catch (error) {
      logger.warn('Failed to report workflow step progress from EXECUTE_FUNCTION', {
        instanceId: target.instanceId,
        stepInstanceId: target.stepInstanceId,
        error: error instanceof Error ? error.message : String(error),
      })
      reportErrorSafely(error, {
        module: 'workflows',
        code: 'workflows.step_progress.report_failed',
      })
      return false
    }
  }
}

export type WorkflowStepProgressService = {
  report: (input: ReportStepProgressInput) => Promise<ReportStepProgressResult>
}

/** DI token `workflowStepProgress`. The caller owns scope: pass the run's tenant + organization. */
export function createWorkflowStepProgress(em: EntityManager): WorkflowStepProgressService {
  return {
    report: (input) => reportStepProgress(em, input),
  }
}
