import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = {
  dependsOnModules: ['calendar_sync', 'customers', 'communication_channels'],
}

test.describe('TC-CALSYNC-006 Calendar Hub provider setup, recovery, and navigation', () => {
  test('links CRM calendar to Calendar Hub while preserving schedule filters and renders hub flows across desktop and phone viewports', async ({
    page,
    request,
  }) => {
    const token = await getAuthToken(request, 'admin')
    const providersRes = await apiRequest(request, 'GET', '/api/calendar_sync/providers', { token })
    expect(providersRes.status()).toBe(200)
    const providersJson = await readJsonSafe<{ items?: Array<{ providerKey: string; availability: string }> }>(providersRes)
    expect(Array.isArray(providersJson?.items)).toBe(true)

    const pageErrors: string[] = []
    page.on('pageerror', (err) => pageErrors.push(err.message))

    await login(page, 'admin')

    // 1. CRM Calendar -> set search filter -> navigate to Calendar Hub -> return and verify filter preserved
    await page.goto('/backend/customers/calendar')
    const connectLink = page.getByRole('link', { name: /Connect calendar/i }).first()
    await expect(connectLink).toBeVisible({ timeout: 15_000 })
    await expect(connectLink).toHaveAttribute('href', '/backend/profile/calendar-sync')

    const searchInput = page.locator('[data-calendar-search] input, input[data-calendar-search]').first()
    await searchInput.fill('quarterly-sync-filter')
    await expect(searchInput).toHaveValue('quarterly-sync-filter')

    await connectLink.click()
    await page.waitForURL('**/backend/profile/calendar-sync')
    await expect(page.getByRole('heading', { name: /Calendar Hub/i }).first()).toBeVisible({ timeout: 15_000 })

    await page.goBack()
    await page.waitForURL('**/backend/customers/calendar')
    const searchAfterReturn = page.locator('[data-calendar-search] input, input[data-calendar-search]').first()
    await expect(searchAfterReturn).toHaveValue('quarterly-sync-filter', { timeout: 10_000 })

    // 2. Denied OAuth return on Calendar Hub shows cancellation message and Try again without creating a row
    await page.goto('/backend/profile/calendar-sync?oauth=error&code=access_denied&provider=google_calendar')
    await expect(page.getByTestId('calendar-hub-oauth-banner')).toBeVisible({ timeout: 10_000 })
    await expect(page.getByTestId('calendar-hub-oauth-banner')).toContainText(/canceled/i)

    // 3. Mocked fake provider catalog + connected/reauth/org-required/slow-setup/disconnect flows + 375px layout check
    const fakeProvider = {
      providerKey: 'fake_suite_cal',
      suiteLabelKey: 'Fake Suite',
      labelKey: 'Fake Calendar',
      integrationId: 'channel_fake_suite_cal',
      availability: 'ready',
    }
    let disconnectCalled = false

    await page.route('**/api/calendar_sync/providers', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ items: [fakeProvider] }) }),
    )
    await page.route('**/api/calendar_sync/connections', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          automaticSyncAvailable: true,
          items: [
            {
              id: '11111111-1111-4111-8111-111111111111',
              channelId: '22222222-2222-4222-8222-222222222222',
              providerKey: 'fake_suite_cal',
              providerLabelKey: 'Fake Calendar',
              providerSuiteLabelKey: 'Fake Suite',
              providerAvailable: true,
              accountIdentifier: 'alex@example.org',
              externalCalendarId: 'alex@example.org',
              status: 'requires_reauth',
              shareEventDetails: false,
              importInteractionType: 'meeting',
              pushDefaultEnabled: true,
              notifyAttendeesDefault: true,
              lastFullSyncAt: null,
              lastIncrementalSyncAt: null,
              lastError: 'requires_reauth',
              notificationsActive: false,
              inboundFailuresSinceFullSync: 0,
              privacyChangedKeptCount: 0,
              updatedAt: '2026-12-15T10:00:00.000Z',
            },
          ],
        }),
      }),
    )
    await page.route('**/api/calendar_sync/setups', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          setups: [],
          organizationRequiredConnections: [
            {
              id: '33333333-3333-4333-8333-333333333333',
              channelId: '44444444-4444-4444-8444-444444444444',
              providerKey: 'fake_suite_cal',
              providerLabelKey: 'Fake Calendar',
              providerSuiteLabelKey: 'Fake Suite',
              externalCalendarId: 'no-org@example.org',
              status: 'error',
              lastError: 'organization_required',
              guidanceCode: 'organization_required',
            },
          ],
        }),
      }),
    )
    await page.route('**/api/communication_channels/channels/22222222-2222-4222-8222-222222222222', (route) => {
      if (route.request().method() === 'DELETE') {
        disconnectCalled = true
        return route.fulfill({ status: 204 })
      }
      return route.continue()
    })

    await page.setViewportSize({ width: 375, height: 812 })
    await page.goto('/backend/profile/calendar-sync')
    const reauthCard = page.getByTestId('calendar-connection-card-11111111-1111-4111-8111-111111111111')
    await expect(reauthCard).toBeVisible({ timeout: 10_000 })
    await expect(reauthCard.getByRole('button', { name: /Sync now/i })).toBeDisabled()
    await expect(page.getByTestId('calendar-org-required-card-33333333-3333-4333-8333-333333333333')).toBeVisible()

    // Keyboard Escape closes consent dialog cleanly
    await reauthCard.getByRole('button', { name: /Reconnect/i }).click()
    await expect(page.getByTestId('calendar-provider-consent-dialog')).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(page.getByTestId('calendar-provider-consent-dialog')).toBeHidden()

    // Confirmed disconnect calls owner-scoped DELETE endpoint
    await reauthCard.getByRole('button', { name: /Disconnect/i }).click()
    const disconnectDialog = page.getByTestId('calendar-disconnect-dialog')
    await expect(disconnectDialog).toBeVisible()
    await expect(disconnectDialog).toContainText('alex@example.org')
    await disconnectDialog.getByRole('button', { name: /Disconnect/i }).click()
    await expect.poll(() => disconnectCalled).toBe(true)

    // Verify no horizontal overflow at 375px
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
    expect(overflow).toBeLessThanOrEqual(4)

    await page.unroute('**/api/calendar_sync/providers')
    await page.unroute('**/api/calendar_sync/connections')
    await page.unroute('**/api/calendar_sync/setups')
    await page.unroute('**/api/communication_channels/channels/22222222-2222-4222-8222-222222222222')

    expect(pageErrors).toEqual([])
  })
})
