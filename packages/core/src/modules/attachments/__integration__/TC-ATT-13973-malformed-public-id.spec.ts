import { expect, test } from '@playwright/test'
import { withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'

test.describe('TC-ATT-13973: malformed anonymous attachment IDs', () => {
  test('returns 400 without 500 or database driver text for non-UUID attachment file and image IDs', async () => {
    await withCredentialIsolatedRequest(async (anonymous) => {
      for (const path of [
        '/api/attachments/file/not-a-uuid',
        '/api/attachments/image/not-a-uuid',
        '/api/attachments/file/%00',
        '/api/attachments/image/%00',
      ]) {
        const response = await anonymous.get(path)
        const bodyText = await response.text()

        expect([400, 404], path).toContain(response.status())
        expect(bodyText.toLowerCase(), path).not.toContain('invalid input syntax')
        expect(bodyText.toLowerCase(), path).not.toContain('invalid message format')
      }
    })
  })
})
