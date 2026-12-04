import { createHash } from 'node:crypto'
import { tryResolve, type SoftResolver } from '@open-mercato/shared/lib/di/tryResolve'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { CONTACTS_IMPORT_RETENTION_QUEUE } from './contacts-import-queue'
import type { ContactImportScope } from './contact-import-store'

export const CONTACTS_IMPORT_RETENTION_SCHEDULE_CRON = '30 3 * * *'
export const CONTACTS_IMPORT_RETENTION_SOURCE_MODULE = 'channel_ms365'

export type ContactsImportRetentionScheduleOutcome = 'registered' | 'exists' | 'unavailable' | 'failed'

type SchedulerServiceLike = {
  exists: (scheduleId: string) => Promise<boolean>
  register: (registration: {
    id: string
    name: string
    description?: string
    scopeType: 'organization'
    tenantId: string
    organizationId: string
    scheduleType: 'cron'
    scheduleValue: string
    timezone: string
    targetType: 'queue'
    targetQueue: string
    targetPayload: Record<string, unknown>
    sourceType: 'module'
    sourceModule: string
    isEnabled: boolean
  }) => Promise<void>
}

const logger = createLogger('channel_ms365').child({ component: 'contacts-import-retention-schedule' })

export function contactsImportRetentionScheduleId(scope: ContactImportScope): string {
  const digest = createHash('sha256')
    .update(`channel_ms365:contacts-import-retention:${scope.tenantId}:${scope.organizationId}`)
    .digest()
  const bytes = Buffer.from(digest.subarray(0, 16))
  bytes[6] = (bytes[6] & 0x0f) | 0x50
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = bytes.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

function isSchedulerServiceLike(value: unknown): value is SchedulerServiceLike {
  if (!value || typeof value !== 'object') return false
  const candidate = value as Partial<SchedulerServiceLike>
  return typeof candidate.exists === 'function' && typeof candidate.register === 'function'
}

export async function ensureContactsImportRetentionSchedule(
  container: SoftResolver,
  scope: ContactImportScope,
): Promise<ContactsImportRetentionScheduleOutcome> {
  try {
    const schedulerService = tryResolve<unknown>(container, 'schedulerService')
    if (!isSchedulerServiceLike(schedulerService)) return 'unavailable'
    const scheduleId = contactsImportRetentionScheduleId(scope)
    if (await schedulerService.exists(scheduleId)) return 'exists'
    await schedulerService.register({
      id: scheduleId,
      name: 'Microsoft 365 contacts import retention',
      description:
        'Daily. Reconciles stale contacts imports, deletes finished imports older than 180 days and pending import links older than 30 days.',
      scopeType: 'organization',
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      scheduleType: 'cron',
      scheduleValue: CONTACTS_IMPORT_RETENTION_SCHEDULE_CRON,
      timezone: 'UTC',
      targetType: 'queue',
      targetQueue: CONTACTS_IMPORT_RETENTION_QUEUE,
      targetPayload: { tenantId: scope.tenantId, organizationId: scope.organizationId },
      sourceType: 'module',
      sourceModule: CONTACTS_IMPORT_RETENTION_SOURCE_MODULE,
      isEnabled: true,
    })
    return 'registered'
  } catch (error) {
    logger.warn('Failed to register the contacts import retention schedule', {
      err: error,
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
    })
    getTelemetryRuntime()?.reportError(error, {
      module: 'channel_ms365',
      code: 'channel_ms365.contacts_retention_schedule_failed',
    })
    return 'failed'
  }
}
