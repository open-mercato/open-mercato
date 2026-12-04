import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/authFixtures'
import { apiRequest } from '@open-mercato/core/helpers/integration/api'

test.describe('TC-CHANNEL-EMAIL-018: send-as-user validation', () => {
  test('returns the Polish missing-mailbox error through both send entry points', async ({ request }) => {
    const token = await getAuthToken(request)
    const headers = { Cookie: 'locale=pl' }
    const channelId = randomUUID()
    const recipient = 'recipient@example.test'
    const error = 'Nie znaleziono kanału'

    const direct = await apiRequest(request, 'POST', '/api/communication_channels/send-as-user', {
      token,
      headers,
      data: { userChannelId: channelId, to: [recipient], subject: 'Test', body: { plain: 'Hello' } },
    })
    expect(direct.status()).toBe(404)
    expect(await direct.json()).toMatchObject({ error })

    const composer = await apiRequest(request, 'POST', '/api/messages', {
      token,
      headers,
      data: {
        type: 'default', visibility: 'public', externalEmail: recipient,
        subject: 'Test', body: 'Hello', senderChannelId: channelId,
      },
    })
    expect(composer.status()).toBe(404)
    expect(await composer.json()).toMatchObject({ error, fieldErrors: { senderChannelId: error } })
  })

  test('POST /send-as-user with missing recipient returns 422', async ({ request }) => {
    const token = await getAuthToken(request)
    const response = await apiRequest(
      request,
      'POST',
      '/api/communication_channels/send-as-user',
      {
        token,
        data: {
          userChannelId: '00000000-0000-0000-0000-000000000000',
          subject: 'Test',
          body: { plain: 'Hello' },
        },
      },
    )
    expect(response.status()).toBeLessThan(500)
    expect([401, 422]).toContain(response.status())
  })
})
