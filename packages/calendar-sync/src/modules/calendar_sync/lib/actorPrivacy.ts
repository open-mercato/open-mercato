import type { CustomerPersonEmailMatcher } from '@open-mercato/core/modules/customers/lib/personEmailMatcher'
import { attendeeLookupCandidates } from './content-hash'
import { resolveEffectiveEraseMode, type PrivacyEraseOptions, type PrivacyEraseResult, type PrivacyHandler, type PrivacyRequest } from '@open-mercato/shared/modules/privacy'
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

function createCalendarParticipantPrivacyHandler(em: EntityManager, where?: FilterQuery<CalendarEventLink>) {
  return createActorRetentionPrivacyHandler([
    {
      table: 'calendar_sync_event_links',
      count: (scope, personId) => em.count(CalendarEventLink, where ?? { ...scope, managedPersonIds: { $contains: [personId] } }),
    },
    {
      table: 'calendar_sync_external_events',
      count: (scope, personId) => em.count(CalendarExternalEvent, {
        ...scope,
        link: where ?? { ...scope, managedPersonIds: { $contains: [personId] } },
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
        ['id', 'connectionId', 'organizationId', 'title', 'description', 'location', 'meetingUrl', 'organizerEmail',
          'attendees', 'meetingDetails', 'startsAt', 'endsAt', 'timezone', 'allDay', 'isPrivate']),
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

type PersonEmailReader = Pick<CustomerPersonEmailMatcher, 'getPrimaryEmails'>

async function participantScope({ subject, scope, lookup }: PrivacyRequest, matcher?: PersonEmailReader) {
  if (!subject?.id) throw new Error('[internal] Missing calendar participant')
  const emails = new Set((lookup.emails ?? []).map(value => value.trim().toLowerCase()).filter(Boolean))
  if (matcher && subject?.kind === 'customers:person' && scope.organizationId) {
    const known = await matcher.getPrimaryEmails([subject.id], { tenantId: scope.tenantId, organizationId: scope.organizationId })
    const email = known.get(subject.id)
    if (email) emails.add(email.trim().toLowerCase())
  }
  const hashes = new Set([...emails].flatMap(attendeeLookupCandidates))
  const where: FilterQuery<CalendarEventLink> = {
    ...scope,
    $or: [
      { managedPersonIds: { $contains: [subject.id] } },
      ...(hashes.size ? [{ attendeeEmailHashes: { $overlap: [...hashes] } }] : []),
    ],
  }
  return { where, hashes, emails }
}

async function exportCalendarParticipant(em: EntityManager, request: PrivacyRequest, matcher?: PersonEmailReader) {
  const { scope, subject } = request
  if (!scope.tenantId || !subject?.id) return { sections: [] }
  const { where, emails } = await participantScope(request, matcher)
  const links = await findWithDecryption(em, CalendarEventLink, where, { fields: ['id', 'organizationId'] }, scope)
  if (!links.length) return { sections: [] }
  const events = await findWithDecryption(em, CalendarExternalEvent, {
    ...scope, link: { $in: links.map(link => link.id) },
  }, { fields: ['id', 'organizationId', 'attendees', 'organizerEmail'] }, scope)
  // The participant is not entitled to another owner's calendar or guest list.
  return { sections: [
    { key: 'calendar_sync_event_links', records: links.map(({ id, organizationId }) => ({ id, organizationId, personId: subject.id })) },
    { key: 'calendar_sync_external_events', records: events.map(({ id, organizationId, attendees, organizerEmail }) => ({
      id, organizationId,
      attendees: (attendees ?? []).filter(person => emails.has(person.email.trim().toLowerCase())),
      organizerEmail: organizerEmail && emails.has(organizerEmail.trim().toLowerCase()) ? organizerEmail : null,
    })) },
  ].filter(section => section.records.length) }
}

async function anonymizeCalendarRecords(
  em: EntityManager, request: PrivacyRequest, options: PrivacyEraseOptions, matcher?: PersonEmailReader,
): Promise<PrivacyEraseResult> {
  const { scope, subject } = request
  const result: PrivacyEraseResult = { deleted: 0, anonymized: 0, retained: [], touched: [], filesToDelete: [] }
  if (!scope.tenantId || !subject?.id || !['auth:user', 'customers:person'].includes(subject.kind)) return result
  const owner = subject.kind === 'auth:user'
  const participant = owner ? null : await participantScope(request, matcher)
  const links = await findWithDecryption(em, CalendarEventLink, participant?.where ?? {
    ...scope, connection: { ...scope, userId: subject.id },
  }, undefined, scope)
  const events = owner || links.length ? await findWithDecryption(em, CalendarExternalEvent, {
    ...scope,
    ...(owner ? { ownerUserId: subject.id } : { link: { $in: links.map(link => link.id) } }),
  }, undefined, scope) : []

  if (owner) {
    // Connection identifiers must remain intact for provider cleanup and shared handover.
    const counts = await createCalendarOwnerPrivacyHandler(em).countSubject(request)
    result.retained = counts.sections.filter(({ key }) =>
      key === 'calendar_sync_connections' || key === 'calendar_sync_channel_setups' || key === 'calendar_sync_series_identities',
    ).map(({ key, records }) => ({
      table: key, count: records, reason: 'other_party', retainedUntil: null,
      disposition: 'retained_personal_data', subject, requiresRootRef: subject,
    }))
  }
  for (const link of links) {
    result.touched.push({ entityType: 'calendar_sync:calendar_event_link', recordId: link.id, organizationId: link.organizationId })
    if (!options.dryRun) {
      link.managedPersonIds = owner ? null : (link.managedPersonIds ?? []).filter(id => id !== subject.id)
      link.attendeeEmailHashes = owner ? [] : link.attendeeEmailHashes.filter(hash => !participant?.hashes.has(hash))
      link.autoPromoteSuppressedHashes = owner ? null : link.autoPromoteSuppressedHashes?.filter(hash => !participant?.hashes.has(hash))
      if (owner) link.htmlLink = null
    }
  }
  for (const event of events) {
    const others = (event.attendees ?? []).filter(person => !participant?.emails.has(person.email.trim().toLowerCase()))
    const isOrganizer = event.organizerEmail && participant?.emails.has(event.organizerEmail.trim().toLowerCase())
    if (!owner && !isOrganizer && others.length === (event.attendees?.length ?? 0)) continue
    result.touched.push({ entityType: 'calendar_sync:calendar_external_event', recordId: event.id, organizationId: event.organizationId })
    if (!options.dryRun) {
      if (owner || isOrganizer) event.organizerEmail = null
      event.attendees = owner ? null : others
      event.attendeeCount = owner ? 0 : others.length
      if (owner) {
        event.title = null
        event.description = null
        event.location = null
        event.meetingUrl = null
        event.meetingDetails = null
        event.htmlLink = null
      }
    }
  }
  if (!options.dryRun && result.touched.length) await em.flush()
  result.anonymized = result.touched.length
  result.anonymizedRefs = result.touched
  return result
}

export function createCalendarSyncPrivacyHandler(em: EntityManager, matcher?: PersonEmailReader): PrivacyHandler {
  const owner = createCalendarOwnerPrivacyHandler(em)
  const participant = createCalendarParticipantPrivacyHandler(em)
  const handler = async (request: PrivacyRequest) => {
    if (request.subject?.kind !== 'customers:person') return owner
    if (!request.scope.tenantId || !request.subject.id) return participant
    const { where, hashes } = await participantScope(request, matcher)
    return hashes.size ? createCalendarParticipantPrivacyHandler(em, where) : participant
  }
  return {
    async findSubjects(scope, lookup) {
      return [...await owner.findSubjects(scope, lookup), ...await participant.findSubjects(scope, lookup)]
    },
    countSubject: async request => (await handler(request)).countSubject(request),
    exportSubject: request => request.subject?.kind === 'customers:person'
      ? exportCalendarParticipant(em, request, matcher)
      : exportCalendarOwner(em, request),
    async eraseSubject(request, options) {
      if (resolveEffectiveEraseMode(options) === 'hard_delete' && !options.fallbackToAnonymize) {
        return (await handler(request)).eraseSubject(request, options)
      }
      const run = (tx: EntityManager) => anonymizeCalendarRecords(tx, request, options, matcher)
      if (options.dryRun) return run(em)
      if (options.execution?.withReceipt) return options.execution.withReceipt('erase', run)
      return em.fork().transactional(run)
    },
  }
}
