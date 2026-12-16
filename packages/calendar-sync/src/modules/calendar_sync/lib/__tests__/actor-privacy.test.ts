import { randomUUID } from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import { CalendarEventLink } from '../../data/entities'
import { createCalendarSyncPrivacyHandler } from '../actorPrivacy'

it('retains shared event information without exporting other attendees to a person', async () => {
  const count = jest.fn(async entity => entity === CalendarEventLink ? 1 : 0)
  const handler = createCalendarSyncPrivacyHandler({ count } as unknown as EntityManager)
  const scope = { tenantId: randomUUID(), organizationId: randomUUID() }
  const subject = { kind: 'customers:person', id: randomUUID() }
  const lookup = { identifiers: [{ kind: 'person_id', value: subject.id }] }
  const request = { subject, scope, lookup }
  expect(await handler.exportSubject(request)).toEqual({ sections: [] })
  const result = await handler.eraseSubject!(request, { dryRun: true, mode: 'hard_delete' })
  expect(count).toHaveBeenCalledWith(CalendarEventLink, { ...scope, managedPersonIds: { $contains: [subject.id] } })
  expect(result.retained).toMatchObject([{ table: 'calendar_sync_event_links', reason: 'other_party', count: 1 }])
  expect(result.blockers).toMatchObject([{ table: 'calendar_sync_event_links', reason: 'referential_integrity' }])
})
