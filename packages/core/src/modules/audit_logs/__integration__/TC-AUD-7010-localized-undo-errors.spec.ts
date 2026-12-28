import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

test.describe('TC-AUD-7010: Audit undo errors localize to active locale', () => {
  test('returns Polish and English localized errors for invalid and unavailable undo tokens', async ({
    request,
  }) => {
    const token = await getAuthToken(request, 'admin')

    const plUnavailable = await apiRequest(request, 'POST', '/api/audit_logs/audit-logs/actions/undo', {
      token,
      headers: { cookie: 'locale=pl' },
      data: { undoToken: 'non-existent-undo-token-7010' },
    })
    expect(plUnavailable.status()).toBe(400)
    expect((await readJsonSafe<{ error?: string }>(plUnavailable))?.error).toBe(
      'Token cofania jest niedostępny',
    )

    const plInvalid = await apiRequest(request, 'POST', '/api/audit_logs/audit-logs/actions/undo', {
      token,
      headers: { cookie: 'locale=pl' },
      data: { undoToken: '   ' },
    })
    expect(plInvalid.status()).toBe(400)
    expect((await readJsonSafe<{ error?: string }>(plInvalid))?.error).toBe(
      'Nieprawidłowy token cofania',
    )

    const enUnavailable = await apiRequest(request, 'POST', '/api/audit_logs/audit-logs/actions/undo', {
      token,
      headers: { cookie: 'locale=en' },
      data: { undoToken: 'non-existent-undo-token-7010' },
    })
    expect(enUnavailable.status()).toBe(400)
    expect((await readJsonSafe<{ error?: string }>(enUnavailable))?.error).toBe(
      'Undo token not available',
    )
  })
})
