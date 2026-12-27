import { expect, test } from '@playwright/test'
import { withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'

test.describe('TC-SSO-015: malformed anonymous HRD input', () => {
  test('returns 400 without 500 for invalid, empty, or non-object JSON on POST /api/sso/hrd', async () => {
    await withCredentialIsolatedRequest(async (anonymous) => {
      for (const payload of [
        '{invalid json',
        'not-json',
        '',
        '"foo"',
        '123',
        '[]',
        'null',
        '{"email":"a\\u0000b@example.com"}',
      ]) {
        const response = await anonymous.post('/api/sso/hrd', {
          headers: { 'content-type': 'application/json' },
          data: payload,
        })
        const bodyText = await response.text()

        expect(response.status(), `payload=${payload}`).toBe(400)
        expect(bodyText.toLowerCase()).not.toContain('syntaxerror')
        expect(bodyText.toLowerCase()).not.toContain('internal server error')
      }
    })
  })
})
