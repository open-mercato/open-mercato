import { expect, test } from '@playwright/test'
import { withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'

test.describe('TC-CHKT-13973: malformed anonymous checkout pay slug', () => {
  test('returns 404 without 500 or database driver error for NUL-byte checkout slug', async () => {
    await withCredentialIsolatedRequest(async (anonymous) => {
      const response = await anonymous.get('/api/checkout/pay/%00')
      const bodyText = await response.text()

      expect([400, 404]).toContain(response.status())
      expect(bodyText.toLowerCase()).not.toContain('invalid message format')
      expect(bodyText.toLowerCase()).not.toContain('internal server error')
    })
  })
})
