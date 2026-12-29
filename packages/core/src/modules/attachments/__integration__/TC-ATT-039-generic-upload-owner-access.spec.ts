import { expect, test } from '@playwright/test'
import { withAttachmentOwnerFixture } from '@open-mercato/core/helpers/integration/attachmentAccessFixtures'
import { deleteAttachmentIfExists } from '@open-mercato/core/helpers/integration/attachmentsFixtures'
import { withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = { dependsOnModules: ['documents'] }

test('TC-ATT-039: generic upload denies a document owner or assignment the caller cannot edit', async ({ request }) => {
  await withAttachmentOwnerFixture(request, async (fixture) => {
    const uploaded = new Set<string>()
    const attemptUpload = (token: string, input: {
      entityId: string; recordId: string; label: string; assignment?: { type: string; id: string }
    }) => withCredentialIsolatedRequest(async (isolated) => {
      const response = await isolated.post('/api/attachments', {
        headers: { Authorization: `Bearer ${token}` },
        multipart: {
          entityId: input.entityId,
          recordId: input.recordId,
          file: { name: `${fixture.prefix}-${input.label}.txt`, mimeType: 'text/plain', buffer: Buffer.from(input.label) },
          ...(input.assignment ? { assignments: JSON.stringify([input.assignment]) } : {}),
        },
      })
      const body = await readJsonSafe<{ item?: { id?: string } }>(response)
      const attachmentId = body?.item?.id
      if (attachmentId) uploaded.add(attachmentId)
      return { status: response.status(), attachmentId }
    })

    try {
      expect((await attemptUpload(fixture.recipient.token, {
        entityId: 'documents:document', recordId: fixture.visible, label: 'viewer',
      })).status).toBe(404)
      expect((await attemptUpload(fixture.unshared.token, {
        entityId: 'documents:document', recordId: fixture.hidden, label: 'unshared',
      })).status).toBe(404)
      expect((await attemptUpload(fixture.recipient.token, {
        entityId: 'attachments:library', recordId: fixture.prefix, label: 'assignment',
        assignment: { type: 'documents:document', id: fixture.hidden },
      })).status).toBe(404)

      await fixture.share(fixture.visible, 'editor')
      const allowed = await attemptUpload(fixture.recipient.token, {
        entityId: 'documents:document', recordId: fixture.visible, label: 'editor',
      })
      expect(allowed.status).toBe(200)
      expect(allowed.attachmentId).toBeTruthy()
    } finally {
      for (const id of uploaded) await deleteAttachmentIfExists(request, fixture.admin, id)
    }
  })
})
