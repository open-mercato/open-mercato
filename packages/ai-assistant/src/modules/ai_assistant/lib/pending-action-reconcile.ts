/**
 * Operator-guided reconciliation for stale `executing` pending actions (#5807).
 *
 * Security invariant (PR #12519):
 * - Elapsed time alone NEVER reverts an `executing` action to `pending`,
 *   `cancelled`, or `expired`, and NEVER replays a mutation.
 * - An unresolved `executing` row retains its `idempotencyKey` until an
 *   authorized approver verifies the target system's audit records and
 *   explicitly records a terminal outcome:
 *   - `'applied'`     → `executing → confirmed` (stores `executionResult` +
 *                        `reconciliation` metadata so the mutation cannot replay)
 *   - `'not_applied'` → `executing → failed` (`error.code = 'reconciled_not_applied'`
 *                        + `reconciliation` metadata; terminal failure releases
 *                        the idempotency key so a fresh proposal can be created)
 *
 * Both transitions go through `AiPendingActionRepository.setStatus` with
 * `expectedStatus: 'executing'` under `PESSIMISTIC_WRITE`, so a concurrent
 * real handler completion wins cleanly and is never overwritten.
 */
import { organizationEventScope } from '@open-mercato/shared/lib/events/organization-scope'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { AiPendingActionRepository } from '../data/repositories/AiPendingActionRepository'
import type { AiPendingAction } from '../data/entities'
import { emitAiAssistantEvent, type AiActionConfirmedPayload } from '../events'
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
    eligible: stale,
    stale,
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
 * a stale `executing` pending action.
 *
 * Never reverts to `pending`/`cancelled`/`expired` and never invokes the tool
 * handler.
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
      message: 'Reconciliation requires explicit confirmation that target-system audit records were verified.',
    }
  }

  if (action.status !== 'executing' || action.executionResult != null) {
    return {
      ok: false,
      status: 409,
      code: 'invalid_status',
      message: `Pending action is in status "${action.status}" and cannot be reconciled as executing.`,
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
      message: `Pending action has not exceeded the ${staleAfterSeconds}s staleness window before reconciliation.`,
      extra: {
        retryAfterSeconds: state?.retryAfterSeconds ?? staleAfterSeconds,
        staleAfterSeconds,
        startedAt: state?.startedAt ?? clock.toISOString(),
      },
    }
  }

  const repo = input.repo ?? new AiPendingActionRepository(
    ctx.container.resolve('em') as import('@mikro-orm/postgresql').EntityManager,
  )
  const scope = {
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
      resolvedByUserId: ctx.userId,
      executionResult,
      now: clock,
    })
  } catch (error) {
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
      message: `Pending action is already in status "${current?.status ?? error.from}".`,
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
