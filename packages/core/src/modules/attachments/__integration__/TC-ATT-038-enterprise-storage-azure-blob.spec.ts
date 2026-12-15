import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'

const enterpriseEnabled = process.env.OM_ENABLE_ENTERPRISE_MODULES === 'true'
const azureConfigured = Boolean(process.env.OM_STORAGE_AZURE_CONTAINER && (process.env.OM_STORAGE_AZURE_ACCOUNT_NAME || process.env.OM_STORAGE_AZURE_CONNECTION_STRING || process.env.OM_STORAGE_AZURE_ENDPOINT))

test.describe('TC-ATT-038: Enterprise Azure Blob Storage provider integration', () => {
  test('enforces Enterprise edition gate or performs round-trip Azure Blob upload/download/delete when configured', async ({
    request,
  }) => {
    const token = await getAuthToken(request, 'admin')

    if (!enterpriseEnabled || !azureConfigured) {
      const probeRes = await apiRequest(request, 'POST', '/api/storage-providers/azure-blob/probe', { token })
      expect([404, 503]).toContain(probeRes.status())
      return
    }

    const namespace = `qaaz${Date.now().toString(36).slice(-6)}`
    let uploadedKey: string | null = null
    try {
      const uploadRes = await request.post('/api/storage-providers/azure-blob/objects', {
        headers: { Authorization: `Bearer ${token}` },
        multipart: {
          namespace,
          file: { name: 'azure-test.txt', mimeType: 'text/plain', buffer: Buffer.from('azure-enterprise-bytes') },
        },
      })
      expect(uploadRes.status()).toBe(201)
      const uploaded = (await uploadRes.json()) as { key: string; downloadUrl: string }
      uploadedKey = uploaded.key

      const dlRes = await request.get(uploaded.downloadUrl, {
        headers: { Authorization: `Bearer ${token}` },
      })
      expect(dlRes.status()).toBe(200)
      expect(await dlRes.text()).toBe('azure-enterprise-bytes')
    } finally {
      if (uploadedKey) {
        await apiRequest(request, 'DELETE', '/api/storage-providers/azure-blob/objects', {
          token,
          data: { key: uploadedKey },
        }).catch(() => undefined)
      }
    }
  })
})
