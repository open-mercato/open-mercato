import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest } from '@open-mercato/core/helpers/integration/api'
import { apiRequestWithSelectedOrg } from '@open-mercato/core/helpers/integration/authFixtures'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createMultiOrgAdmin } from '@open-mercato/core/helpers/integration/scopedActorFixtures'
import { dotSeparatedItemName, INTERACTIONS_PATH, localTimeAt, waitForCalendarLoaded } from './helpers/calendarFixtures'

test('TC-CAL-12726: calendar events and activity labels follow the organization switcher', async ({ page, request }) => {
  test.slow()
  const actor = await createMultiOrgAdmin(request, {
    features: ['customers.interactions.view', 'customers.interactions.manage', 'customers.settings.manage'],
    label: 'calendar-scope',
  })
  const cleanups: (() => Promise<unknown>)[] = []
  const stamp = randomUUID()
  const type = `qa-calendar-${stamp}`
  const dictionaryPath = '/api/customers/dictionaries/activity-types'
  let agendaViewInUrl = false
  const observeAgendaUrl = () => {
    agendaViewInUrl ||= new URL(page.url()).searchParams.get('view') === 'agenda'
  }

  try {
    const otherOrgId = expectId(actor.otherOrgId, 'second organization id')
    const entries = [
      { orgId: actor.homeOrgId, title: `Calendar A ${stamp}`, label: `Workshop A ${stamp}` },
      { orgId: otherOrgId, title: `Calendar B ${stamp}`, label: `Workshop B ${stamp}` },
    ]

    for (const entry of entries) {
      const options = { token: actor.token, selectedOrgId: entry.orgId }
      const dictionary = await apiRequestWithSelectedOrg(request, 'POST', dictionaryPath, {
        ...options,
        data: { value: type, label: entry.label },
      })
      expect(dictionary.status()).toBe(201)
      const dictionaryEntry = await readJsonSafe<{ id?: string; updatedAt?: string }>(dictionary)
      const dictionaryId = expectId(dictionaryEntry?.id, 'activity type id')
      cleanups.push(() => apiRequest(request, 'DELETE', `${dictionaryPath}/${dictionaryId}`, {
        token: actor.token,
        headers: {
          Cookie: `om_selected_org=${entry.orgId}`,
          ...(dictionaryEntry?.updatedAt ? { 'x-om-ext-optimistic-lock-expected-updated-at': dictionaryEntry.updatedAt } : {}),
        },
      }))

      const interaction = await apiRequestWithSelectedOrg(request, 'POST', INTERACTIONS_PATH, {
        ...options,
        data: {
          interactionType: type,
          title: entry.title,
          scheduledAt: localTimeAt(1, 10, 0).toISOString(),
          durationMinutes: 30,
          ownerUserId: actor.userId,
        },
      })
      expect(interaction.status()).toBe(201)
      const interactionId = expectId((await readJsonSafe<{ id?: string }>(interaction))?.id, 'interaction id')
      cleanups.push(() => apiRequestWithSelectedOrg(request, 'DELETE', `${INTERACTIONS_PATH}?id=${interactionId}`, options))
    }

    const [first, second] = entries
    await actor.openSession(page, { selectedOrgId: first.orgId, locale: 'en' })
    await page.goto('/backend/calendar')
    await waitForCalendarLoaded(page)
    const agenda = page.getByRole('radio', { name: 'Agenda', exact: true })
    page.on('framenavigated', observeAgendaUrl)
    await agenda.click()
    await expect(agenda).toBeChecked()
    await expect(page).toHaveURL(/[?&]view=agenda(?:&|$)/)
    const firstEvent = page.getByRole('button', { name: dotSeparatedItemName(first.title) })
    const secondEvent = page.getByRole('button', { name: dotSeparatedItemName(second.title) })
    await expect(firstEvent.getByText(first.label, { exact: true })).toBeVisible()
    await expect(secondEvent).toHaveCount(0)

    observeAgendaUrl()
    await page.getByRole('button', { name: /^Organization:/ }).first().click()
    await page.getByRole('button', { name: /^QA Scoped Org calendar-scope / }).click()
    if (!agendaViewInUrl) {
      await expect(page.getByRole('button', { name: /^Organization: QA Scoped Org calendar-scope / })).toBeVisible()
      await expect(agenda).not.toBeChecked()
      await waitForCalendarLoaded(page)
      await agenda.click()
    }
    await expect(page.getByRole('button', { name: /^Organization: QA Scoped Org calendar-scope / })).toBeVisible()
    await waitForCalendarLoaded(page)

    await expect(firstEvent).toHaveCount(0)
    await expect(secondEvent.getByText(second.label, { exact: true })).toBeVisible()
    await expect(page).toHaveURL(/[?&]view=agenda(?:&|$)/)
    await expect(agenda).toBeChecked()
  } finally {
    page.off('framenavigated', observeAgendaUrl)
    for (const cleanup of cleanups.reverse()) await cleanup().catch(() => undefined)
    await actor.cleanup()
  }
})
