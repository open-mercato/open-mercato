import { expect, test } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'

test('invalid dictionary, progress and ACL input returns the Polish validation message', async ({ request }) => {
  const token = await getAuthToken(request, 'admin')
  const headers = { Authorization: `Bearer ${token}`, Cookie: 'locale=pl' }
  const cases = [
    { method: 'GET', path: '/api/dictionaries/missing-id/entries', data: undefined },
    { method: 'POST', path: '/api/dictionaries/missing-id/entries', data: { value: '' } },
    { method: 'POST', path: '/api/progress/jobs', data: {} },
    { method: 'GET', path: '/api/auth/roles/acl', data: undefined },
    { method: 'PUT', path: '/api/auth/roles/acl', data: {} },
  ]
  for (const { method, path, data } of cases) {
    await test.step(`${method} ${path}`, async () => {
      const response = await request.fetch(path, { method, headers, data })
      expect(response.status()).toBe(400)
      expect((await response.json()).error).toBe('Nieprawidłowe dane wejściowe')
    })
  }
})
