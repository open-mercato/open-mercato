import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'

test('returns the Polish validation message for invalid dictionary input', async ({ request }) => {
  const token = await getAuthToken(request)
  const headers = { Cookie: 'locale=pl' }
  for (const method of ['GET', 'POST']) {
    const response = await apiRequest(request, method, '/api/dictionaries/missing-id/entries', {
      token, headers, data: method === 'GET' ? undefined : {},
    })
    expect(response.status()).toBe(400)
    expect((await response.json()).error).toBe('Nieprawidłowe dane wejściowe')
  }
})
