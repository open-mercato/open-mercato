import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import sharp from 'sharp'
import { OWNER_ACCESS_PNG, ownerPolicyRequest, withAttachmentOwnerFixture, type OwnerAccessItem, type OwnerAccessList } from '@open-mercato/core/helpers/integration/attachmentAccessFixtures'

import { getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import { deleteAttachmentIfExists, uploadAttachmentFixture } from '@open-mercato/core/helpers/integration/attachmentsFixtures'
import { setRoleAclFeatures } from '@open-mercato/core/helpers/integration/authFixtures'
import { createOrganizationInDb, withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = { dependsOnModules: ['documents', 'catalog', 'customers', 'sync_excel'] }

test('TC-ATT-017: host bytes use the real document share policy and retain unrelated owners', async ({ request }) => {
  await withAttachmentOwnerFixture(request, async (fixture) => {
    const file = await fixture.uploadProxy(fixture.visible)
    for (const path of [file.url, `/api/attachments/file/${file.attachmentId}`, `/api/attachments/image/${file.attachmentId}?width=16`]) {
      const allowed = await ownerPolicyRequest('GET', path, fixture.recipient.token)
      expect(allowed.status, path).toBe(200)
      expect(allowed.headers['cache-control']).toContain('private, no-store')
      expect(allowed.headers['content-type']).toContain('image/png')
      if (!path.includes('/image/')) expect(allowed.bytes).toEqual(OWNER_ACCESS_PNG)
      else expect((await sharp(allowed.bytes).raw().toBuffer({ resolveWithObject: true })).info).toMatchObject({ width: 16, height: 16 })
      const denied = await ownerPolicyRequest('GET', path, fixture.unshared.token)
      expect(denied.status, path).toBe(path.startsWith('/api/documents/') ? 403 : 404)
      expect(denied.bytes.equals(OWNER_ACCESS_PNG)).toBe(false)
    }
    const publicImage = await fixture.uploadPublicImage(fixture.visible)
    for (const kind of ['file', 'image']) {
      const path = `/api/attachments/${kind}/${publicImage}${kind === 'image' ? '?width=16' : ''}`
      const allowed = await ownerPolicyRequest('GET', path, fixture.recipient.token)
      expect(allowed.status).toBe(200)
      expect(allowed.headers['cache-control']).toBe('private, no-store')
      expect((await sharp(allowed.bytes).raw().toBuffer({ resolveWithObject: true })).info.width).toBe(kind === 'image' ? 16 : 2)
      const denied = await ownerPolicyRequest('GET', path, fixture.unshared.token)
      expect(denied.status).toBe(404)
      expect(denied.headers['cache-control']).toBe('private, no-store')
    }
    const libraryFile = await fixture.upload(randomUUID(), 'unrelated-library', { entityId: 'attachments:library' })
    const libraryRead = await ownerPolicyRequest('GET', `/api/attachments/file/${libraryFile}`, fixture.unshared.token)
    expect(libraryRead.status).toBe(200)
    expect(libraryRead.headers['cache-control']).toBe('private, no-store')

    const superadmin = await getAuthToken(request, 'superadmin')
    let unauthorizedModuleFile: string | null = null
    try {
      const uploaded = await uploadAttachmentFixture(request, superadmin, {
        entityId: 'sync_excel:import',
        recordId: randomUUID(),
        fileName: `${fixture.prefix}-unauthorized-module.txt`,
        mimeType: 'text/plain',
        buffer: Buffer.from(`${fixture.prefix}-unauthorized-module-content`),
      })
      unauthorizedModuleFile = uploaded.id
      const deniedModuleRead = await ownerPolicyRequest('GET', `/api/attachments/file/${unauthorizedModuleFile}`, fixture.unshared.token)
      expect(deniedModuleRead.status).toBe(403)
      expect(deniedModuleRead.bytes.equals(OWNER_ACCESS_PNG)).toBe(false)
    } finally {
      await deleteAttachmentIfExists(request, superadmin, unauthorizedModuleFile)
    }
  })
})

test('TC-ATT-017: Sync Excel uploads follow live scoped view and run grants', async ({ request }) => {
  await withAttachmentOwnerFixture(request, async (fixture) => {
    const { admin, roleId, recipient, prefix } = fixture
    const { tenantId, organizationId } = getTokenContext(admin)
    const attachmentFeatures = ['attachments.view', 'attachments.manage']
    const setFeatures = (features: string[]) => setRoleAclFeatures(request, admin, { roleId, features })
    const csv = Buffer.from('Record Id,Lead Name\nowner-test,Attachment Owner Test\n')
    let uploadId: string | undefined
    let attachmentId: string | undefined
    let imageId: string | undefined
    try {
      uploadId = await withCredentialIsolatedRequest(async (isolated) => {
        const response = await isolated.post('/api/sync_excel/upload', {
          headers: {
            Authorization: `Bearer ${admin}`,
            Cookie: `om_selected_tenant=${tenantId}; om_selected_org=${organizationId}`,
          },
          multipart: {
            entityType: 'customers.person',
            file: { name: `${prefix}.csv`, mimeType: 'text/csv', buffer: csv },
          },
        })
        expect(response.status()).toBe(200)
        return (await readJsonSafe<{ uploadId: string }>(response))?.uploadId
      })
      expect(uploadId).toBeTruthy()
      attachmentId = await withClient(async (client) => {
        const result = await client.query<{ attachment_id: string }>(
          'select attachment_id from sync_excel_uploads where id = $1 and tenant_id = $2 and organization_id = $3',
          [uploadId, tenantId, organizationId],
        )
        return result.rows[0]?.attachment_id
      })
      if (!attachmentId || !uploadId) throw new Error('[internal] Sync Excel upload did not create an attachment')
      const image = await uploadAttachmentFixture(request, admin, {
        entityId: 'sync_excel:upload', recordId: uploadId,
        fileName: `${prefix}.png`, mimeType: 'image/png', buffer: OWNER_ACCESS_PNG,
      })
      imageId = image.id
      const path = `/api/attachments/file/${attachmentId}`
      const imagePath = `/api/attachments/image/${imageId}?width=16`
      const detailPath = `/api/attachments/library/${attachmentId}`
      const listPath = `/api/attachments?entityId=sync_excel%3Aupload&recordId=${uploadId}`
      const libraryPath = `/api/attachments/library?search=${encodeURIComponent(prefix)}`

      await setFeatures(attachmentFeatures)
      const token = await recipient.refreshToken()
      for (const deniedPath of [path, imagePath, detailPath, listPath]) {
        expect((await ownerPolicyRequest('GET', deniedPath, token)).status, deniedPath).toBe(403)
      }
      const hidden = await ownerPolicyRequest<OwnerAccessList>('GET', libraryPath, token)
      expect(hidden.status).toBe(200)
      expect(hidden.body).toMatchObject({ items: [], total: 0 })

      await setFeatures([...attachmentFeatures, 'sync_excel.view'])
      const allowed = await ownerPolicyRequest('GET', path, token)
      expect(allowed.status).toBe(200)
      expect(allowed.bytes).toEqual(csv)
      const rendered = await ownerPolicyRequest('GET', imagePath, token)
      expect(rendered.status).toBe(200)
      expect(rendered.headers['cache-control']).toBe('private, no-store')
      expect((await sharp(rendered.bytes).metadata()).width).toBe(16)
      const detail = await ownerPolicyRequest<{ item: OwnerAccessItem }>('GET', detailPath, token)
      expect(detail.status).toBe(200)
      expect(detail.body?.item.id).toBe(attachmentId)
      for (const collectionPath of [listPath, libraryPath]) {
        const collection = await ownerPolicyRequest<OwnerAccessList>('GET', collectionPath, token)
        expect(collection.status, collectionPath).toBe(200)
        expect(collection.body?.items.map((item) => item.id).sort()).toEqual([attachmentId, imageId].sort())
      }
      const deletePath = `/api/attachments?id=${attachmentId}`
      expect((await ownerPolicyRequest('DELETE', deletePath, token)).status).toBe(403)
      const retained = await ownerPolicyRequest('GET', path, token)
      expect(retained.status).toBe(200)
      expect(retained.bytes).toEqual(csv)

      const foreignOrgId = await createOrganizationInDb({ name: `${prefix}-foreign`, tenantId })
      try {
        await withClient((client) => client.query(
          'update sync_excel_uploads set organization_id = $1 where id = $2 and tenant_id = $3',
          [foreignOrgId, uploadId, tenantId],
        ))
        expect((await ownerPolicyRequest('GET', path, token)).status).toBe(404)
        expect((await ownerPolicyRequest('GET', imagePath, token)).status).toBe(404)
      } finally {
        await withClient(async (client) => {
          await client.query('update sync_excel_uploads set organization_id = $1 where id = $2 and tenant_id = $3',
            [organizationId, uploadId, tenantId])
          await client.query('delete from organizations where id = $1 and tenant_id = $2', [foreignOrgId, tenantId])
        })
      }

      await setFeatures(attachmentFeatures)
      const revoked = await ownerPolicyRequest('GET', path, token)
      expect(revoked.status).toBe(403)
      expect(revoked.bytes.equals(csv)).toBe(false)
      expect((await ownerPolicyRequest('GET', imagePath, token)).status).toBe(403)
    } finally {
      try {
        for (const id of [imageId, attachmentId].filter(Boolean)) {
          const deleted = await ownerPolicyRequest('DELETE', `/api/attachments?id=${id}`, admin)
          expect(deleted.status).toBe(200)
        }
      } finally {
        if (uploadId) {
          await withClient((client) => client.query(
            'delete from sync_excel_uploads where id = $1 and tenant_id = $2 and organization_id = $3',
            [uploadId, tenantId, organizationId],
          ))
        }
      }
    }
  })
})
