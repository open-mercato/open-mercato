import { expect, test } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { getTokenScope } from '@open-mercato/core/helpers/integration/generalFixtures'
import { seedShowWeekendsPreference, waitForCalendarLoaded } from './helpers/calendarFixtures'

export const integrationMeta = {
  dependsOnModules: ['customers', 'calendar_sync'],
}

test.describe('TC-CAL-017 CRM calendar external calendar item-source integration', () => {
  test('loads CRM calendar with registered calendar_sync external item source and renders cleanly', async ({
    page,
    request,
  }) => {
    const token = await getAuthToken(request, 'admin')
    const pageErrors: string[] = []
    page.on('pageerror', (err) => pageErrors.push(err.message))

    const externalEventsResponses: number[] = []
    page.on('response', (res) => {
      if (new URL(res.url()).pathname === '/api/calendar_sync/events') {
        externalEventsResponses.push(res.status())
      }
    })

    await seedShowWeekendsPreference(page, getTokenScope(token).userId)
    await login(page, 'admin')
    await page.goto('/backend/calendar')
    await waitForCalendarLoaded(page)

    await expect.poll(() => externalEventsResponses.length, { timeout: 10_000 }).toBeGreaterThan(0)
    expect(externalEventsResponses.every((status) => status === 200)).toBe(true)
    expect(pageErrors).toEqual([])
  })
})
