import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'
import { readJsonSafe } from '@open-mercato/core/modules/core/__integration__/helpers/generalFixtures'
import { deleteAttachmentIfExists } from '@open-mercato/core/modules/core/__integration__/helpers/attachmentsFixtures'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'

test.describe('TC-ATT-035: Partition storage validation, optimistic locking, and attachment read semantics', () => {
  test('tracks hasAttachments, rejects stale concurrent edits and unsupported drivers, and reads uploaded files cleanly', async ({
    request,
  }) => {
    const token = await getAuthToken(request, 'admin')
    const suffix = Date.now().toString(36).slice(-6)
    const partitionCode = `qaSwitch${suffix}`
    let partitionId: string | null = null
    let attachmentId: string | null = null

    try {
      const createRes = await apiRequest(request, 'POST', '/api/attachments/partitions', {
        token,
        data: {
          code: partitionCode,
          title: `QA Switch ${suffix}`,
          storageDriver: 'local',
          isPublic: false,
          requiresOcr: false,
        },
      })
      if (createRes.status() === 403) {
        const lockedBody = await readJsonSafe<{ error?: string }>(createRes)
        expect(lockedBody?.error).toContain('managed by the environment')
        test.skip(true, 'Attachment partitions are environment-locked in demo/onboarding mode')
      }
      expect(createRes.status()).toBe(201)
      const created = (await createRes.json()) as { item: { id: string; updatedAt: string } }
      partitionId = created.item.id

      // Reject legacyPublic and unregistered driver keys
      const legacyRes = await apiRequest(request, 'PUT', '/api/attachments/partitions', {
        token,
        data: { id: partitionId, code: partitionCode, title: `QA Switch ${suffix}`, storageDriver: 'legacyPublic' },
      })
      expect(legacyRes.status()).toBe(400)

      const unknownRes = await apiRequest(request, 'PUT', '/api/attachments/partitions', {
        token,
        data: { id: partitionId, code: partitionCode, title: `QA Switch ${suffix}`, storageDriver: 'nonexistent-cloud' },
      })
      expect(unknownRes.status()).toBe(400)

      // Stale optimistic lock header returns 409
      const staleRes = await request.put('/api/attachments/partitions', {
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          [OPTIMISTIC_LOCK_HEADER_NAME]: '2020-01-01T00:00:00.000Z',
        },
        data: { id: partitionId, code: partitionCode, title: 'Stale Update' },
      })
      expect(staleRes.status()).toBe(409)

      // Upload attachment to this local partition
      const uploadRes = await request.post('/api/attachments', {
        headers: { Authorization: `Bearer ${token}` },
        multipart: {
          entityId: 'attachments:attachment',
          recordId: partitionId,
          partitionCode,
          file: {
            name: 'contract-v1.txt',
            mimeType: 'text/plain',
            buffer: Buffer.from('historical-local-attachment-bytes'),
          },
        },
      })
      expect(uploadRes.status()).toBe(200)
      const uploaded = (await uploadRes.json()) as { item?: { id: string } }
      attachmentId = uploaded.item?.id ?? null
      expect(attachmentId).toBeTruthy()

      // Verify GET /api/attachments/partitions marks hasAttachments: true
      const listRes = await apiRequest(request, 'GET', '/api/attachments/partitions', { token })
      expect(listRes.status()).toBe(200)
      const listBody = (await listRes.json()) as { items: Array<{ id: string; hasAttachments?: boolean }> }
      expect(listBody.items.find((p) => p.id === partitionId)?.hasAttachments).toBe(true)

      // Verify attachment bytes remain readable via /api/attachments/file/[id]
      const readRes = await request.get(`/api/attachments/file/${attachmentId}`, {
        headers: { Authorization: `Bearer ${token}` },
      })
      expect(readRes.status()).toBe(200)
      expect(await readRes.text()).toBe('historical-local-attachment-bytes')
    } finally {
      await deleteAttachmentIfExists(request, token, attachmentId)
      if (partitionId) {
        await apiRequest(request, 'DELETE', `/api/attachments/partitions?id=${encodeURIComponent(partitionId)}`, {
          token,
        }).catch(() => undefined)
      }
    }
  })
})
