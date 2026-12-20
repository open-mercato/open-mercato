import { randomUUID } from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import { CalendarConnection, CalendarEventLink, CalendarExternalEvent, CalendarSeriesIdentity } from '../../data/entities'
import { privacy } from '../../privacy'
import { createCalendarSyncPrivacyHandler } from '../actorPrivacy'

it('counts shared event information without exporting other attendees to a person', async () => {
  const count = jest.fn(async entity => entity === CalendarEventLink ? 1 : 0)
  const handler = createCalendarSyncPrivacyHandler({ count } as unknown as EntityManager)
  const scope = { tenantId: randomUUID(), organizationId: randomUUID() }
  const subject = { kind: 'customers:person', id: randomUUID() }
  const lookup = { identifiers: [{ kind: 'person_id', value: subject.id }] }
  const request = { subject, scope, lookup }
  expect(await handler.exportSubject(request)).toEqual({ sections: [] })
  const result = await handler.countSubject!(request)
  expect(count).toHaveBeenCalledWith(CalendarEventLink, { ...scope, managedPersonIds: { $contains: [subject.id] } })
  expect(result.sections).toEqual([{ key: 'calendar_sync_event_links', records: 1 }])
})

it('only exports scoped owner data and does not advertise an erasure it cannot perform', async () => {
  const scope = { tenantId: randomUUID(), organizationId: randomUUID() }
  const subject = { kind: 'auth:user', id: randomUUID() }
  const connectionId = randomUUID()
  const find = jest.fn(async entity => {
    if (entity === CalendarConnection) return [{ id: connectionId, providerState: { token: 'private' } }]
    if (entity === CalendarExternalEvent) return [{ title: 'Meeting', attendees: [{ email: 'private' }], meetingUrl: 'private' }]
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
    { key: 'calendar_sync_external_events', records: [{ title: 'Meeting' }] },
    { key: 'calendar_sync_event_links', records: [{ placement: 'interaction' }] },
  ])
  expect(JSON.stringify(result)).not.toContain('private')
  expect(privacy.dataClasses[0].capabilities).toEqual(['export'])
  expect(handler.eraseSubject).toBeUndefined()
})
