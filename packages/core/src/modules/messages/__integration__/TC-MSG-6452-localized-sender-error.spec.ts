import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'

test('returns the Polish missing-mailbox error on the composer sender field', async ({ request }) => {
  const token = await getAuthToken(request)
  const headers = { Cookie: 'locale=pl' }
  const error = 'Nie znaleziono kanału'
  const composer = await apiRequest(request, 'POST', '/api/messages', {
    token,
    headers,
    data: {
      type: 'default', visibility: 'public', externalEmail: 'recipient@example.test',
      subject: 'Test', body: 'Hello', senderChannelId: randomUUID(),
    },
  })
  expect(composer.status()).toBe(404)
  expect(await composer.json()).toMatchObject({ error, fieldErrors: { senderChannelId: error } })
})
