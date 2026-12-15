import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'

test('returns the Polish validation message for invalid progress job input', async ({ request }) => {
  const token = await getAuthToken(request)
  const headers = { Cookie: 'locale=pl' }
  const response = await apiRequest(request, 'POST', '/api/progress/jobs', { token, headers, data: {} })
  expect(response.status()).toBe(400)
  expect((await response.json()).error).toBe('Nieprawidłowe dane wejściowe')
})
