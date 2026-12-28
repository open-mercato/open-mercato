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

type InteractionItem = {
  id: string
  body?: string | null
  bodyFormat?: string | null
}

async function fetchInteraction(
  request: Parameters<typeof apiRequest>[0],
  token: string,
  personId: string,
  interactionId: string,
): Promise<InteractionItem | undefined> {
  const response = await apiRequest(
    request,
    'GET',
    `${INTERACTIONS_PATH}?entityId=${personId}&includeLinked=true&limit=100`,
    { token },
  )
  expect(response.status()).toBe(200)
  const payload = await readJsonSafe<{ items?: InteractionItem[] }>(response)
  return payload?.items?.find((item) => item.id === interactionId)
}

test.describe('TC-CALSYNC-007 promoted calendar events persist and retain text bodyFormat', () => {
  test('sets bodyFormat to text on promote and preserves it across body edits without bodyFormat', async ({
    request,
  }) => {
    const token = await getAuthToken(request, 'admin')
    const { tenantId, organizationId, userId } = getTokenScope(token)
    const connectionId = randomUUID()
    const linkId = randomUUID()
    const eventId = randomUUID()
    const stamp = Date.now()
    const initialDescription = `Agenda ${stamp}\n<div id="calsync-marker-${stamp}" title="scan">m</div>`
    const editedDescription = `Edited agenda ${stamp}\n<div id="calsync-marker-${stamp}" title="scan">m</div>`
    let personId: string | null = null
    let promotedInteractionId: string | null = null
    let markdownNoteId: string | null = null

    try {
      const attendeeEmail = `calsync-bodyfmt-${stamp}@example.test`
      personId = await createPersonFixture(request, token, {
        firstName: 'Calendar',
        lastName: `Format ${stamp}`,
        displayName: `Calendar Format ${stamp}`,
        primaryEmail: attendeeEmail,
      })

      await withClient(async (client) => {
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
              starts_at, ends_at, title, description, attendees, attendee_count)
           values ($1, $2, $3, $4, $5, $6, 'fixture', 'meeting',
                   now() + interval '1 day', now() + interval '1 day 30 minutes', $7, $8, $9::jsonb, 1)`,
          [
            eventId,
            tenantId,
            organizationId,
            linkId,
            connectionId,
            userId,
            `External invite ${stamp}`,
            initialDescription,
            JSON.stringify([
              {
                name: `Calendar Format ${stamp}`,
                email: attendeeEmail,
                status: 'accepted',
                isOrganizer: false,
                isResource: false,
              },
            ]),
          ],
        )
      })

      const promoteRes = await apiRequest(request, 'POST', `/api/calendar_sync/events/${eventId}/promote`, {
        token,
        data: {},
      })
      expect(promoteRes.status()).toBe(200)
      promotedInteractionId = expectId(
        (await readJsonSafe<{ interactionId?: string }>(promoteRes))?.interactionId,
        'Promoted interaction id',
      )

      const promoted = await fetchInteraction(request, token, personId, promotedInteractionId)
      expect(promoted).toMatchObject({
        id: promotedInteractionId,
        body: initialDescription,
        bodyFormat: 'text',
      })

      // Simulate ScheduleActivityDialog editing a meeting: sends updated body without bodyFormat
      const editRes = await apiRequest(request, 'PUT', INTERACTIONS_PATH, {
        token,
        data: {
          id: promotedInteractionId,
          body: editedDescription,
        },
      })
      expect(editRes.status()).toBe(200)

      const afterEdit = await fetchInteraction(request, token, personId, promotedInteractionId)
      expect(afterEdit).toMatchObject({
        id: promotedInteractionId,
        body: editedDescription,
        bodyFormat: 'text',
      })

      // Clearing the body still clears bodyFormat to null
      const clearRes = await apiRequest(request, 'PUT', INTERACTIONS_PATH, {
        token,
        data: {
          id: promotedInteractionId,
          body: null,
        },
      })
      expect(clearRes.status()).toBe(200)

      const afterClear = await fetchInteraction(request, token, personId, promotedInteractionId)
      expect(afterClear).toMatchObject({
        id: promotedInteractionId,
        body: null,
        bodyFormat: null,
      })

      // Existing markdown behavior remains unchanged: body edit without bodyFormat clears markdown to null
      const noteRes = await apiRequest(request, 'POST', INTERACTIONS_PATH, {
        token,
        data: {
          entityId: personId,
          interactionType: 'note',
          title: `Markdown note ${stamp}`,
          body: '**Initial**',
          bodyFormat: 'markdown',
        },
      })
      expect(noteRes.status()).toBe(201)
      markdownNoteId = expectId((await readJsonSafe<{ id?: string }>(noteRes))?.id, 'Markdown note id')

      const noteEditRes = await apiRequest(request, 'PUT', INTERACTIONS_PATH, {
        token,
        data: {
          id: markdownNoteId,
          body: 'Updated by legacy client',
        },
      })
      expect(noteEditRes.status()).toBe(200)

      const noteAfterEdit = await fetchInteraction(request, token, personId, markdownNoteId)
      expect(noteAfterEdit).toMatchObject({
        id: markdownNoteId,
        body: 'Updated by legacy client',
        bodyFormat: null,
      })
    } finally {
      await withClient(async (client) => {
        await client.query(
          'delete from calendar_sync_connections where id = $1 and tenant_id = $2 and organization_id = $3',
          [connectionId, tenantId, organizationId],
        )
        if (promotedInteractionId) {
          await client.query(
            'delete from calendar_sync_interaction_statuses where interaction_id = $1 and tenant_id = $2 and organization_id = $3',
            [promotedInteractionId, tenantId, organizationId],
          )
        }
      })
      await deleteEntityIfExists(request, token, INTERACTIONS_PATH, promotedInteractionId)
      await deleteEntityIfExists(request, token, INTERACTIONS_PATH, markdownNoteId)
      await deleteEntityIfExists(request, token, PEOPLE_PATH, personId)
    }
  })
})
