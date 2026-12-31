import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { createPersonFixture, deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { expectId, getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = {
  dependsOnModules: ['calendar_sync', 'customers'],
}

const INTERACTIONS_PATH = '/api/customers/interactions'
const PEOPLE_PATH = '/api/customers/people'

test('TC-CRM-101: promoted calendar meeting renders HTML-like text in plain textarea and keeps text bodyFormat across edits', async ({
  page,
  request,
}) => {
  const token = await getAuthToken(request, 'admin')
  const { tenantId, organizationId, userId } = getTokenScope(token)
  const connectionId = randomUUID()
  const linkId = randomUUID()
  const eventId = randomUUID()
  const stamp = Date.now()
  const markerId = `calsync-marker-${stamp}`
  const title = `External invite ${stamp}`
  const initialDescription = `Agenda ${stamp}\n<div id="${markerId}" title="scan">m</div>`
  const editedDescription = `Updated agenda ${stamp}\n<div id="${markerId}" title="scan">m</div>`
  let personId: string | null = null
  let meetingId: string | null = null

  try {
    const attendeeEmail = `calsync-ui-${stamp}@example.test`
    personId = await createPersonFixture(request, token, {
      firstName: 'Calendar',
      lastName: `Viewer ${stamp}`,
      displayName: `Calendar Viewer ${stamp}`,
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
          title,
          initialDescription,
          JSON.stringify([
            {
              name: `Calendar Viewer ${stamp}`,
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
    expect(promoteRes.status(), await promoteRes.text()).toBe(200)
    meetingId = expectId(
      (await readJsonSafe<{ interactionId?: string }>(promoteRes))?.interactionId,
      'Promoted meeting id',
    )

    await login(page, 'admin')
    await page.goto(`/backend/customers/people-v2/${personId}?tab=activities`, { waitUntil: 'domcontentloaded' })

    const activityCard = page.getByText(title, { exact: true }).first()
    await expect(activityCard).toBeVisible({ timeout: 30_000 })
    await activityCard.click()

    const dialog = page.getByRole('dialog', { name: 'Edit activity', exact: true })
    await expect(dialog).toBeVisible({ timeout: 15_000 })

    // Must open in plain text textarea, never in the Markdown editor, and never render live HTML DOM nodes
    const textarea = dialog.locator('textarea').first()
    await expect(textarea).toBeVisible()
    await expect(textarea).toHaveValue(initialDescription)
    await expect(dialog.locator('.om-mdx-prose')).toHaveCount(0)
    await expect(page.locator(`#${markerId}`)).toHaveCount(0)

    // Edit the description in the dialog (non-note meeting omits bodyFormat on save)
    await textarea.fill(editedDescription)
    const savePromise = page.waitForResponse(
      (res) => new URL(res.url()).pathname === INTERACTIONS_PATH && res.request().method() === 'PUT',
    )
    await dialog.getByRole('button', { name: 'Update activity', exact: true }).click()
    const saveRes = await savePromise
    expect(saveRes.status(), await saveRes.text()).toBe(200)
    await expect(dialog).toBeHidden({ timeout: 15_000 })

    // Confirm API still stores bodyFormat: 'text'
    const storedRes = await apiRequest(
      request,
      'GET',
      `${INTERACTIONS_PATH}?entityId=${personId}&includeLinked=true&limit=100`,
      { token },
    )
    expect(storedRes.status()).toBe(200)
    const stored = await readJsonSafe<{ items?: Array<{ id: string; body?: string | null; bodyFormat?: string | null }> }>(storedRes)
    expect(stored?.items?.find((item) => item.id === meetingId)).toMatchObject({
      id: meetingId,
      body: editedDescription,
      bodyFormat: 'text',
    })

    // Reopen the edited activity and verify it still renders in plain text with zero live marker elements
    await page.reload({ waitUntil: 'domcontentloaded' })
    const reopenedCard = page.getByText(title, { exact: true }).first()
    await expect(reopenedCard).toBeVisible({ timeout: 30_000 })
    await reopenedCard.click()
    await expect(dialog).toBeVisible({ timeout: 15_000 })
    await expect(dialog.locator('textarea').first()).toHaveValue(editedDescription)
    await expect(dialog.locator('.om-mdx-prose')).toHaveCount(0)
    await expect(page.locator(`#${markerId}`)).toHaveCount(0)
  } finally {
    await withClient(async (client) => {
      await client.query(
        'delete from calendar_sync_connections where id = $1 and tenant_id = $2 and organization_id = $3',
        [connectionId, tenantId, organizationId],
      )
      if (meetingId) {
        await client.query(
          'delete from calendar_sync_interaction_statuses where interaction_id = $1 and tenant_id = $2 and organization_id = $3',
          [meetingId, tenantId, organizationId],
        )
      }
    })
    await deleteEntityIfExists(request, token, INTERACTIONS_PATH, meetingId)
    await deleteEntityIfExists(request, token, PEOPLE_PATH, personId)
  }
})
