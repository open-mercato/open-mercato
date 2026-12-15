import { expect, test } from '@playwright/test'

export const integrationMeta = {
  dependsOnModules: ['calendar_sync', 'communication_channels'],
}

test.describe('TC-CALSYNC-002 calendar webhook route guards', () => {
  test('returns 404 for unknown provider, 413 for oversized payload, and 404 on messaging webhook', async ({
    request,
  }) => {
    const unknownRes = await request.post('/api/calendar_sync/webhook/nonexistent_provider', {
      data: { event: 'ping' },
    })
    expect(unknownRes.status()).toBe(404)

    // Messaging webhook rejects calendar providers
    const messagingWebhookRes = await request.post('/api/communication_channels/webhook/google_calendar', {
      data: { ping: true },
    })
    expect(messagingWebhookRes.status()).toBe(404)

    // Oversized body (> 1 MiB default limit) must be rejected with 413 before reaching the adapter
    const hugeBody = 'x'.repeat(1100 * 1024)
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
