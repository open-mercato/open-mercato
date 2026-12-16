import type { PrivacyHandler, PrivacyRequest } from '@open-mercato/shared/modules/privacy'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { EntityManager } from '@mikro-orm/postgresql'
import { createActorRetentionPrivacyHandler } from '@open-mercato/shared/modules/privacy-actor-retention'
import { CalendarChannelSetup, CalendarConnection, CalendarEventLink, CalendarExternalEvent, CalendarSeriesIdentity } from '../data/entities'

function createCalendarOwnerPrivacyHandler(em: EntityManager) {
  return createActorRetentionPrivacyHandler([
    {
      table: 'calendar_sync_connections',
      count: (scope, userId) => em.count(CalendarConnection, { ...scope, userId }),
    },
    {
      table: 'calendar_sync_channel_setups',
      count: (scope, userId) => em.count(CalendarChannelSetup, { ...scope, userId }),
    },
    {
      table: 'calendar_sync_event_links',
      count: (scope, userId) => em.count(CalendarEventLink, { ...scope, connection: { ...scope, userId } }),
    },
    {
      table: 'calendar_sync_external_events',
      count: (scope, ownerUserId) => em.count(CalendarExternalEvent, { ...scope, ownerUserId }),
    },
    {
      table: 'calendar_sync_series_identities',
      count: async (scope, userId) => {
        const connections = await findWithDecryption<CalendarConnection>(em, CalendarConnection, { ...scope, userId }, { fields: ['id'] }, scope)
        return connections.length
          ? em.count(CalendarSeriesIdentity, { ...scope, connectionId: { $in: connections.map(({ id }) => id) } })
          : 0
      },
    },
  ])
}

function createCalendarParticipantPrivacyHandler(em: EntityManager) {
  return createActorRetentionPrivacyHandler([
    {
      table: 'calendar_sync_event_links',
      count: (scope, personId) => em.count(CalendarEventLink, { ...scope, managedPersonIds: { $contains: [personId] } }),
    },
    {
      table: 'calendar_sync_external_events',
      count: (scope, personId) => em.count(CalendarExternalEvent, {
        ...scope,
        link: { ...scope, managedPersonIds: { $contains: [personId] } },
      }),
    },
  ], { subjectKind: 'customers:person', identifierKind: 'person_id' })
}

export function createCalendarSyncPrivacyHandler(em: EntityManager): PrivacyHandler {
  const owner = createCalendarOwnerPrivacyHandler(em)
  const participant = createCalendarParticipantPrivacyHandler(em)
  const handler = (request: PrivacyRequest) => request.subject?.kind === 'customers:person' ? participant : owner
  return {
    async findSubjects(scope, lookup) {
      return [...await owner.findSubjects(scope, lookup), ...await participant.findSubjects(scope, lookup)]
    },
    countSubject: (request) => handler(request).countSubject(request),
    exportSubject: () => owner.exportSubject(),
    eraseSubject: (request, options) => handler(request).eraseSubject(request, options),
  }
}
