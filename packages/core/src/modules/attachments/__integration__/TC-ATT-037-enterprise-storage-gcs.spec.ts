import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'

const enterpriseEnabled = process.env.OM_ENABLE_ENTERPRISE_MODULES === 'true'
const gcsConfigured = Boolean(process.env.OM_STORAGE_GCS_BUCKET)

test.describe('TC-ATT-037: Enterprise Google Cloud Storage provider integration', () => {
  test('enforces Enterprise edition gate or performs round-trip GCS upload/download/delete when configured', async ({
    request,
  }) => {
    const token = await getAuthToken(request, 'admin')

    if (!enterpriseEnabled || !gcsConfigured) {
      const probeRes = await apiRequest(request, 'POST', '/api/storage-providers/gcs/probe', { token })
      expect([404, 503]).toContain(probeRes.status())
      return
    }

    const namespace = `qagcs${Date.now().toString(36).slice(-6)}`
    let uploadedKey: string | null = null
    try {
      const uploadRes = await request.post('/api/storage-providers/gcs/objects', {
        headers: { Authorization: `Bearer ${token}` },
        multipart: {
          namespace,
          file: { name: 'gcs-test.txt', mimeType: 'text/plain', buffer: Buffer.from('gcs-enterprise-bytes') },
        },
      })
      expect(uploadRes.status()).toBe(201)
      const uploaded = (await uploadRes.json()) as { key: string; downloadUrl: string }
      uploadedKey = uploaded.key

      const dlRes = await request.get(uploaded.downloadUrl, {
        headers: { Authorization: `Bearer ${token}` },
      })
      expect(dlRes.status()).toBe(200)
      expect(await dlRes.text()).toBe('gcs-enterprise-bytes')
    } finally {
      if (uploadedKey) {
        await apiRequest(request, 'DELETE', '/api/storage-providers/gcs/objects', {
          token,
          data: { key: uploadedKey },
        }).catch(() => undefined)
      }
    }
  })
})
