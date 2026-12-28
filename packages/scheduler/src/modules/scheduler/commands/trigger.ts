// =============================================================================
// Manual Schedule Trigger Command — Undo Policy
// =============================================================================
//
// `scheduler.jobs.trigger` is registered with `isUndoable: false` and defines no
// `undo`/`redo`. It mutates no domain state itself: it enqueues an execution job,
// and a worker picks that job up as soon as it is free. By the time an operator
// could reach for Undo the run has already started, and whatever it did is
// reversed through the action-log entries the run itself writes — the target
// command's own `undo`, or the target queue's domain-level counter-action.
//
// Minting an undo token here would therefore offer to reverse an enqueue that no
// longer exists, while leaving the run's real effects untouched. No `undo`
// handler also means no `undoToken`, hence no `x-om-operation` header — which is
// what `TC-UNDO-001 §4` pins.
//
// The command exists for the audit trail: manual triggering is an
// authorised-looking way to make an automated job run at a moment of the actor's
// choosing, so every authenticated attempt — refusals included — must leave an
// `ActionLog` row naming the caller. The one exception is bus-wide rather than
// local: `CommandBus.execute` throws `CommandInterceptorError` before `buildLog`
// and `persistLog` run, so an attempt a `before` interceptor blocks is refused
// without a row, exactly as it is for `scheduler.jobs.create`/`.update`/`.delete`.
// =============================================================================
import { getQueueRedisConnectionOptions, resolveQueueStrategySetting } from '@open-mercato/queue/factory'
import { isExternalQueueSelected } from '@open-mercato/queue/driver-runtime'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import type { CommandHandler } from '@open-mercato/shared/lib/commands'
import { createQueue } from '@open-mercato/queue'
import type { Queue } from '@open-mercato/queue'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { EntityManager } from '@mikro-orm/core'
import { ScheduledJob } from '../data/entities.js'
import { resolveScheduleAccess, resolveScopedSchedulerOrganizationId } from '../lib/scheduleAccess.js'
import {
  assertSchedulerSafeCommandAuthorized,
  SchedulerCommandAuthorizationError,
  type SchedulerCommandRbacService,
} from '../lib/scheduler-safe-commands.js'
import {
  assertSchedulerQueueTargetAuthorized,
  getSchedulerQueueRequiredFeatures,
  type SchedulerTargetRbacService,
} from '../lib/safeQueueTargets.js'
import { reserveManualOccurrenceInEm } from '../lib/postgresTriggerStore.js'
import { resolveSchedulerTriggerProviderForOperations } from '../../../trigger-provider/runtime.js'
import { resolveCommandActorUserId } from './jobs.js'
import type { ScheduleTriggerInput } from '../data/validators.js'
import type { ExecuteSchedulePayload } from '../workers/execute-schedule.worker.js'

const logger = createLogger('scheduler').child({ component: 'trigger' })

/**
 * Outcome of a manual trigger attempt.
 *
 * `execute()` returns this for every *expected* refusal instead of throwing.
 * That is a hard requirement, not a style choice: `CommandBus.execute` has no
 * try/catch, so a handler that throws skips `captureAfter`, `buildLog` and
 * `persistLog` entirely and no `ActionLog` row is written — losing exactly the
 * entries this command exists to create. The route maps `outcome` to HTTP.
 */
export type TriggerScheduleResult = {
  scheduleId: string
  scheduleName: string | null
  targetType: 'queue' | 'command' | null
  target: string | null
  outcome: 'enqueued' | 'not_found' | 'forbidden' | 'strategy_unsupported' | 'failed'
  queueJobId: string | null
  error: string | null
}

/**
 * A refused attempt records the requested id and nothing else about the row.
 *
 * `resolveScheduleAccess` deliberately answers `not_found` rather than 403 for
 * another tenant's schedule, so that a caller cannot confirm an id exists.
 * Echoing that row's name or target into the audit log would hand back exactly
 * the fact the decision withholds, so schedule details are populated only once
 * access has been granted.
 */
