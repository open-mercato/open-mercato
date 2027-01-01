import { randomUUID } from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import { CalendarConnection, CalendarEventLink, CalendarExternalEvent, CalendarSeriesIdentity } from '../../data/entities'
import { privacy } from '../../privacy'
import { createCalendarSyncPrivacyHandler } from '../actorPrivacy'

it('counts shared event information without exporting other attendees to a person', async () => {
  const count = jest.fn(async entity => entity === CalendarEventLink ? 1 : 0)
  const linkId = randomUUID()
  const find = jest.fn(async entity => entity === CalendarEventLink ? [{ id: linkId }] : [{
    id: randomUUID(), attendees: [{ email: 'other@example.test' }], title: 'Private', organizerEmail: 'owner@example.test',
  }])
  const handler = createCalendarSyncPrivacyHandler({ count, find } as unknown as EntityManager)
  const scope = { tenantId: randomUUID(), organizationId: randomUUID() }
  const subject = { kind: 'customers:person', id: randomUUID() }
  const lookup = { identifiers: [{ kind: 'person_id', value: subject.id }] }
  const request = { subject, scope, lookup }
  const exported = await handler.exportSubject(request)
  expect(exported.sections[0]).toMatchObject({ key: 'calendar_sync_event_links', records: [{ id: linkId, personId: subject.id }] })
  expect(JSON.stringify(exported)).not.toContain('example.test')
  expect(JSON.stringify(exported)).not.toContain('Private')
  const result = await handler.countSubject!(request)
  expect(count).toHaveBeenCalledWith(CalendarEventLink, { ...scope, managedPersonIds: { $contains: [subject.id] } })
  expect(result.sections).toEqual([{ key: 'calendar_sync_event_links', records: 1 }])
})

it('exports the scoped owner meeting fields without provider state', async () => {
  const scope = { tenantId: randomUUID(), organizationId: randomUUID() }
  const subject = { kind: 'auth:user', id: randomUUID() }
  const connectionId = randomUUID()
  const find = jest.fn(async entity => {
    if (entity === CalendarConnection) return [{ id: connectionId, providerState: { token: 'private' } }]
    if (entity === CalendarExternalEvent) return [{ title: 'Meeting', attendees: [{ email: 'guest@example.test' }], meetingUrl: 'https://meet.example.test', organizerEmail: 'owner@example.test', meetingDetails: { notes: 'Agenda' } }]
    if (entity === CalendarEventLink) return [{ placement: 'interaction', managedPersonIds: ['private'] }]
    return []
  })
  const handler = createCalendarSyncPrivacyHandler({ find } as unknown as EntityManager)
  const result = await handler.exportSubject({ subject, scope, lookup: {} })
  expect(find).toHaveBeenCalledWith(CalendarConnection, { ...scope, userId: subject.id }, expect.anything())
  expect(find).toHaveBeenCalledWith(CalendarEventLink, { ...scope, connection: { ...scope, userId: subject.id } }, expect.anything())
  expect(find).toHaveBeenCalledWith(CalendarExternalEvent, { ...scope, ownerUserId: subject.id }, expect.anything())
  expect(find).toHaveBeenCalledWith(CalendarSeriesIdentity, { ...scope, connectionId: { $in: [connectionId] } }, expect.anything())
  expect(result.sections).toMatchObject([
    { key: 'calendar_sync_connections', records: [{ id: connectionId }] },
    { key: 'calendar_sync_external_events', records: [{
      title: 'Meeting', attendees: [{ email: 'guest@example.test' }], meetingUrl: 'https://meet.example.test',
      organizerEmail: 'owner@example.test', meetingDetails: { notes: 'Agenda' },
    }] },
    { key: 'calendar_sync_event_links', records: [{ placement: 'interaction' }] },
  ])
  expect(JSON.stringify(result)).not.toContain('private')
  expect(privacy.dataClasses[0].capabilities).toEqual(['export', 'erase'])
})

it('previews and erases one CRM guest without altering other guests or their calendar', async () => {
  const scope = { tenantId: randomUUID(), organizationId: randomUUID() }
  const subject = { kind: 'customers:person', id: randomUUID() }
  const request = { subject, scope, lookup: { emails: ['guest@example.test'] } }
  const other = randomUUID()
  const link = { ...scope, id: randomUUID(), managedPersonIds: [subject.id, other], attendeeEmailHashes: [] }
  const event = {
    ...scope, id: randomUUID(), title: 'Meeting', organizerEmail: 'Guest@Example.test',
    attendees: [{ email: 'guest@example.test' }, { email: 'other@example.test' }],
  }
  const find = jest.fn(async entity => entity === CalendarEventLink ? [link] : [event])
  const flush = jest.fn()
  const em = { find, flush, fork: jest.fn().mockReturnThis(), transactional: jest.fn((run) => run(em)) }
  const handler = createCalendarSyncPrivacyHandler(em as unknown as EntityManager)
  const exported = await handler.exportSubject(request)
  expect(JSON.stringify(exported)).toContain('guest@example.test')
  expect(JSON.stringify(exported)).not.toContain('other@example.test')
  expect((await handler.eraseSubject!(request, { dryRun: true })).anonymized).toBe(2)
  expect(link.managedPersonIds).toContain(subject.id)
  expect(flush).not.toHaveBeenCalled()
  const result = await handler.eraseSubject!(request, { dryRun: false })
  expect(result.anonymized).toBe(2)
  expect(link.managedPersonIds).toEqual([other])
  expect(event).toMatchObject({ organizerEmail: null, title: 'Meeting', attendees: [{ email: 'other@example.test' }] })
  expect(flush).toHaveBeenCalledTimes(1)
})
