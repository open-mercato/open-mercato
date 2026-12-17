import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { createPersonFixture, deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import { expectId, getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  escapeRegExp,
  INTERACTIONS_PATH,
  localTimeAt,
  pressKeyUntil,
  seedShowWeekendsPreference,
  waitForCalendarLoaded,
} from './helpers/calendarFixtures'

export const integrationMeta = {
  dependsOnModules: ['customers'],
}

const PEOPLE_PATH = '/api/customers/people'

test.describe('TC-CAL-016 meeting fields, URL allowlist, and includeLinked', () => {
  test('validates meetingUrl/meetingDetails entryPoints, supports includeLinked=true, and renders Join link in calendar', async ({
    page,
    request,
  }) => {
    const token = await getAuthToken(request, 'admin')
    const stamp = Date.now()
    const title = `Meet sync check ${stamp}`
    const meetUrl = `https://meet.google.com/abc-defg-${String(stamp).slice(-3)}`
    let personAId: string | null = null
    let personBId: string | null = null
    let interactionId: string | null = null

    try {
      personAId = await createPersonFixture(request, token, {
        firstName: 'Primary',
        lastName: `MeetA ${stamp}`,
        displayName: `Primary MeetA ${stamp}`,
        primaryEmail: `meet-a-${stamp}@example.test`,
      })
      personBId = await createPersonFixture(request, token, {
        firstName: 'Linked',
        lastName: `MeetB ${stamp}`,
        displayName: `Linked MeetB ${stamp}`,
        primaryEmail: `meet-b-${stamp}@example.test`,
      })

      // Reject disallowed meeting entry point URI schemes (400)
      const disallowedCases = [
        { type: 'video', uri: 'javascript:alert(1)' },
        { type: 'video', uri: 'data:text/html,hi' },
        { type: 'video', uri: 'http://insecure.example.com/meet' },
        { type: 'phone', uri: 'https://not-a-phone.example.com' },
        { type: 'sip', uri: 'https://not-sip.example.com' },
      ]
      for (const entryPoint of disallowedCases) {
        const rejected = await apiRequest(request, 'POST', INTERACTIONS_PATH, {
          token,
          data: {
            interactionType: 'meeting',
            title: `Rejected ${stamp}`,
            entityId: personAId,
            scheduledAt: localTimeAt(0, 11, 0),
            meetingDetails: { entryPoints: [entryPoint] },
          },
        })
        expect(rejected.status(), `Disallowed entryPoint ${entryPoint.type}:${entryPoint.uri}`).toBe(400)
      }

      // Accept valid meeting fields + linkedEntities pointing to personB
      const created = await apiRequest(request, 'POST', INTERACTIONS_PATH, {
        token,
        data: {
          interactionType: 'meeting',
          title,
          entityId: personAId,
          scheduledAt: localTimeAt(0, 12, 0),
          durationMinutes: 45,
          meetingUrl: meetUrl,
          meetingProvider: 'google_meet',
          meetingDetails: {
            conferenceId: `conf-${stamp}`,
            entryPoints: [
              { type: 'video', uri: meetUrl, label: 'meet.google.com' },
              { type: 'phone', uri: 'tel:+1-555-0100', pin: '12345#' },
              { type: 'sip', uri: 'sip:room@example.test' },
            ],
          },
          linkedEntities: [{ type: 'person', id: personBId, label: `Linked MeetB ${stamp}` }],
        },
      })
      expect(created.status()).toBe(201)
      const createdBody = await readJsonSafe<{ id?: unknown }>(created)
      interactionId = expectId(createdBody?.id, 'Created meeting id')

      // Without includeLinked, personB does not return the meeting; with includeLinked=true, it does
      const withoutLinkedRes = await apiRequest(
        request,
        'GET',
        `${INTERACTIONS_PATH}?entityId=${encodeURIComponent(personBId)}`,
        { token },
      )
      expect(withoutLinkedRes.status()).toBe(200)
      const withoutLinked = await readJsonSafe<{ items?: Array<{ id?: string }> }>(withoutLinkedRes)
      expect((withoutLinked?.items ?? []).some((row) => row.id === interactionId)).toBe(false)

      const withLinkedRes = await apiRequest(
        request,
        'GET',
        `${INTERACTIONS_PATH}?entityId=${encodeURIComponent(personBId)}&includeLinked=true`,
        { token },
      )
      expect(withLinkedRes.status()).toBe(200)
      const withLinked = await readJsonSafe<{
        items?: Array<{ id?: string; meetingUrl?: string | null; meetingProvider?: string | null }>
      }>(withLinkedRes)
      expect(withLinked?.items ?? []).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: interactionId,
            meetingUrl: meetUrl,
            meetingProvider: 'google_meet',
          }),
        ]),
      )

      // Open calendar UI and confirm the event renders cleanly
      await seedShowWeekendsPreference(page, getTokenScope(token).userId)
      await login(page, 'admin')
      await page.goto('/backend/calendar')
      await waitForCalendarLoaded(page)
      await pressKeyUntil(page, 'a', async () => {
        await expect(page.getByRole('heading', { name: 'Upcoming' })).toBeVisible({ timeout: 1_000 })
      })

      const eventButton = page.getByRole('button', { name: new RegExp(escapeRegExp(title)) }).first()
      await expect(eventButton).toBeVisible()
      await eventButton.click()
      const editor = page.getByRole('dialog', { name: 'Edit event' })
      await expect(editor).toBeVisible()
      const meetingLinkInput = editor.locator('input[value*="meet.google.com"]').first()
      await expect(meetingLinkInput).toBeVisible()
    } finally {
      await deleteEntityIfExists(request, token, INTERACTIONS_PATH, interactionId)
      await deleteEntityIfExists(request, token, PEOPLE_PATH, personBId)
      await deleteEntityIfExists(request, token, PEOPLE_PATH, personAId)
    }
  })
})
