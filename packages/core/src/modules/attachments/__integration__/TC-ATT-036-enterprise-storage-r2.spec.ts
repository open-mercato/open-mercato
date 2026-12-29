import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'

const enterpriseEnabled = process.env.OM_ENABLE_ENTERPRISE_MODULES === 'true'
const r2Configured = Boolean(process.env.OM_STORAGE_R2_BUCKET && (process.env.OM_STORAGE_R2_ACCOUNT_ID || process.env.OM_STORAGE_R2_ENDPOINT))

test.describe('TC-ATT-036: Enterprise Cloudflare R2 storage provider integration', () => {
  test('enforces Enterprise edition gate or performs round-trip R2 upload/download/delete when configured', async ({
    request,
  }) => {
    const token = await getAuthToken(request, 'admin')

    if (!enterpriseEnabled || !r2Configured) {
      // Verify fail-closed behavior when Enterprise R2 is not enabled/registered
      const probeRes = await apiRequest(request, 'POST', '/api/storage-providers/cloudflare-r2/probe', { token })
      expect([404, 503]).toContain(probeRes.status())
      return
    }

    const namespace = `qar2${Date.now().toString(36).slice(-6)}`
    let uploadedKey: string | null = null
    try {
      const uploadRes = await request.post('/api/storage-providers/cloudflare-r2/objects', {
        headers: { Authorization: `Bearer ${token}` },
        multipart: {
          namespace,
          file: { name: 'r2-test.txt', mimeType: 'text/plain', buffer: Buffer.from('r2-enterprise-bytes') },
        },
      })
      expect(uploadRes.status()).toBe(201)
      const uploaded = (await uploadRes.json()) as { key: string; downloadUrl: string }
      uploadedKey = uploaded.key

      const dlRes = await request.get(uploaded.downloadUrl, {
        headers: { Authorization: `Bearer ${token}` },
      })
      expect(dlRes.status()).toBe(200)
      expect(await dlRes.text()).toBe('r2-enterprise-bytes')
    } finally {
      if (uploadedKey) {
        await apiRequest(request, 'DELETE', '/api/storage-providers/cloudflare-r2/objects', {
          token,
          data: { key: uploadedKey },
        }).catch(() => undefined)
      }
    }
  })
})
