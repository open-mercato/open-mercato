import { createHash } from 'node:crypto'
import type { ModuleSetupConfig, TenantSetupContext } from '@open-mercato/shared/modules/setup'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { TRANSLATIONS_REINDEX_OUTBOX_QUEUE } from './lib/reindex-outbox'

const logger = createLogger('translations')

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

const REINDEX_OUTBOX_TICK_INTERVAL_SECONDS = 60

function stableScheduleUuid(stableKey: string): string {
  const hex = createHash('sha256').update(stableKey).digest('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

async function ensureReindexOutboxSchedule(
  container: TenantSetupContext['container'],
  tenantId: string,
): Promise<void> {
  if (!container) return
  try {
    const schedulerService = tryResolve<SchedulerServiceLike>(container, 'schedulerService')
    if (!schedulerService) return
    await schedulerService.register({
      id: stableScheduleUuid(`translations:reindex-outbox:${tenantId}`),
      name: 'Translation reindex outbox reconciliation',
      description: `Every ${REINDEX_OUTBOX_TICK_INTERVAL_SECONDS}s, replay pending translation reindex intents whose initial queue enqueue failed.`,
      scopeType: 'tenant',
      tenantId,
      scheduleType: 'interval',
      scheduleValue: `${REINDEX_OUTBOX_TICK_INTERVAL_SECONDS}s`,
      timezone: 'UTC',
      targetType: 'queue',
      targetQueue: TRANSLATIONS_REINDEX_OUTBOX_QUEUE,
      targetPayload: { scope: { tenantId } },
      sourceType: 'module',
      sourceModule: 'translations',
      isEnabled: true,
    })
  } catch (error) {
    logger.warn('Failed to register translation reindex outbox schedule', { error, tenantId })
    reportTelemetryError(error, {
      module: 'translations',
      code: 'translations.reindex_outbox_schedule_register_failed',
      attributes: { tenantId },
    })
  }
}

export const setup: ModuleSetupConfig = {
  defaultRoleFeatures: {
    admin: ['translations.*'],
    employee: ['translations.view', 'translations.manage'],
  },

  async onTenantCreated({ container, tenantId }) {
    await ensureReindexOutboxSchedule(container, tenantId)
  },

  async seedDefaults({ container, tenantId }) {
    await ensureReindexOutboxSchedule(container, tenantId)
  },
}

export default setup
