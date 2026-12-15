import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = {
  dependsOnModules: ['communication_channels'],
}

test.describe('TC-CHANNEL-EMAIL-033 calendar channels excluded from email & messaging webhooks', () => {
  test('rejects calendar provider on messaging webhook route and excludes calendar channels from email sender list', async ({
    request,
  }) => {
    const token = await getAuthToken(request, 'admin')

    // Messaging webhook must reject calendar provider types with 404
    const webhookRes = await apiRequest(request, 'POST', '/api/communication_channels/webhook/google_calendar', {
      data: { test: true },
    })
    expect(webhookRes.status()).toBe(404)

    // Email-filtered channel query must never return channelType === 'calendar'
    const emailChannelsRes = await apiRequest(
      request,
      'GET',
      '/api/communication_channels/channels?channelType=email',
      { token },
    )
    expect(emailChannelsRes.status()).toBe(200)
    const body = await readJsonSafe<{ items?: Array<{ channelType?: string }> }>(emailChannelsRes)
    const items = body?.items ?? []
    expect(items.every((ch) => ch.channelType !== 'calendar')).toBe(true)
  })
})
