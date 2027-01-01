import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { isAutomaticSyncAvailable, stableScheduleUuid } from '@open-mercato/core/modules/communication_channels/lib/automatic-sync'
import { createLogger } from '@open-mercato/shared/lib/logger'
import type { ModuleSetupConfig } from '@open-mercato/shared/modules/setup'
import { readCalendarSyncConfig } from './lib/config'
import { CALENDAR_SYNC_QUEUES } from './lib/queues'

const logger = createLogger('calendar_sync').child({ component: 'setup' })

type SchedulerServiceLike = {
  register: (registration: {
    id: string
    name: string
    scopeType: 'system' | 'organization' | 'tenant'
    organizationId?: string
    tenantId?: string
    scheduleType: 'cron' | 'interval'
    scheduleValue: string
    timezone?: string
    targetType: 'queue' | 'command'
    targetQueue?: string
    targetPayload?: unknown
    sourceType?: 'user' | 'module'
    sourceModule?: string
    isEnabled?: boolean
    description?: string
  }) => Promise<void>
}

async function ensureCalendarSyncSchedules(ctx: {
  container?: { resolve: <T = unknown>(name: string, opts?: { allowUnregistered?: boolean }) => T }
  tenantId: string
  organizationId: string
}): Promise<void> {
  if (!ctx.container) return
  if (!isAutomaticSyncAvailable(ctx.container as never)) return
  let scheduler: SchedulerServiceLike | undefined
  try {
    scheduler = ctx.container.resolve<SchedulerServiceLike>('schedulerService', { allowUnregistered: true })
  } catch {
    return
  }
  if (!scheduler || typeof scheduler.register !== 'function') return

  const config = readCalendarSyncConfig()
  const pollIntervalSeconds = Math.max(60, Math.floor(config.pollIntervalMs / 1000))

  try {
    await scheduler.register({
      id: stableScheduleUuid(`calendar_sync:poll-tick:${ctx.organizationId}`),
      name: 'Calendar Sync Poll Tick',
      scopeType: 'organization',
      tenantId: ctx.tenantId,
      organizationId: ctx.organizationId,
      scheduleType: 'interval',
      scheduleValue: `${pollIntervalSeconds}s`,
      targetType: 'queue',
      targetQueue: CALENDAR_SYNC_QUEUES.pollTick,
      targetPayload: { tenantId: ctx.tenantId, organizationId: ctx.organizationId },
      sourceType: 'module',
      sourceModule: 'calendar_sync',
      isEnabled: true,
      description: 'Polls active calendar connections, sweeps stale states, and reconciles channel drift.',
    })

    await scheduler.register({
      id: stableScheduleUuid(`calendar_sync:horizon-roll:${ctx.organizationId}`),
      name: 'Calendar Sync Horizon Roll & Retention',
      scopeType: 'organization',
      tenantId: ctx.tenantId,
      organizationId: ctx.organizationId,
      scheduleType: 'cron',
      scheduleValue: '0 2 * * *',
      targetType: 'queue',
      targetQueue: CALENDAR_SYNC_QUEUES.horizonRoll,
      targetPayload: { tenantId: ctx.tenantId, organizationId: ctx.organizationId },
      sourceType: 'module',
      sourceModule: 'calendar_sync',
      isEnabled: true,
      description: 'Nightly recurring-series horizon roll and external event/link retention.',
    })

    await scheduler.register({
      id: stableScheduleUuid(`calendar_sync:status-cleanup:${ctx.organizationId}`),
      name: 'Calendar Sync Interaction Status Cleanup',
      scopeType: 'organization',
      tenantId: ctx.tenantId,
      organizationId: ctx.organizationId,
      scheduleType: 'cron',
      scheduleValue: '30 3 * * *',
      targetType: 'queue',
      targetQueue: CALENDAR_SYNC_QUEUES.statusCleanup,
      targetPayload: { tenantId: ctx.tenantId, organizationId: ctx.organizationId },
      sourceType: 'module',
      sourceModule: 'calendar_sync',
      isEnabled: true,
      description: 'Removes calendar_sync_interaction_statuses rows whose interactions are hard-deleted.',
    })
  } catch (err) {
    reportTelemetryError(err, { module: 'calendar_sync', code: 'calendar_sync.schedule_registration_failed' })
    logger.warn('Failed to register calendar_sync schedules', {
      tenantId: ctx.tenantId,
      organizationId: ctx.organizationId,
      err,
    })
  }
}

export const setup: ModuleSetupConfig = {
  defaultRoleFeatures: {
    superadmin: ['calendar_sync.*'],
    admin: ['calendar_sync.view', 'calendar_sync.connect', 'calendar_sync.configure'],
    employee: ['calendar_sync.view', 'calendar_sync.connect'],
  },
  seedDefaults: ensureCalendarSyncSchedules,
  onOrganizationCreated: ensureCalendarSyncSchedules,
  async onTenantCreated(ctx) {
    // Validate config eagerly on startup/tenant init
    readCalendarSyncConfig()
    if (ctx.organizationId) {
      await ensureCalendarSyncSchedules({
        container: (ctx as { container?: never }).container,
        tenantId: ctx.tenantId,
        organizationId: ctx.organizationId,
      })
    }
  },
}

export default setup
