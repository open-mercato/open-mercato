import { expect, test } from '@playwright/test'
import { apiRequest } from '@open-mercato/core/helpers/integration/api'

export const integrationMeta = {
  dependsOnModules: ['calendar_sync', 'communication_channels'],
}

test.describe('TC-CALSYNC-002 calendar webhook route guards', () => {
  test('returns 404 for unknown provider, 413 for oversized payload, and 404 on messaging webhook', async ({
    request,
  }) => {
    const unknownRes = await apiRequest(request, 'POST', '/api/calendar_sync/webhook/nonexistent_provider', {
      data: { event: 'ping' },
    })
    expect(unknownRes.status()).toBe(404)

    // Messaging webhook rejects calendar providers
    const messagingWebhookRes = await apiRequest(
      request,
      'POST',
      '/api/communication_channels/webhook/google_calendar',
      { data: { ping: true } },
    )
    expect(messagingWebhookRes.status()).toBe(404)

    // Oversized body (> 256 KiB) must be rejected with 413 before reaching the adapter
    const hugeBody = 'x'.repeat(300 * 1024)
    const oversizedRes = await request.post('/api/calendar_sync/webhook/google_calendar', {
      data: hugeBody,
      headers: {
        'content-type': 'text/plain',
      },
    })
    // 413 when google_calendar is registered (Enterprise enabled), 404 when OSS-only
    expect([404, 413]).toContain(oversizedRes.status())
  })
})
