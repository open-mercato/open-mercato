import { expect, test } from '@playwright/test'
import { withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'

test.describe('TC-FORMS-13973: malformed anonymous public distribution slug', () => {
  test('returns 404 without raw database driver error for malformed distribution slugs', async () => {
    await withCredentialIsolatedRequest(async (anonymous) => {
      const nulResponse = await anonymous.get('/api/forms/public/distributions/%00')
      const nulBodyText = await nulResponse.text()

      expect([400, 404]).toContain(nulResponse.status())
      expect(nulBodyText.toLowerCase()).not.toContain('invalid message format')
      expect(nulBodyText).not.toContain('INTERNAL_ERROR')

      const badSlugResponse = await anonymous.get('/api/forms/public/distributions/bad.slug')
      expect(badSlugResponse.status()).toBe(404)
      await expect(badSlugResponse.json()).resolves.toEqual({
        error: 'NOT_FOUND',
        message: 'Distribution not found.',
      })
    })
  })

  test('fails closed without 500 for malformed embed-policy slugs', async () => {
    await withCredentialIsolatedRequest(async (anonymous) => {
      for (const path of [
        '/api/forms/public/distributions/%00/embed-policy',
        '/api/forms/public/distributions/bad.slug/embed-policy',
      ]) {
        const response = await anonymous.get(path)

        expect(response.status(), path).toBe(200)
        await expect(response.json()).resolves.toEqual({
          frame_ancestors: "frame-ancestors 'none'",
          embeddable: false,
        })
      }
    })
  })
})
