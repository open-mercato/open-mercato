import { expect, test } from '@playwright/test'
import { withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'

test.describe('TC-CHKT-13973: malformed anonymous checkout pay slug', () => {
  test('returns 404 without 500 or database driver error for malformed checkout slugs', async () => {
    await withCredentialIsolatedRequest(async (anonymous) => {
      const nulResponse = await anonymous.get('/api/checkout/pay/%00')
      const nulBodyText = await nulResponse.text()

      expect([400, 404]).toContain(nulResponse.status())
      expect(nulBodyText.toLowerCase()).not.toContain('invalid message format')
      expect(nulBodyText.toLowerCase()).not.toContain('internal server error')

      const badSlugResponse = await anonymous.get('/api/checkout/pay/bad.slug')
      expect(badSlugResponse.status()).toBe(404)
      await expect(badSlugResponse.json()).resolves.toMatchObject({
        error: expect.any(String),
      })

      const logoResponse = await anonymous.get('/api/checkout/pay/bad.slug/logo')
      expect(logoResponse.status()).toBe(404)

      const statusResponse = await anonymous.get('/api/checkout/pay/bad.slug/status/not-a-uuid')
      expect(statusResponse.status()).toBe(404)

      const verifyResponse = await anonymous.post('/api/checkout/pay/bad.slug/verify-password', {
        headers: { 'content-type': 'application/json' },
        data: JSON.stringify({ password: 'secret' }),
      })
      expect(verifyResponse.status()).toBe(401)
    })
  })
})
