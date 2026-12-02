import type { EntityManager } from '@mikro-orm/postgresql'
import { createSyncScheduleSchema } from '@open-mercato/core/modules/data_sync/data/validators'
import type { SyncScheduleService } from '@open-mercato/core/modules/data_sync/lib/sync-schedule-service'
import type { IntegrationLogService } from '@open-mercato/core/modules/integrations/lib/log-service'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { withAdvisoryXactLock } from '@open-mercato/shared/lib/db/advisoryLock'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { XERO_INTEGRATION_ID, XERO_SUPPORTED_ENTITY_TYPES } from './constants'
import { readGuardedPayload } from './guarded-payload'
import type { XeroScope } from './owner'

export type XeroScheduleView = {
  entityType: string
  exists: boolean
  isEnabled: boolean
  fullSync: boolean
  scheduleValue: string | null
}

export type EnsureDefaultSchedulesResult = {
  schedules: XeroScheduleView[]
  failed: string[]
}

export const XERO_DEFAULT_SCHEDULE = { scheduleType: 'interval', scheduleValue: '1h', timezone: 'UTC', fullSync: false, isEnabled: true } as const

const XERO_DEFAULT_SCHEDULES_LOCK_NAMESPACE = 'sync_xero_default_schedules'
const XERO_DEFAULT_SCHEDULES_LOCK_WAIT_MS = 20_000
const XERO_DEFAULT_SCHEDULES_LOCK_MAX_HOLDERS = 4

export function xeroDefaultSchedulesLockKey(scope: XeroScope): string {
  return `${XERO_DEFAULT_SCHEDULES_LOCK_NAMESPACE}:${scope.tenantId}:${scope.organizationId}`
}

const SCHEDULE_CREATE_FAILED_MESSAGE =
  'The default hourly Xero schedule could not be created; create it from the Xero tab or the Sync schedules tab.'

export async function listXeroSchedules(
  scheduleService: Pick<SyncScheduleService, 'getByKey'>,
  scope: XeroScope,
): Promise<XeroScheduleView[]> {
  const views: XeroScheduleView[] = []
  for (const entityType of XERO_SUPPORTED_ENTITY_TYPES) {
    const schedule = await scheduleService.getByKey(XERO_INTEGRATION_ID, entityType, 'import', scope)
    views.push({
      entityType,
      exists: schedule !== null,
      isEnabled: schedule?.isEnabled ?? false,
      fullSync: schedule?.fullSync ?? false,
      scheduleValue: schedule?.scheduleValue ?? null,
    })
  }
  return views
}

/**
 * Creates the hourly incremental schedule of every `xero.*` entity type that has none (App Spec
 * § 6.7, US-4.1), behind the same `data_sync.schedule` create guard as the platform's schedule
 * route; a guard's transformation is saved, but one that changes the integration, entity type or
 * direction, or no longer validates, refuses the creation. An existing schedule — the admin's,
 * or a disabled one — is never changed. The check and the creation run under one advisory lock per
 * OM organization (a mutex only: the schedule service writes through its own connections), so the
 * callback, the Organisation save and the restore cannot both create a schedule for the same type;
 * a lock that cannot be taken reports every type it did not reach as failed. The key is read again
 * right before the save, after the guard ran, so a schedule an admin saved meanwhile through the
 * platform's route is not overwritten by the default. A blocked or failed
 * creation is logged as `xero.schedule_create_failed` and returned, never thrown, so it never
 * undoes the Organisation save that called it.
 */
export async function ensureDefaultSchedules(input: {
  container: AppContainer
  scope: XeroScope
  guard: { req: Request; userId: string }
}): Promise<EnsureDefaultSchedulesResult> {
  const { container, scope } = input
  const failed: string[] = []

  const reportFailure = async (entityType: string, error: unknown | null) => {
    failed.push(entityType)
    if (error !== null) getTelemetryRuntime()?.reportError(error, { module: 'sync_xero', code: 'sync_xero.schedule_create_failed' })
    try {
      await container.resolve<IntegrationLogService>('integrationLogService').write(
        { integrationId: XERO_INTEGRATION_ID, level: 'warn', message: SCHEDULE_CREATE_FAILED_MESSAGE, code: 'xero.schedule_create_failed', payload: { entityType } },
        scope,
      )
    } catch (logError) {
      getTelemetryRuntime()?.reportError(logError, { module: 'sync_xero', code: 'sync_xero.log_write_failed' })
    }
  }

  let scheduleService: SyncScheduleService
  try {
    scheduleService = container.resolve<SyncScheduleService>('dataSyncScheduleService')
  } catch (error) {
    for (const entityType of XERO_SUPPORTED_ENTITY_TYPES) await reportFailure(entityType, error)
    return { schedules: [], failed }
  }

  const pending = new Set<string>(XERO_SUPPORTED_ENTITY_TYPES)
  try {
    await withAdvisoryXactLock(
      container.resolve<EntityManager>('em'),
      xeroDefaultSchedulesLockKey(scope),
      async () => {
        for (const entityType of XERO_SUPPORTED_ENTITY_TYPES) {
          pending.delete(entityType)
          try {
            if (await scheduleService.getByKey(XERO_INTEGRATION_ID, entityType, 'import', scope)) continue
            const payload = { integrationId: XERO_INTEGRATION_ID, entityType, direction: 'import' as const, ...XERO_DEFAULT_SCHEDULE }
            const guard = await runRouteMutationGuards({
              container,
              req: input.guard.req,
              auth: { userId: input.guard.userId, tenantId: scope.tenantId, organizationId: scope.organizationId },
              input: { resourceKind: 'data_sync.schedule', resourceId: scope.organizationId, operation: 'create', mutationPayload: payload },
            })
            if (!guard.ok) {
              await reportFailure(entityType, null)
              continue
            }
            const guarded = readGuardedPayload({
              guard,
              payload,
              schema: createSyncScheduleSchema,
              fixedKeys: ['integrationId', 'entityType', 'direction'],
            })
            if (!guarded) {
              await reportFailure(entityType, null)
              continue
            }
            if (await scheduleService.getByKey(XERO_INTEGRATION_ID, entityType, 'import', scope)) continue
            await scheduleService.saveSchedule(guarded, scope, container)
            await guard.runAfterSuccess()
          } catch (error) {
            await reportFailure(entityType, error)
          }
        }
      },
      { waitDeadlineMs: XERO_DEFAULT_SCHEDULES_LOCK_WAIT_MS, maxConcurrentHolders: XERO_DEFAULT_SCHEDULES_LOCK_MAX_HOLDERS },
    )
  } catch (error) {
    if (pending.size === 0) getTelemetryRuntime()?.reportError(error, { module: 'sync_xero', code: 'sync_xero.schedule_lock_failed' })
    for (const entityType of pending) await reportFailure(entityType, error)
  }

  try {
    return { schedules: await listXeroSchedules(scheduleService, scope), failed }
  } catch (error) {
    getTelemetryRuntime()?.reportError(error, { module: 'sync_xero', code: 'sync_xero.schedule_list_failed' })
    return { schedules: [], failed }
  }
}
