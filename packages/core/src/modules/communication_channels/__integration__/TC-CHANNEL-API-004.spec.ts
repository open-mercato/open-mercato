import { randomUUID } from 'node:crypto'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  deleteChannelIfExists,
  disconnectSeededChannel,
  isChannelSeedingAvailable,
  seedConnectedChannel,
} from '@open-mercato/core/helpers/integration/communicationChannelsFixtures'

/**
 * TC-CHANNEL-API-004 — POST /channels/[id]/poll-now enqueues a poll.
 * Source: https://github.com/open-mercato/open-mercato/issues/2486
 *
 * A connected channel accepts a manual poll: the route enqueues a poll-channel
 * job and returns 202 Accepted. `lastPolledAt` is updated asynchronously by the
 * worker (not in the response), so we assert the queued acknowledgement instead.
 *
 * Driven via the env-gated test-seed fixture (`OM_ENABLE_TEST_CHANNEL_SEEDING`);
 * skips when the gate is off.
 */
test.describe('TC-CHANNEL-API-004: poll-now enqueues a poll', () => {
  test('flashes the German polling refusal when an open channel is disconnected', async ({ page, request }) => {
    const token = await getAuthToken(request, 'admin')
    test.skip(!(await isChannelSeedingAvailable(request, token)), 'The synthetic channel fixture is disabled.')
    const displayName = `Polling QA ${randomUUID()}`
    const channelId = await seedConnectedChannel(request, token, { displayName })
    try {
      await login(page, 'admin')
      await page.context().addCookies([{ name: 'locale', value: 'de', url: new URL(page.url()).origin }])
      await page.goto('/backend/profile/communication-channels')
      const row = page.getByRole('row').filter({ hasText: displayName })
      await row.getByRole('button', { name: 'Aktionen öffnen' }).click()
      const poll = page.getByRole('menuitem', { name: 'Jetzt abrufen', exact: true })
      await expect(poll).toBeVisible()

      // The operator opened the menu while connected. Disconnect the same
      // synthetic channel in another session before the action reaches the API.
      await disconnectSeededChannel(request, token, channelId)
      const path = `/api/communication_channels/channels/${channelId}/poll-now`
      const [response] = await Promise.all([
        page.waitForResponse((res) => new URL(res.url()).pathname === path && res.request().method() === 'POST'),
        poll.click(),
      ])
      const error = 'Der Kanal ist deaktiviert.'
      expect(response.status()).toBe(409)
      expect(await response.json()).toMatchObject({ code: 'channel_disabled', error })
      await expect(page.getByText(error, { exact: true })).toBeVisible()
    } finally {
      await deleteChannelIfExists(request, token, channelId)
    }
  })

  test('accepts a manual poll for a connected channel (202)', async ({ request }) => {
    let token: string | null = null
    let channelId: string | null = null
    try {
      token = await getAuthToken(request, 'admin')
      const seedingAvailable = await isChannelSeedingAvailable(request, token)
      test.skip(
        !seedingAvailable,
        'OM_ENABLE_TEST_CHANNEL_SEEDING is not enabled in this environment; cannot seed a connected channel.',
      )

      channelId = await seedConnectedChannel(request, token, {
        displayName: `TC-CHANNEL-API-004 ${Date.now()}`,
      })

      const response = await apiRequest(
        request,
        'POST',
        `/api/communication_channels/channels/${channelId}/poll-now`,
        { token },
      )
      expect(response.status(), 'poll-now should enqueue and return 202').toBe(202)

      const body = await readJsonSafe<{ ok?: boolean; queued?: boolean; channelId?: string }>(response)
      expect(body?.ok, 'poll-now acknowledges the request').toBe(true)
      expect(body?.queued, 'a poll job is queued').toBe(true)
      expect(body?.channelId, 'poll-now echoes the channel id').toBe(channelId)
    } finally {
      await deleteChannelIfExists(request, token, channelId)
    }
  })
})
