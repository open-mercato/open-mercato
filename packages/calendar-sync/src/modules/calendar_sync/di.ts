import { asScopedService } from '@open-mercato/shared/lib/di/process-registrar'
import { createCalendarSyncPrivacyHandler } from './lib/actorPrivacy'
import { registerCalendarSyncCustomerMergeParticipant } from './lib/customer-merge-participant'
import { asValue } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import type { OptimisticLockCurrentReader } from '@open-mercato/shared/lib/crud/optimistic-lock'
import { registerOptimisticLockReaders } from '@open-mercato/shared/lib/crud/optimistic-lock-store'
import {
  CalendarChannelSetup,
  CalendarConnection,
  CalendarEventLink,
  CalendarExternalEvent,
  CalendarInteractionStatus,
  CalendarSeriesIdentity,
  CalendarSyncSettings,
} from './data/entities'

const readConnectionSettingsUpdatedAt: OptimisticLockCurrentReader = async (
  em: EntityManager,
  { resourceId, tenantId, organizationId },
) => {
  const row = await em.findOne(
    CalendarConnection,
    {
      id: resourceId,
      tenantId,
      ...(organizationId ? { organizationId } : {}),
      deletedAt: null,
    },
    { fields: ['settingsUpdatedAt'] as const },
  )
  return row?.settingsUpdatedAt instanceof Date ? row.settingsUpdatedAt.toISOString() : null
}

const readEventLinkIntentUpdatedAt: OptimisticLockCurrentReader = async (
  em: EntityManager,
  { resourceId, tenantId, organizationId },
) => {
  const row = await em.findOne(
    CalendarEventLink,
    {
      id: resourceId,
      tenantId,
      ...(organizationId ? { organizationId } : {}),
      deletedAt: null,
    },
    { fields: ['intentUpdatedAt'] as const },
  )
  return row?.intentUpdatedAt instanceof Date ? row.intentUpdatedAt.toISOString() : null
}

const readSyncSettingsUpdatedAt: OptimisticLockCurrentReader = async (
  em: EntityManager,
  { resourceId, tenantId, organizationId },
) => {
  const row = await em.findOne(
    CalendarSyncSettings,
    {
      id: resourceId,
      tenantId,
      ...(organizationId ? { organizationId } : {}),
      deletedAt: null,
    },
    { fields: ['updatedAt'] as const },
  )
  return row?.updatedAt instanceof Date ? row.updatedAt.toISOString() : null
}

registerCalendarSyncCustomerMergeParticipant()

registerOptimisticLockReaders({
  'calendar_sync.connection': readConnectionSettingsUpdatedAt,
  'calendar_sync.event_link': readEventLinkIntentUpdatedAt,
  'calendar_sync.settings': readSyncSettingsUpdatedAt,
})

export function register(container: AppContainer): void {
  container.register({
    calendarSyncPrivacyHandler: asScopedService((scope) => createCalendarSyncPrivacyHandler(scope.resolve<EntityManager>('em'))),
    CalendarConnection: asValue(CalendarConnection),
    CalendarEventLink: asValue(CalendarEventLink),
    CalendarExternalEvent: asValue(CalendarExternalEvent),
    CalendarChannelSetup: asValue(CalendarChannelSetup),
    CalendarSeriesIdentity: asValue(CalendarSeriesIdentity),
    CalendarInteractionStatus: asValue(CalendarInteractionStatus),
    CalendarSyncSettings: asValue(CalendarSyncSettings),
  })
}
