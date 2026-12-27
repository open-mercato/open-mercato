/**
 * Operator-guided reconciliation for stale `executing` pending actions (#5807).
 *
 * Security invariant (PR #12519):
 * - Elapsed time alone NEVER reverts an `executing` action to `pending`,
 *   `cancelled`, or `expired`, and NEVER replays a mutation.
 * - An unresolved `executing` row retains its `idempotencyKey` until the
 *   original execution is no longer holding its execution lease AND an
 *   authorized approver verifies the target system's audit records and
 *   explicitly records a terminal outcome:
 *   - `'applied'`     → `executing → confirmed` (stores `executionResult` +
 *                        `reconciliation` metadata so the mutation cannot replay)
 *   - `'not_applied'` → `executing → failed` (`error.code = 'reconciled_not_applied'`
 *                        + `reconciliation` metadata; terminal failure releases
 *                        the idempotency key for a fresh proposal only after
 *                        proving no live execution holds the execution lease)
 *
 * Both transitions go through `AiPendingActionRepository.setStatus` with
 * `expectedStatus: 'executing'` and `requireExecutionIdle: true` under
 * `PESSIMISTIC_WRITE` + `pg_try_advisory_xact_lock`, so a still-running
 * handler refuses reconciliation (`409 execution_still_active`) and keeps the
 * idempotency key reserved until execution ends.
 */
import { organizationEventScope } from '@open-mercato/shared/lib/events/organization-scope'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { AiPendingActionRepository } from '../data/repositories/AiPendingActionRepository'
import type { AiPendingAction } from '../data/entities'
import { emitAiAssistantEvent, type AiActionConfirmedPayload } from '../events'
import {
  AiPendingActionExecutionActiveError,
  isPendingActionExecutionActiveInProcess,
} from './pending-action-execution-lease'
import {
  resolvePendingActionAlreadyInStatusMessage,
  resolvePendingActionAuditVerificationRequiredMessage,
  resolvePendingActionExecutionNotStaleDetailMessage,
  resolvePendingActionExecutionStillActiveMessage,
  resolvePendingActionReconcileInvalidStatusMessage,
} from './pending-action-messages'
import {
  AI_PENDING_ACTION_EXECUTING_STALE_DEFAULT_SECONDS,
  AiPendingActionStateError,
  resolveAiPendingActionExecutingStaleSeconds,
  type AiPendingActionExecutionResult,
  type AiPendingActionReconciliationMetadata,
  type AiPendingActionReconciliationOutcome,
} from './pending-action-types'
import {
  clearPendingActionNotifications,
  isPendingActionNotifiable,
  type PendingActionNotifyContainer,
} from './pending-action-notify'

const logger = createLogger('ai_assistant')

export const PENDING_ACTION_RECONCILED_NOT_APPLIED_CODE = 'reconciled_not_applied' as const

export interface PendingActionReconciliationState {
  eligible: boolean
  stale: boolean
  executionActive: boolean
  startedAt: string
  staleAfterSeconds: number
  ageSeconds: number
  retryAfterSeconds: number
  correlationId: string | null
  canReconcile: boolean
}

export interface EvaluateExecutingReconciliationOptions {
  now?: Date
  staleAfterSeconds?: number
  canReconcile?: boolean
  executionActive?: boolean
}

export type ReconcileEmitter = (
  eventId: 'ai.action.confirmed',
  payload: AiActionConfirmedPayload,
) => Promise<void>

export interface PendingActionReconcileContext {
  tenantId: string
  organizationId: string | null
  userId: string
  container: PendingActionNotifyContainer
}

export interface PendingActionReconcileInput {
  action: AiPendingAction
  ctx: PendingActionReconcileContext
  outcome: AiPendingActionReconciliationOutcome
  auditVerified: boolean
  reason?: string | null
  recordId?: string | null
  commandName?: string | null
  repo?: AiPendingActionRepository
  emitEvent?: ReconcileEmitter
  now?: Date
  staleAfterSeconds?: number
}

export type PendingActionReconcileErrorCode =
  | 'audit_verification_required'
  | 'invalid_status'
  | 'execution_not_stale'
  | 'execution_still_active'

export type PendingActionReconcileResult =
  | { ok: true; action: AiPendingAction; executionResult: AiPendingActionExecutionResult }
  | {
      ok: false
      status: number
      code: PendingActionReconcileErrorCode
      message: string
      extra?: Record<string, unknown>
    }

const defaultReconcileEmitter: ReconcileEmitter = async (eventId, payload) => {
  await emitAiAssistantEvent(eventId, payload as unknown as Record<string, unknown>, {
    persistent: true,
    ...organizationEventScope(payload),
  })
}

