import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { createPersonFixture, deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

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
