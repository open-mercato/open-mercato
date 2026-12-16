import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { createPersonFixture, deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { expectId, getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = {
  dependsOnModules: ['calendar_sync', 'customers'],
}

const INTERACTIONS_PATH = '/api/customers/interactions'
const PEOPLE_PATH = '/api/customers/people'

test.describe('TC-CALSYNC-004 external events query, promotion 404, and interaction link guards', () => {
  test('validates /api/calendar_sync/events window, rejects non-syncable task link with 409, and serves meeting link state', async ({
    request,
  }) => {
    const token = await getAuthToken(request, 'admin')
    const stamp = Date.now()
    let personId: string | null = null
    let taskId: string | null = null
    let meetingId: string | null = null

    try {
      // Missing window parameters -> 400
      const badEventsRes = await apiRequest(request, 'GET', '/api/calendar_sync/events', { token })
      expect(badEventsRes.status()).toBe(400)

      // Valid window -> 200 with structured items array
      const from = new Date(Date.now() - 24 * 3600 * 1000).toISOString()
      const to = new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString()
      const eventsRes = await apiRequest(
        request,
        'GET',
        `/api/calendar_sync/events?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`,
        { token },
      )
      expect(eventsRes.status()).toBe(200)
      const eventsBody = await readJsonSafe<{ items?: unknown[] }>(eventsRes)
      expect(Array.isArray(eventsBody?.items)).toBe(true)

      // Unknown external event detail & promote -> 404
      const missingExternalId = randomUUID()
      const detailRes = await apiRequest(request, 'GET', `/api/calendar_sync/events/${missingExternalId}`, { token })
      expect(detailRes.status()).toBe(404)

      const promoteRes = await apiRequest(request, 'POST', `/api/calendar_sync/events/${missingExternalId}/promote`, {
        token,
        data: { confirmPrivate: false },
      })
      expect(promoteRes.status()).toBe(404)

      // Create person + task + meeting
      personId = await createPersonFixture(request, token, {
        firstName: 'Link',
        lastName: `Guard ${stamp}`,
        displayName: `Link Guard ${stamp}`,
        primaryEmail: `link-guard-${stamp}@example.test`,
      })

      const taskRes = await apiRequest(request, 'POST', INTERACTIONS_PATH, {
        token,
        data: {
          interactionType: 'task',
          title: `Non-syncable task ${stamp}`,
          entityId: personId,
        },
      })
      expect(taskRes.status()).toBe(201)
      taskId = expectId((await readJsonSafe<{ id?: unknown }>(taskRes))?.id, 'Task id')

      // Task interaction -> 409 kind_not_syncable
      const taskLinkGet = await apiRequest(request, 'GET', `/api/calendar_sync/interactions/${taskId}/link`, { token })
      expect(taskLinkGet.status()).toBe(409)
      const taskLinkBody = await readJsonSafe<{ code?: string }>(taskLinkGet)
      expect(taskLinkBody?.code).toBe('kind_not_syncable')

      const meetingRes = await apiRequest(request, 'POST', INTERACTIONS_PATH, {
        token,
        data: {
          interactionType: 'meeting',
          title: `Syncable meeting ${stamp}`,
          entityId: personId,
          scheduledAt: new Date(Date.now() + 2 * 3600 * 1000).toISOString(),
          durationMinutes: 30,
        },
      })
      expect(meetingRes.status()).toBe(201)
      meetingId = expectId((await readJsonSafe<{ id?: unknown }>(meetingRes))?.id, 'Meeting id')

      // Meeting interaction -> 200 with link metadata
      const meetingLinkGet = await apiRequest(
        request,
        'GET',
        `/api/calendar_sync/interactions/${meetingId}/link`,
        { token },
      )
      expect(meetingLinkGet.status()).toBe(200)
      const meetingLinkBody = await readJsonSafe<{ connections?: unknown[]; link?: unknown }>(meetingLinkGet)
      expect(Array.isArray(meetingLinkBody?.connections)).toBe(true)
    } finally {
      await deleteEntityIfExists(request, token, INTERACTIONS_PATH, meetingId)
      await deleteEntityIfExists(request, token, INTERACTIONS_PATH, taskId)
      await deleteEntityIfExists(request, token, PEOPLE_PATH, personId)
    }
  })
})

test('TC-CALSYNC-004 promotes two matched attendees through the CRM command and preserves RSVP', async ({ request }) => {
  const token = await getAuthToken(request, 'admin')
  const { tenantId, organizationId, userId } = getTokenScope(token)
  const connectionId = randomUUID()
  const linkId = randomUUID()
  const eventId = randomUUID()
  const people: string[] = []
  const attendees = ['Alice', 'Bob'].map((name, index) => ({
    name, email: `${name.toLowerCase()}-${eventId}@example.test`,
    status: index === 0 ? 'accepted' : 'tentative', isOrganizer: false, isResource: false,
  }))
  let meetingId: string | null = null
  try {
    for (const attendee of attendees) {
      people.push(await createPersonFixture(request, token, {
        firstName: attendee.name, lastName: eventId, displayName: `${attendee.name} ${eventId}`, primaryEmail: attendee.email,
      }))
    }
    await withClient(async client => {
      await client.query(
        `insert into calendar_sync_connections (id, tenant_id, organization_id, user_id, channel_id, provider_key, external_calendar_id)
         values ($1, $2, $3, $4, gen_random_uuid(), 'fixture', 'primary')`,
        [connectionId, tenantId, organizationId, userId],
      )
      await client.query(
        `insert into calendar_sync_event_links
           (id, tenant_id, organization_id, connection_id, provider_key, placement, origin, external_event_id, ical_uid, is_organizer)
         values ($1, $2, $3, $4, 'fixture', 'external', 'provider', $5, $5, true)`,
        [linkId, tenantId, organizationId, connectionId, eventId],
      )
      await client.query(
        `insert into calendar_sync_external_events
           (id, tenant_id, organization_id, link_id, connection_id, owner_user_id, provider_key, kind,
            starts_at, ends_at, title, attendees, attendee_count)
         values ($1, $2, $3, $4, $5, $6, 'fixture', 'meeting',
                 now() + interval '1 day', now() + interval '1 day 30 minutes', 'Two attendees', $7::jsonb, 2)`,
        [eventId, tenantId, organizationId, linkId, connectionId, userId, JSON.stringify(attendees)],
      )
    })
    const promoted = await apiRequest(request, 'POST', `/api/calendar_sync/events/${eventId}/promote`, { token, data: {} })
    expect(promoted.status()).toBe(200)
    meetingId = expectId((await readJsonSafe<{ interactionId?: string }>(promoted))?.interactionId, 'Promoted meeting id')
    const response = await apiRequest(request, 'GET', `${INTERACTIONS_PATH}?entityId=${people[0]}&includeLinked=true`, { token })
    expect(response.status()).toBe(200)
    const result = await readJsonSafe<{ items: Array<{
      id: string
      entityId: string
      linkedEntities: Array<{ id: string; type: string; label: string }>
      participants: Array<{ email?: string; role?: string; rsvpStatus?: string }>
    }> }>(response)
    const meeting = result?.items.find(entry => entry.id === meetingId)
    expect(meeting?.linkedEntities).toEqual([expect.objectContaining({ type: 'person', label: expect.stringContaining(eventId) })])
    expect([meeting?.entityId, meeting?.linkedEntities[0].id].sort()).toEqual([...people].sort())
    for (const attendee of attendees) {
      expect(meeting?.participants).toContainEqual(expect.objectContaining({
        email: attendee.email, role: 'attendee', rsvpStatus: attendee.status,
      }))
    }
  } finally {
    await withClient(async client => {
      await client.query('delete from calendar_sync_connections where id = $1 and tenant_id = $2 and organization_id = $3', [connectionId, tenantId, organizationId])
      await client.query('delete from calendar_sync_interaction_statuses where interaction_id = $1 and tenant_id = $2 and organization_id = $3', [meetingId, tenantId, organizationId])
    })
    await deleteEntityIfExists(request, token, INTERACTIONS_PATH, meetingId)
    for (const personId of people) await deleteEntityIfExists(request, token, PEOPLE_PATH, personId)
  }
})