function toDate(value: Date | string | null | undefined): Date | null {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value
  if (typeof value === 'string') {
    const parsed = new Date(value)
    return Number.isNaN(parsed.getTime()) ? null : parsed
  }
  return null
}

function normalizeStaleAfterSeconds(value: number | undefined): number {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return Math.floor(value)
  }
  return resolveAiPendingActionExecutingStaleSeconds()
}

function resolveExecutingStartedAt(
  row: Pick<AiPendingAction, 'resolvedAt' | 'createdAt'>,
  fallback: Date,
): Date {
  // `pending -> confirmed` sets `resolvedAt` right before `confirmed -> executing`,
  // so `resolvedAt` reflects claim start time. Fall back to `createdAt` only for
  // rows inserted directly in `executing` without `resolvedAt`.
  return toDate(row.resolvedAt) ?? toDate(row.createdAt) ?? fallback
}

/**
 * Pure read-only reconciliation eligibility snapshot for an `executing` row.
 * Returns `null` for any status other than `executing`.
 */
export function evaluateExecutingReconciliation(
  row: Pick<AiPendingAction, 'status' | 'resolvedAt' | 'createdAt' | 'correlationId' | 'executionResult'>,
  options: EvaluateExecutingReconciliationOptions = {},
): PendingActionReconciliationState | null {
  if (row.status !== 'executing') return null
  const clock = options.now ?? new Date()
  const staleAfterSeconds = normalizeStaleAfterSeconds(options.staleAfterSeconds)
  const startedAt = resolveExecutingStartedAt(row, clock)
  const ageMs = Math.max(0, clock.getTime() - startedAt.getTime())
  const thresholdMs = staleAfterSeconds * 1000
  const stale = ageMs >= thresholdMs && row.executionResult == null
  const executionActive = options.executionActive === true
  const ageSeconds = Math.floor(ageMs / 1000)
  const retryAfterSeconds =
    row.executionResult != null || ageMs >= thresholdMs
      ? 0
      : Math.ceil((thresholdMs - ageMs) / 1000)
  const correlationId =
    typeof row.correlationId === 'string' && row.correlationId.trim().length > 0
      ? row.correlationId.trim()
      : null

  return {
    eligible: stale && !executionActive,
    stale,
    executionActive,
    startedAt: startedAt.toISOString(),
    staleAfterSeconds,
    ageSeconds,
    retryAfterSeconds,
    correlationId,
    canReconcile: options.canReconcile === true,
  }
}

async function emitEventSafe(
  emitter: ReconcileEmitter,
  payload: AiActionConfirmedPayload,
): Promise<void> {
  try {
    await emitter('ai.action.confirmed', payload)
  } catch (error) {
    logger.warn('Failed to emit ai.action.confirmed after reconciliation', {
      pendingActionId: payload.pendingActionId,
      err: error,
    })
    reportTelemetryError(error, {
      module: 'ai_assistant',
      code: 'ai_assistant.pending_action_reconcile_emit_failed',
    })
  }
}

async function clearNotificationsSafe(
  container: PendingActionNotifyContainer,
  row: AiPendingAction,
  scope: { tenantId: string; organizationId: string | null },
): Promise<void> {
  if (!isPendingActionNotifiable(row)) return
  try {
    await clearPendingActionNotifications(container, row.id, scope)
  } catch (error) {
    logger.warn('Failed to clear pending action notifications after reconciliation', {
      pendingActionId: row.id,
      err: error,
    })
    reportTelemetryError(error, {
      module: 'ai_assistant',
      code: 'ai_assistant.pending_action_reconcile_clear_notifications_failed',
    })
  }
}

/**
 * Atomically records an operator's audit-verified reconciliation decision for
 * a stale `executing` pending action whose original execution is no longer
 * holding its execution lease.
 *
 * Never reverts to `pending`/`cancelled`/`expired`, never invokes the tool
 * handler, and never releases the idempotency key while the original execution
 * is still active.
 */