function refusedTrigger(
  scheduleId: string,
  outcome: 'not_found' | 'forbidden',
): TriggerScheduleResult {
  return {
    scheduleId,
    scheduleName: null,
    targetType: null,
    target: null,
    outcome,
    queueJobId: null,
    error: null,
  }
}

type TenantWideTriggerRbacService = {
  resolveFeatureOrganizationAccess?: (
    userId: string,
    features: readonly string[],
    input: { tenantId: string | null },
  ) => Promise<{ unrestricted: boolean }>
}

const triggerScheduleCommand: CommandHandler<ScheduleTriggerInput, TriggerScheduleResult> = {
  id: 'scheduler.jobs.trigger',
  isUndoable: false,

  async execute(input, ctx) {
    const em = ctx.container.resolve<EntityManager>('em')

    // Load by id alone, then apply isolation to the loaded row. Folding the actor's
    // tenant/org into the lookup would make every system-scoped schedule unmatchable.
    const schedule = await em.findOne(ScheduledJob, { id: input.id, deletedAt: null })
    if (!schedule) return refusedTrigger(input.id, 'not_found')

    // Single source of truth for schedule visibility, shared with executions and
    // queue-jobs. Its `not_found` vs `forbidden` split is deliberate; manual runs
    // of tenant-wide schedules additionally require access to all organizations (#13945).
    const actor = ctx.auth
      ? {
          ...ctx.auth,
          orgId: resolveScopedSchedulerOrganizationId(ctx),
        }
      : ctx.auth
    const access = resolveScheduleAccess(schedule, actor, ctx.organizationScope, {
      requireAllOrganizationsForTenantScope: true,
      organizationIds: ctx.organizationIds,
    })
    if (access === 'not_found') return refusedTrigger(input.id, 'not_found')
    if (access === 'forbidden') return refusedTrigger(input.id, 'forbidden')

    // Defense in depth for multi-role or direct command-bus callers whose
    // organizationScope was not narrowed by the HTTP route's feature check.
    if (
      schedule.scopeType === 'tenant'
      && schedule.organizationId == null
      && schedule.tenantId != null
      && ctx.auth
      && ctx.auth.isSuperAdmin !== true
    ) {
      const subject = typeof ctx.auth.sub === 'string' && ctx.auth.sub.trim().length > 0
        ? ctx.auth.sub.trim()
        : null
      if (subject) {
        let rbacService: TenantWideTriggerRbacService | null = null
        try {
          rbacService = ctx.container.resolve<TenantWideTriggerRbacService>('rbacService')
        } catch {
          rbacService = null
        }
        if (rbacService && typeof rbacService.resolveFeatureOrganizationAccess === 'function') {
          try {
            const featureAccess = await rbacService.resolveFeatureOrganizationAccess(
              subject,
              ['scheduler.jobs.trigger'],
              { tenantId: schedule.tenantId },
            )
            if (!featureAccess.unrestricted) {
              return refusedTrigger(input.id, 'forbidden')
            }
          } catch {
            const message = 'Tenant-wide trigger organization scope check failed'
            const code = 'scheduler.tenant_wide_trigger_scope_check_failed'
            logger.error(message, {
              code,
              scheduleId: schedule.id,
            })
            reportTelemetryError(new Error(message), { module: 'scheduler', code })
            return {
              scheduleId: schedule.id,
              scheduleName: schedule.name ?? null,
              targetType: schedule.targetType ?? null,
              target:
                (schedule.targetType === 'command' ? schedule.targetCommand : schedule.targetQueue) ?? null,
              outcome: 'failed',
              queueJobId: null,
              error: message,
            }
          }
        }
      }
    }

    const details = {
      scheduleId: schedule.id,
      scheduleName: schedule.name ?? null,
      targetType: schedule.targetType ?? null,
      target:
        (schedule.targetType === 'command' ? schedule.targetCommand : schedule.targetQueue) ?? null,
    }

    let externalExecution = false
    let queueStrategy: 'local' | 'async'
    try {
      externalExecution = isExternalQueueSelected('scheduler-execution')
      queueStrategy = (resolveQueueStrategySetting()) as 'local' | 'async'
    } catch (error) {
      const message = 'Failed to resolve scheduler execution queue routing'
      const code = 'scheduler.execution_routing_failed'
      logger.error(message, { code, scheduleId: schedule.id })
      reportTelemetryError(new Error(message), { module: 'scheduler', code })
      return {
        ...details,
        outcome: 'failed',
        queueJobId: null,
        error: error instanceof Error ? error.message : null,
      }
    }
    if (externalExecution) {
      let supportsRoutedExecution = false
      try {
        const provider = await resolveSchedulerTriggerProviderForOperations()
        supportsRoutedExecution = provider?.capabilities.executionTransport === 'routed-queue'
      } catch {
        supportsRoutedExecution = false
      }
      if (!supportsRoutedExecution) {
        return { ...details, outcome: 'strategy_unsupported', queueJobId: null, error: null }
      }
    } else if (queueStrategy !== 'async') {
      return { ...details, outcome: 'strategy_unsupported', queueJobId: null, error: null }
    }

    // `resolveCommandActorUserId` resolves the bound user whenever the auth
    // context carries one — including an API key issued on a user's behalf — and
    // yields null for a key-only API key. Never fall back to `schedule.createdByUserId`
    // or `schedule.updatedByUserId` for key-only API keys: a manual trigger must
    // authorize the caller's own bound principal or fail closed (SCH-01).
    const triggeredByUserId = resolveCommandActorUserId(ctx)

    // Decide command and queue target authorization here, where the audit row is
    // written, rather than leaving it to the worker.
    if (schedule.targetType === 'command') {
      try {
        await assertSchedulerSafeCommandAuthorized({
          commandId: schedule.targetCommand,
          actorUserId: triggeredByUserId,
          tenantId: schedule.tenantId,
          organizationId: schedule.organizationId,
          rbacService: ctx.container.resolve<SchedulerCommandRbacService>('rbacService'),
        })
      } catch (error) {
        // Only an authorization decision is a refusal. `userHasAllFeatures` can
        // also fail because its store is down, and answering `403` to an outage
        // would tell the caller they lack access they may well hold, and file an
        // audit row claiming a refusal that was never decided. Those become
        // `failed`, the same outcome an unreachable queue produces — still audited,
        // because a handler that throws writes no row at all.
        const refused = error instanceof SchedulerCommandAuthorizationError
        const message = error instanceof Error ? error.message : null
        if (refused) {
          logger.info('Manual trigger refused by scheduled-command authorization', {
            scheduleId: schedule.id,
            commandId: schedule.targetCommand,
            reason: message,
          })
        } else {
          logger.error('Scheduled-command authorization check failed', {
            err: error,
            scheduleId: schedule.id,
            commandId: schedule.targetCommand,
          })
          reportTelemetryError(error, {
            module: 'scheduler',
            code: 'scheduler.manual_trigger_auth_failed',
            attributes: { scheduleId: schedule.id },
          })
        }
        return {
          ...details,
          outcome: refused ? 'forbidden' : 'failed',
          queueJobId: null,
          error: message,
        }
      }
    }

    if (
      schedule.targetType === 'queue'
      && schedule.targetQueue
      && getSchedulerQueueRequiredFeatures(schedule.targetQueue).length > 0
    ) {
      try {
        const rbacService = ctx.container.resolve<SchedulerTargetRbacService>('rbacService')
        const reason = await assertSchedulerQueueTargetAuthorized({
          queue: schedule.targetQueue,
          actorUserId: triggeredByUserId,
          tenantId: schedule.tenantId ?? null,
          organizationId: schedule.organizationId ?? null,
          isSuperAdmin: ctx.auth?.isSuperAdmin === true,
          rbacService,
        })
        if (reason) {
          logger.info('Manual trigger refused by scheduled-queue authorization', {
            scheduleId: schedule.id,
            targetQueue: schedule.targetQueue,
            reason,
          })
          return {
            ...details,
            outcome: 'forbidden',
            queueJobId: null,
            error: reason,
          }
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : null
        logger.error('Scheduled-queue authorization check failed', {
          err: error,
          scheduleId: schedule.id,
          targetQueue: schedule.targetQueue,
        })
        reportTelemetryError(error, {
          module: 'scheduler',
          code: 'scheduler.manual_trigger_auth_failed',
          attributes: { scheduleId: schedule.id },
        })
        return {
          ...details,
          outcome: 'failed',
          queueJobId: null,
          error: message,
        }
      }
    }

    if (externalExecution) {
      try {
        const reservation = await reserveManualOccurrenceInEm(em, {
          schedule,
          triggeredByUserId,
        })
        logger.info('Reserved manual scheduler occurrence for routed publication', {
          scheduleId: schedule.id,
          scheduleName: schedule.name,
          occurrenceId: reservation.occurrenceId,
          jobId: reservation.queueJobId,
          triggeredBy: ctx.auth?.sub ?? null,
        })
        return { ...details, outcome: 'enqueued', queueJobId: reservation.queueJobId, error: null }
      } catch (error) {
        const message = 'Manual trigger occurrence reservation failed'
        const code = 'scheduler.manual_occurrence_reservation_failed'
        logger.error(message, { code, scheduleId: schedule.id })
        reportTelemetryError(new Error(message), { module: 'scheduler', code })
        return {
          ...details,
          outcome: 'failed',
          queueJobId: null,
          error: error instanceof Error ? error.message : null,
        }
      }
    }

    const payload: ExecuteSchedulePayload = {
      scheduleId: schedule.id,
      tenantId: schedule.tenantId,
      organizationId: schedule.organizationId,
      scopeType: schedule.scopeType,
      triggerType: 'manual',
      triggeredByUserId,
    }

    let executionQueue: Queue<ExecuteSchedulePayload> | null = null
    try {
      executionQueue = createQueue<ExecuteSchedulePayload>('scheduler-execution', queueStrategy, {
        connection: getQueueRedisConnectionOptions(),
      })
      const queueJobId = await executionQueue.enqueue(payload)

      logger.info('Manually triggered schedule', {
        scheduleId: schedule.id,
        scheduleName: schedule.name,
        jobId: queueJobId,
        triggeredBy: ctx.auth?.sub ?? null,
      })

      return { ...details, outcome: 'enqueued', queueJobId, error: null }
    } catch (error) {
      logger.error('Manual trigger failed', { err: error, scheduleId: schedule.id })
      reportTelemetryError(error, {
        module: 'scheduler',
        code: 'scheduler.manual_trigger_enqueue_failed',
        attributes: { scheduleId: schedule.id },
      })
      return {
        ...details,
        outcome: 'failed',
        queueJobId: null,
        error: error instanceof Error ? error.message : null,
      }
    } finally {
      // Cleanup runs on the failure path too — the previous route-level code closed
      // the queue only after a successful enqueue, leaking a Redis connection
      // otherwise. A failure to close must not turn a completed enqueue into a
      // failed request, so it is reported rather than thrown.
      try {
        await executionQueue?.close()
      } catch (closeError) {
        logger.warn('Failed to close scheduler execution queue', { err: closeError })
      }
    }
  },

  async buildLog({ result, ctx }) {
    const { translate } = await resolveTranslations()

    return {
      // Keep the label free of create/update/delete/assign verbs: the action-log
      // projection derives `actionType` by string-matching it.
      actionLabel: translate('scheduler.audit.trigger', 'Trigger schedule'),
      resourceKind: 'scheduler.job',
      // The requested id, so that probing for ids that do not exist is traceable.
      resourceId: result.scheduleId,
      // The actor's scope on every outcome, unlike the sibling create/update/delete
      // handlers which log the schedule's. A refusal must never carry the target's
      // tenant: that would leak cross-tenant existence into the caller's trail and,
      // because the action-log reader filters organization_id by strict equality,
      // file the row where the caller's own auditors could never read it.
      tenantId: ctx.auth?.tenantId ?? null,
      organizationId: resolveScopedSchedulerOrganizationId(ctx),
      payload: {
        scheduleName: result.scheduleName,
        targetType: result.targetType,
        target: result.target,
        outcome: result.outcome,
        queueJobId: result.queueJobId,
        error: result.error,
      },
    }
  },
}

registerCommand(triggerScheduleCommand)
