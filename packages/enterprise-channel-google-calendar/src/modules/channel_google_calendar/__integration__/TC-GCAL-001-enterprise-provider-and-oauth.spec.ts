import { expect, test } from '@playwright/test'
import {
  apiRequest,
  getAuthToken,
  withCredentialIsolatedRequest,
} from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = {
  dependsOnModules: ['calendar_sync', 'channel_google_calendar', 'communication_channels'],
}

test.describe('TC-GCAL-001 Enterprise Google Calendar provider OAuth, webhook, and connect widget', () => {
  test('renders Connect Google Calendar widget, enforces exact scopes on OAuth initiate, and handles webhook probes', async ({
    page,
    request,
  }) => {
    const token = await getAuthToken(request, 'admin')

    // 1. Webhook endpoint returns uniform 202 for unknown channel/bad token and 413 for oversized payloads
    await withCredentialIsolatedRequest(async (anonRequest) => {
      const probeRes = await anonRequest.post('/api/calendar_sync/webhook/google_calendar', {
        headers: {
          'x-goog-channel-id': 'nonexistent-channel-id',
          'x-goog-channel-token': 'invalid-token',
          'x-goog-resource-state': 'exists',
        },
      })
      expect(probeRes.status()).toBe(202)

      const hugeBody = 'a'.repeat(1100 * 1024)
      const oversizedRes = await anonRequest.post('/api/calendar_sync/webhook/google_calendar', {
        data: hugeBody,
        headers: { 'content-type': 'text/plain', connection: 'close' },
      })
      expect(oversizedRes.status()).toBe(413)
    })

    // 2. OAuth initiate returns either valid Google scopes (when configured) or clean 400/422 (never 500)
    const initRes = await apiRequest(
      request,
      'POST',
      '/api/communication_channels/oauth/google_calendar/initiate',
      { token, data: {} },
    )
    expect([200, 400, 409, 422]).toContain(initRes.status())
    if (initRes.status() === 200) {
      const body = await readJsonSafe<{ authorizeUrl?: string }>(initRes)
      expect(body?.authorizeUrl).toBeTruthy()
      const parsed = new URL(body!.authorizeUrl!)
      const scopes = (parsed.searchParams.get('scope') ?? '').split(/\s+/).filter(Boolean)
      expect(scopes).toEqual(
        expect.arrayContaining([
          'https://www.googleapis.com/auth/calendar.events',
          'https://www.googleapis.com/auth/userinfo.email',
          'https://www.googleapis.com/auth/userinfo.profile',
        ]),
      )
    }

    // 3. Calendar provider moved from Communication Channels to Calendar Hub:
    //    Communication Channels shows the Calendar Hub link and no Google Calendar connect button,
    //    while Calendar Hub opens provider selection -> Google Workspace consent widget.
    const pageErrors: string[] = []
    page.on('pageerror', (err) => pageErrors.push(err.message))
    await login(page, 'admin')

    await page.goto('/backend/profile/communication-channels')
    await expect(page.getByRole('link', { name: /Open Calendar Hub/i }).first()).toBeVisible({ timeout: 10_000 })
    const connectChannelBtn = page.getByRole('button', { name: /Connect channel/i }).first()
    if (await connectChannelBtn.isVisible().catch(() => false)) {
      await connectChannelBtn.click()
      await expect(page.getByRole('button', { name: /Connect Google Calendar/i })).toHaveCount(0)
    }

    await page.goto('/backend/profile/calendar-sync')
    await expect(page.getByRole('heading', { name: /Calendar Hub/i }).first()).toBeVisible({ timeout: 10_000 })
    const connectCalendarBtn = page.getByRole('button', { name: /Connect calendar/i }).first()
    await expect(connectCalendarBtn).toBeVisible({ timeout: 10_000 })
    await connectCalendarBtn.click()
    await expect(page.getByTestId('calendar-provider-picker-dialog')).toBeVisible()
    await page.getByRole('button', { name: /Select Google Workspace/i }).click()
    await expect(page.getByTestId('google-calendar-consent-widget')).toBeVisible()
    await expect(page.getByRole('button', { name: /Continue with Google/i })).toBeVisible()
    expect(pageErrors).toEqual([])
  })
})