export async function executePendingActionReconcile(
  input: PendingActionReconcileInput,
): Promise<PendingActionReconcileResult> {
  const { action, ctx, outcome, auditVerified } = input
  if (auditVerified !== true) {
    return {
      ok: false,
      status: 400,
      code: 'audit_verification_required',
      message: await resolvePendingActionAuditVerificationRequiredMessage(),
    }
  }

  if (action.status !== 'executing' || action.executionResult != null) {
    return {
      ok: false,
      status: 409,
      code: 'invalid_status',
      message: await resolvePendingActionReconcileInvalidStatusMessage(action.status),
    }
  }

  const clock = input.now ?? new Date()
  const staleAfterSeconds = normalizeStaleAfterSeconds(input.staleAfterSeconds)
  const state = evaluateExecutingReconciliation(action, {
    now: clock,
    staleAfterSeconds,
    canReconcile: true,
  })
  if (!state || !state.stale) {
    return {
      ok: false,
      status: 409,
      code: 'execution_not_stale',
      message: await resolvePendingActionExecutionNotStaleDetailMessage(staleAfterSeconds),
      extra: {
        retryAfterSeconds: state?.retryAfterSeconds ?? staleAfterSeconds,
        staleAfterSeconds,
        startedAt: state?.startedAt ?? clock.toISOString(),
      },
    }
  }

  if (isPendingActionExecutionActiveInProcess({ tenantId: ctx.tenantId, pendingActionId: action.id })) {
    return {
      ok: false,
      status: 409,
      code: 'execution_still_active',
      message: await resolvePendingActionExecutionStillActiveMessage(),
    }
  }

  const repo = input.repo ?? new AiPendingActionRepository(
    ctx.container.resolve('em') as import('@mikro-orm/postgresql').EntityManager,
  )
  const scope = {
    canApproveAny: true,
    tenantId: ctx.tenantId,
    organizationId: ctx.organizationId,
    userId: ctx.userId,
  }
  const trimmedReason = typeof input.reason === 'string' ? input.reason.trim() : ''
  const trimmedRecordId = typeof input.recordId === 'string' ? input.recordId.trim() : ''
  const trimmedCommandName = typeof input.commandName === 'string' ? input.commandName.trim() : ''
  const reconciledAtIso = clock.toISOString()

  const reconciliation: AiPendingActionReconciliationMetadata = {
    outcome,
    auditVerified: true,
    reconciledByUserId: ctx.userId,
    reconciledAt: reconciledAtIso,
    ...(trimmedReason.length > 0 ? { reason: trimmedReason } : {}),
  }

  const nextStatus = outcome === 'applied' ? 'confirmed' : 'failed'
  const notAppliedMessage =
    outcome === 'not_applied'
      ? (trimmedReason.length > 0
          ? trimmedReason
          : (await resolveTranslations()).translate(
              'ai_assistant.pendingActions.detail.reconciledNotApplied',
              'Reconciled as not applied',
            ))
      : ''
  const executionResult: AiPendingActionExecutionResult =
    outcome === 'applied'
      ? {
          ...(trimmedRecordId.length > 0 ? { recordId: trimmedRecordId } : {}),
          ...(trimmedCommandName.length > 0 ? { commandName: trimmedCommandName } : {}),
          reconciliation,
        }
      : {
          error: {
            code: PENDING_ACTION_RECONCILED_NOT_APPLIED_CODE,
            message: notAppliedMessage,
          },
          reconciliation,
        }

  let reconciledRow: AiPendingAction
  try {
    reconciledRow = await repo.setStatus(action.id, nextStatus, scope, {
      expectedStatus: 'executing',
      requireExecutionIdle: true,
      resolvedByUserId: ctx.userId,
      executionResult,
      now: clock,
    })
  } catch (error) {
    if (error instanceof AiPendingActionExecutionActiveError) {
      return {
        ok: false,
        status: 409,
        code: 'execution_still_active',
        message: await resolvePendingActionExecutionStillActiveMessage(),
      }
    }
    if (!(error instanceof AiPendingActionStateError)) throw error
    const current = await repo.getByIdForApprover(
      action.id,
      { tenantId: scope.tenantId, organizationId: scope.organizationId },
      { userId: scope.userId, canApproveAny: true },
    )
    return {
      ok: false,
      status: 409,
      code: 'invalid_status',
      message: await resolvePendingActionAlreadyInStatusMessage(current?.status ?? error.from),
      ...(current ? { extra: { status: current.status } } : {}),
    }
  }

  logger.info('Pending action reconciled by operator', {
    pendingActionId: reconciledRow.id,
    tenantId: ctx.tenantId,
    organizationId: ctx.organizationId ?? null,
    reconciledByUserId: ctx.userId,
    outcome,
    nextStatus,
    correlationId: action.correlationId ?? null,
  })

  const emitter = input.emitEvent ?? defaultReconcileEmitter
  await emitEventSafe(emitter, {
    pendingActionId: reconciledRow.id,
    agentId: reconciledRow.agentId,
    toolName: reconciledRow.toolName,
    status: reconciledRow.status,
    tenantId: ctx.tenantId,
    organizationId: ctx.organizationId ?? null,
    userId: ctx.userId,
    resolvedByUserId: ctx.userId,
    resolvedAt: (reconciledRow.resolvedAt ?? clock).toISOString?.() ?? reconciledAtIso,
    executionResult,
  })
  await clearNotificationsSafe(ctx.container, reconciledRow, {
    tenantId: ctx.tenantId,
    organizationId: ctx.organizationId ?? null,
  })

  return { ok: true, action: reconciledRow, executionResult }
}

export { AI_PENDING_ACTION_EXECUTING_STALE_DEFAULT_SECONDS }
