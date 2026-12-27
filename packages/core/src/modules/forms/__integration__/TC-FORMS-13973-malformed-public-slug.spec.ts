import { expect, test } from '@playwright/test'
import { withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'

test.describe('TC-FORMS-13973: malformed anonymous public distribution slug', () => {
  test('returns 404 without raw database driver error for NUL-byte distribution slug', async () => {
    await withCredentialIsolatedRequest(async (anonymous) => {
      const response = await anonymous.get('/api/forms/public/distributions/%00')
      const bodyText = await response.text()

      expect([400, 404]).toContain(response.status())
      expect(bodyText.toLowerCase()).not.toContain('invalid message format')
      expect(bodyText).not.toContain('INTERNAL_ERROR')
    })
  })

  test('fails closed without 500 for NUL-byte embed-policy slug', async () => {
    await withCredentialIsolatedRequest(async (anonymous) => {
      const response = await anonymous.get('/api/forms/public/distributions/%00/embed-policy')

      expect(response.status()).toBe(200)
      await expect(response.json()).resolves.toEqual({
        frame_ancestors: "frame-ancestors 'none'",
        embeddable: false,
      })
    })
  })
})
