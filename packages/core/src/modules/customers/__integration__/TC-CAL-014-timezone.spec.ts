import { TZDate } from '@date-fns/tz'
import { addWeeks } from 'date-fns/addWeeks'
import { startOfWeek } from 'date-fns/startOfWeek'
import { expect, test, type APIRequestContext, type Page } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { createPersonFixture, deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import { getTokenScope } from '@open-mercato/core/helpers/integration/generalFixtures'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { restoreDateLocaleSettingsAfterEach } from '@open-mercato/core/helpers/integration/dateLocaleFixtures'
import { escapeRegExp, gridBlockName, seedShowWeekendsPreference, waitForCalendarLoaded } from './helpers/calendarFixtures'

export const integrationMeta = { dependsOnModules: ['customers', 'configs', 'example'] }

test.use({ timezoneId: 'UTC' })
test.setTimeout(60_000)

type Interaction = {
  id: string
  scheduledAt: string
  timezone: string | null
  allDay: boolean | null
  location: string | null
  title: string
  recurrenceRule: string | null
}

async function readInteraction(request: APIRequestContext, token: string, personId: string, interactionId: string): Promise<Interaction> {
  const response = await apiRequest(request, 'GET', `/api/customers/interactions?entityId=${personId}&limit=100`, { token })
  expect(response.status(), await response.text()).toBe(200)
  const body = await response.json() as { items: Interaction[] }
  const interaction = body.items.find((item) => item.id === interactionId)
  expect(interaction).toBeTruthy()
  return interaction!
}

// The click can scroll the grid to reach a block, and the scroll closes a peek that just opened,
// so opening the peek and pressing Edit are retried together until the editor shows.
async function openEventEditor(page: Page, title: string) {
  const timeZone = page.getByRole('dialog').getByRole('combobox', { name: 'Time zone', exact: true })
  await expect(async () => {
    await page.getByRole('button', { name: gridBlockName(title) }).click({ timeout: 5_000 })
    await page.getByRole('button', { name: 'Edit', exact: true }).click({ timeout: 3_000 })
    await expect(timeZone).toBeVisible({ timeout: 3_000 })
  }).toPass({ timeout: 30_000 })
}

test.describe('TC-CAL-014: explicit event timezone persistence and calendar rendering', () => {
  test('round-trips normal and Visit intervals with an explicit zone and rejects invalid zones', async ({ request }) => {
    let token: string | null = null
    let personId: string | null = null
    const interactionIds: string[] = []
    try {
      token = await getAuthToken(request, 'admin')
      personId = await createPersonFixture(request, token, { firstName: 'Timezone', lastName: String(Date.now()), displayName: 'QA Timezone contact' })
      for (const interactionType of ['meeting', 'visit']) {
        const response = await apiRequest(request, 'POST', '/api/customers/interactions', {
          token, data: { entityId: personId, interactionType, title: `${interactionType} timezone ${Date.now()}`,
            date: '2026-09-29', time: '09:15', durationMinutes: 165, timezone: 'Europe/Warsaw' },
        })
        expect(response.status(), await response.text()).toBe(201)
        const { id } = await response.json() as { id: string }
        interactionIds.push(id)
        expect(await readInteraction(request, token, personId, id)).toMatchObject({
          scheduledAt: '2026-09-29T07:15:00.000Z', timezone: 'Europe/Warsaw',
        })
        const renamed = await apiRequest(request, 'PUT', '/api/customers/interactions', {
          token, data: { id, title: `Updated ${interactionType} timezone` },
        })
        expect(renamed.status(), await renamed.text()).toBe(200)
        expect(await readInteraction(request, token, personId, id)).toMatchObject({
          scheduledAt: '2026-09-29T07:15:00.000Z', timezone: 'Europe/Warsaw',
        })
        const invalidUpdate = await apiRequest(request, 'PUT', '/api/customers/interactions', { token, data: { id, timezone: 'Invalid/Timezone' } })
        expect(invalidUpdate.status()).toBe(400)
        expect((await readInteraction(request, token, personId, id)).timezone).toBe('Europe/Warsaw')
      }
      const allDayCreate = await apiRequest(request, 'POST', '/api/customers/interactions', {
        token, data: { entityId: personId, interactionType: 'meeting', title: 'Midnight DST all-day event',
          date: '2026-09-06', allDay: true, timezone: 'America/Santiago' },
      })
      expect(allDayCreate.status(), await allDayCreate.text()).toBe(201)
      const allDayRecord = await allDayCreate.json() as { id: string }
      interactionIds.push(allDayRecord.id)
      expect(await readInteraction(request, token, personId, allDayRecord.id)).toMatchObject({
        scheduledAt: '2026-09-06T04:00:00.000Z', timezone: 'America/Santiago',
      })
      const skippedDayCreate = await apiRequest(request, 'POST', '/api/customers/interactions', {
        token, data: { entityId: personId, interactionType: 'meeting', title: 'Skipped civil date',
          date: '2011-12-30', allDay: true, timezone: 'Pacific/Apia' },
      })
      expect(skippedDayCreate.status()).toBe(400)
      const gapCreate = await apiRequest(request, 'POST', '/api/customers/interactions', {
        token, data: { entityId: personId, interactionType: 'meeting', title: 'Nonexistent wall time',
          date: '2026-03-29', time: '02:30', timezone: 'Europe/Warsaw' },
      })
      expect(gapCreate.status()).toBe(400)
      const invalidCreate = await apiRequest(request, 'POST', '/api/customers/interactions', {
        token, data: { entityId: personId, interactionType: 'meeting', title: 'Invalid timezone',
          scheduledAt: '2026-09-29T07:15:00Z', timezone: 'Invalid/Timezone' },
      })
      expect(invalidCreate.status()).toBe(400)
    } finally {
      for (const id of interactionIds) await deleteEntityIfExists(request, token, '/api/customers/interactions', id)
      await deleteEntityIfExists(request, token, '/api/customers/people', personId)
    }
  })

  test('restores the chosen timezone and local fields on edit, then saves a changed zone', async ({ page, request }) => {
    let token: string | null = null
    let personId: string | null = null
    let interactionId: string | null = null
    const title = `QA timezone edit ${Date.now()}`
    try {
      token = await getAuthToken(request, 'admin')
      personId = await createPersonFixture(request, token, { firstName: 'TimezoneEdit', lastName: String(Date.now()), displayName: 'QA TimezoneEdit contact' })
      const created = await apiRequest(request, 'POST', '/api/customers/interactions', {
        token, data: { entityId: personId, interactionType: 'meeting', title,
          scheduledAt: '2026-09-29T07:15:00Z', durationMinutes: 165, timezone: 'Europe/Warsaw' },
      })
      expect(created.status(), await created.text()).toBe(201)
      interactionId = (await created.json() as { id: string }).id
      await page.clock.install({ time: new Date('2026-09-28T12:00:00Z') })
      await login(page, 'admin')
      await page.goto('/backend/calendar')
      await waitForCalendarLoaded(page)
      await page.locator('[data-calendar-search]').fill(title)
      await openEventEditor(page, title)
      const editor = page.getByRole('dialog')
      await expect(editor.getByRole('combobox', { name: 'Time zone', exact: true })).toHaveText('Europe/Warsaw')
      await expect(editor.getByRole('combobox', { name: 'Starts', exact: true })).toContainText('09:15')
      await expect(editor.getByRole('combobox', { name: 'Ends', exact: true })).toContainText('12:00')
      await editor.getByRole('combobox', { name: 'Time zone', exact: true }).click()
      await page.getByRole('option', { name: 'UTC', exact: true }).click()
      await editor.getByRole('button', { name: 'Save event', exact: true }).click()
      await expect(editor).toBeHidden()
      expect(await readInteraction(request, token, personId, interactionId)).toMatchObject({
        scheduledAt: '2026-09-29T09:15:00.000Z', timezone: 'UTC',
      })
      await openEventEditor(page, title)
      await expect(page.getByRole('dialog').getByRole('combobox', { name: 'Time zone', exact: true })).toHaveText('UTC')
      await expect(page.getByRole('dialog').getByRole('combobox', { name: 'Starts', exact: true })).toContainText('09:15')
    } finally {
      await deleteEntityIfExists(request, token, '/api/customers/interactions', interactionId)
      await deleteEntityIfExists(request, token, '/api/customers/people', personId)
    }
  })

  test('preserves null timezone and all-day values when editing only location', async ({ page, request }) => {
    let token: string | null = null
    let personId: string | null = null
    let interactionId: string | null = null
    const title = `QA legacy calendar edit ${Date.now()}`
    const scheduledAt = '2026-09-29T09:15:00.000Z'
    try {
      token = await getAuthToken(request, 'admin')
      personId = await createPersonFixture(request, token, { firstName: 'LegacyCalendar', lastName: String(Date.now()), displayName: 'QA legacy calendar contact' })
      const created = await apiRequest(request, 'POST', '/api/customers/interactions', {
        token,
        data: { entityId: personId, interactionType: 'meeting', title, scheduledAt, durationMinutes: 60, timezone: null, allDay: null },
      })
      expect(created.status(), await created.text()).toBe(201)
      interactionId = (await created.json() as { id: string }).id
      expect(await readInteraction(request, token, personId, interactionId)).toMatchObject({ scheduledAt, timezone: null, allDay: null })

      await page.clock.install({ time: new Date('2026-09-28T12:00:00Z') })
      await login(page, 'admin')
      await page.goto('/backend/calendar')
      await waitForCalendarLoaded(page)
      await page.locator('[data-calendar-search]').fill(title)
      await openEventEditor(page, title)
      const editor = page.getByRole('dialog')
      const location = 'Boardroom B'
      await editor.getByRole('textbox', { name: 'Location', exact: true }).fill(location)
      await editor.getByRole('button', { name: 'Save event', exact: true }).click()
      await expect(editor).toBeHidden()

      expect(await readInteraction(request, token, personId, interactionId)).toMatchObject({
        scheduledAt, location, timezone: null, allDay: null,
      })
    } finally {
      await deleteEntityIfExists(request, token, '/api/customers/interactions', interactionId)
      await deleteEntityIfExists(request, token, '/api/customers/people', personId)
    }
  })

  test('renames a later weekly occurrence without moving the series across Warsaw daylight saving', async ({ page, request }) => {
    let token: string | null = null
    let personId: string | null = null
    let interactionId: string | null = null
    const title = `QA timezone DST ${Date.now()}`
    try {
      token = await getAuthToken(request, 'admin')
      personId = await createPersonFixture(request, token, { firstName: 'TimezoneDst', lastName: String(Date.now()), displayName: 'QA TimezoneDst contact' })
      const participants = [{ userId: getTokenScope(token).userId, status: 'accepted', rsvpStatus: 'accepted' }]
      const created = await apiRequest(request, 'POST', '/api/customers/interactions', {
        token, data: { entityId: personId, interactionType: 'meeting', title, status: 'waiting', participants,
          scheduledAt: '2026-03-22T08:00:00Z', durationMinutes: 60, timezone: 'Europe/Warsaw',
          recurrenceRule: 'FREQ=WEEKLY;BYDAY=SU;COUNT=3' },
      })
      expect(created.status(), await created.text()).toBe(201)
      interactionId = (await created.json() as { id: string }).id
      expect(await readInteraction(request, token, personId, interactionId)).toMatchObject({
        timezone: 'Europe/Warsaw', recurrenceRule: 'FREQ=WEEKLY;BYDAY=SU;COUNT=3',
      })
      await page.clock.install({ time: new Date('2026-03-28T12:00:00Z') })
      await seedShowWeekendsPreference(page, getTokenScope(token).userId)
      await login(page, 'admin')
      await page.goto('/backend/calendar')
      await waitForCalendarLoaded(page)
      await page.locator('[data-calendar-search]').fill(title)
      const occurrence = page.getByRole('button', { name: new RegExp(`^${escapeRegExp(title)},.*7:00.*8:00`) })
      await expect(occurrence).toHaveCount(1)
      await occurrence.click()
      await page.getByRole('button', { name: 'Edit', exact: true }).click()
      await expect(page.getByRole('dialog').getByRole('combobox', { name: 'Time zone', exact: true })).toHaveText('Europe/Warsaw')
      await expect(page.getByRole('dialog').getByRole('combobox', { name: 'Starts', exact: true })).toContainText('09:00')
      const editor = page.getByRole('dialog', { name: 'Edit entire series' })
      const renamed = `${title} updated`
      await editor.getByRole('textbox', { name: 'Title', exact: true }).fill(renamed)
      const [saved] = await Promise.all([
        page.waitForResponse((response) => new URL(response.url()).pathname === '/api/customers/interactions' && response.request().method() === 'PUT'),
        editor.getByRole('button', { name: 'Save event', exact: true }).click(),
      ])
      expect(saved.ok()).toBe(true)
      const patch = saved.request().postDataJSON() as Record<string, unknown>
      for (const key of ['date', 'time', 'scheduledAt', 'timezone', 'durationMinutes', 'recurrenceRule', 'recurrenceEnd', 'status', 'participants']) {
        expect(patch).not.toHaveProperty(key)
      }
      await expect(editor).toBeHidden()
      expect(await readInteraction(request, token, personId, interactionId)).toMatchObject({
        title: renamed, status: 'waiting', participants, scheduledAt: '2026-03-22T08:00:00.000Z',
        timezone: 'Europe/Warsaw', durationMinutes: 60, recurrenceRule: 'FREQ=WEEKLY;BYDAY=SU;COUNT=3',
      })
    } finally {
      await deleteEntityIfExists(request, token, '/api/customers/interactions', interactionId)
      await deleteEntityIfExists(request, token, '/api/customers/people', personId)
    }
  })
})

test.describe('TC-CAL-014: configured calendar display zone', () => {
  restoreDateLocaleSettingsAfterEach()

  test('puts a meeting on the configured day when the browser is on the previous day', async ({ page, request }) => {
    const token = await getAuthToken(request, 'admin')
    const title = `QA display-zone meeting ${Date.now()}`
    let personId: string | null = null
    let interactionId: string | null = null

    try {
      const settings = await apiRequest(request, 'PUT', '/api/configs/date-locale', {
        token, data: { timeZone: 'Europe/Warsaw', timeFormat: 'HH:mm', firstDayOfWeek: 1 },
      })
      expect(settings.status()).toBe(200)
      const profile = await apiRequest(request, 'PUT', '/api/auth/profile', { token, data: { timezone: null } })
      expect(profile.status()).toBe(200)
      personId = await createPersonFixture(request, token, {
        firstName: 'DisplayZone', lastName: String(Date.now()), displayName: 'QA display-zone contact',
      })
      const nextMonday = startOfWeek(addWeeks(new TZDate(Date.now(), 'Europe/Warsaw'), 1), { weekStartsOn: 1 })
      nextMonday.setMinutes(30)
      const created = await apiRequest(request, 'POST', '/api/customers/interactions', {
        token, data: {
          entityId: personId, interactionType: 'meeting', title,
          scheduledAt: new Date(nextMonday.getTime()).toISOString(), durationMinutes: 30,
        },
      })
      expect(created.status()).toBe(201)
      interactionId = (await created.json() as { id: string }).id

      await login(page, 'admin')
      await page.goto('/backend/calendar')
      await waitForCalendarLoaded(page)
      await page.getByRole('button', { name: 'Next week', exact: true }).click()
      await page.locator('[data-calendar-search]').fill(title)
      const meeting = page.getByRole('button', { name: gridBlockName(title) })
      await expect(meeting).toHaveAccessibleName(/00:30.*01:00/)
      await meeting.scrollIntoViewIfNeeded()
      await expect(page.getByText(/^Europe\/Warsaw \(GMT\+/)).toBeVisible()
    } finally {
      await deleteEntityIfExists(request, token, '/api/customers/interactions', interactionId)
      await deleteEntityIfExists(request, token, '/api/customers/people', personId)
    }
  })
})
