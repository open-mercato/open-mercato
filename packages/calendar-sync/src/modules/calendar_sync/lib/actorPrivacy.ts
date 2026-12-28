import type { PrivacyHandler, PrivacyRequest } from '@open-mercato/shared/modules/privacy'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { EntityManager, EntityName, FilterQuery } from '@mikro-orm/postgresql'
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

async function exportCalendarOwner(em: EntityManager, { scope, subject }: PrivacyRequest) {
  if (!scope.tenantId || subject?.kind !== 'auth:user' || !subject.id) return { sections: [] }
  const userId = subject.id
  async function project<Entity extends object>(
    entity: EntityName<Entity>,
    where: FilterQuery<Entity>,
    fields: (keyof Entity & string)[],
  ) {
    const rows = await findWithDecryption<Entity>(em, entity, where, { fields }, scope)
    return rows.map(row => Object.fromEntries(fields.map(field => [field, row[field]])))
  }

  const connections = await findWithDecryption<CalendarConnection>(em, CalendarConnection,
    { ...scope, userId },
    { fields: ['id', 'organizationId', 'providerKey', 'externalCalendarId', 'status', 'shareEventDetails', 'createdAt'] },
    scope,
  )
  const sections = [
    {
      key: 'calendar_sync_connections',
      records: connections.map(({ id, organizationId, providerKey, externalCalendarId, status, shareEventDetails, createdAt }) =>
        ({ id, organizationId, providerKey, externalCalendarId, status, shareEventDetails, createdAt })),
    },
    {
      key: 'calendar_sync_channel_setups',
      records: await project<CalendarChannelSetup>(CalendarChannelSetup, { ...scope, userId },
        ['channelId', 'organizationId', 'createdAt', 'lastAttemptAt']),
    },
    {
      key: 'calendar_sync_external_events',
      records: await project<CalendarExternalEvent>(CalendarExternalEvent, { ...scope, ownerUserId: userId },
        ['id', 'connectionId', 'organizationId', 'title', 'description', 'location', 'startsAt', 'endsAt', 'timezone', 'allDay', 'isPrivate']),
    },
    {
      key: 'calendar_sync_event_links',
      records: await project<CalendarEventLink>(CalendarEventLink, { ...scope, connection: { ...scope, userId } },
        ['id', 'organizationId', 'placement', 'state', 'startsAt', 'createdAt']),
    },
    {
      key: 'calendar_sync_series_identities',
      records: connections.length
        ? await project<CalendarSeriesIdentity>(CalendarSeriesIdentity,
            { ...scope, connectionId: { $in: connections.map(({ id }) => id) } },
            ['connectionId', 'organizationId', 'seriesExternalId', 'createdAt'])
        : [],
    },
  ]
  return { sections: sections.filter(section => section.records.length > 0) }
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
    exportSubject: request => exportCalendarOwner(em, request),
  }
}
