import { expect, test } from '@playwright/test'
import {
  apiRequest,
  getAuthToken,
  withCredentialIsolatedRequest,
} from '@open-mercato/core/modules/core/__integration__/helpers/api'

const VALID_PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53,
  0xde, 0x00, 0x00, 0x00, 0x0c, 0x49, 0x44, 0x41,
  0x54, 0x08, 0xd7, 0x63, 0xf8, 0xcf, 0xc0, 0x00,
  0x00, 0x03, 0x01, 0x01, 0x00, 0x18, 0xdd, 0x8d,
  0xb0, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e,
  0x44, 0xae, 0x42, 0x60, 0x82,
])

test.describe('TC-STG-14660: Public storage uploads cannot reach the Next.js image optimizer', () => {
  test('returns 404 from /_next/image for a public uploaded PNG without auth', async ({
    request,
  }) => {
    const token = await getAuthToken(request, 'admin')
    const uploadedKeys: string[] = []
    const namespace = `qaimg${Date.now().toString(36).slice(-6)}`

    try {
      const uploadRes = await request.post('/api/storage-providers/local/objects', {
        headers: { Authorization: `Bearer ${token}` },
        multipart: {
          namespace,
          visibility: 'public',
          file: {
            name: 'probe.png',
            mimeType: 'image/png',
            buffer: VALID_PNG_BYTES,
          },
        },
      })
      expect(uploadRes.status()).toBe(201)
      const uploaded = (await uploadRes.json()) as {
        key: string
        publicUrl?: string
      }
      uploadedKeys.push(uploaded.key)
      expect(uploaded.publicUrl).toBeTruthy()

      const publicPath = new URL(uploaded.publicUrl!, 'http://localhost').pathname
      expect(publicPath).toMatch(/^\/api\/storage-providers\/public\//)

      await withCredentialIsolatedRequest(async (anonRequest) => {
        // Control: the public upload itself is served without authentication or cookies.
        const publicRes = await anonRequest.get(publicPath)
        expect(publicRes.status()).toBe(200)
        expect(publicRes.headers()['content-type']).toBe('image/png')

        // Regression: the Next.js image optimizer endpoint is disabled (404).
        const optimizerRes = await anonRequest.get(
          `/_next/image?url=${encodeURIComponent(publicPath)}&w=640&q=75`,
          {
            headers: { Accept: 'image/webp' },
          },
        )
        expect(optimizerRes.status()).toBe(404)
      })
    } finally {
      for (const key of uploadedKeys) {
        await apiRequest(request, 'DELETE', '/api/storage-providers/local/objects', {
          token,
          data: { key },
        }).catch(() => undefined)
      }
    }
  })
})
