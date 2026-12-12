import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { setRoleAclFeatures } from '@open-mercato/core/helpers/integration/authFixtures'
import { uploadAttachmentFixture, deleteAttachmentIfExists } from '@open-mercato/core/helpers/integration/attachmentsFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { expectId } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  OWNER_ACCESS_FEATURES,
  OWNER_ACCESS_PNG,
  ownerPolicyRequest,
  withAttachmentOwnerFixture,
  type OwnerAccessItem,
  type OwnerAccessList,
} from '@open-mercato/core/helpers/integration/attachmentAccessFixtures'
import { csvFilePart, ENTITY_TYPE, readJson, uploadMultipart } from './helpers/syncExcel'

export const integrationMeta = {
  dependsOnModules: ['attachments', 'documents', 'sync_excel'],
}

const UPLOAD_ENTITY_ID = 'sync_excel:upload'

/**
 * TC-SX-010: generic attachment routes enforce `sync_excel.view` and the live,
 * same-scope `SyncExcelUpload` row for `sync_excel:upload` attachments (#8763).
 *
 * A narrow actor holding only generic attachment features is denied the list,
 * library list, library metadata, file and image routes for an import upload
 * stored by `POST /api/sync_excel/upload`; granting `sync_excel.view` restores
 * access. Even with the feature, an attachment whose upload row is missing,
 * lives in another organization, or has been deleted, and a copy of the real
 * attachment in another tenant, stay denied.
 */
test('TC-SX-010: generic attachment routes require sync_excel.view and a live in-scope upload', async ({ request }) => {
  test.slow()
  await withAttachmentOwnerFixture(request, async (fixture) => {
    const extraAttachments: string[] = []
    const uploadIds: string[] = []
    const ownScopeOrphans: string[] = []
    try {
      const fileName = `${fixture.prefix}-import.csv`
      const csv = `Record Id,Lead Name,Email\n${fixture.prefix},Sample Lead,sample@example.com\n`
      const uploaded = await uploadMultipart(request, fixture.admin, {
        entityType: ENTITY_TYPE,
        file: csvFilePart({ name: fileName, content: csv }),
      })
      expect(uploaded.status()).toBe(200)
      const uploadId = expectId((await readJson(uploaded)).uploadId, 'sync_excel upload must return uploadId')
      uploadIds.push(uploadId)
      const stored = await withClient((client) => client.query<{ attachment_id: string; partition_code: string; entity_id: string }>(
        `select upload.attachment_id, attachment.partition_code, attachment.entity_id
         from sync_excel_uploads as upload join attachments as attachment on attachment.id = upload.attachment_id
         where upload.id = $1`,
        [uploadId],
      ))
      expect(stored.rows).toHaveLength(1)
      const csvAttachment = stored.rows[0].attachment_id
      extraAttachments.push(csvAttachment)
      expect(stored.rows[0]).toMatchObject({ partition_code: 'privateAttachments', entity_id: UPLOAD_ENTITY_ID })

      const requirement = await withClient((client) => client.query<{ requirements: unknown }>(
        `select partition.access_resolver_requirements as requirements
         from attachments as attachment join attachment_partitions as partition on partition.code = attachment.partition_code
           and (partition.tenant_id is null or partition.tenant_id = attachment.tenant_id)
           and (partition.organization_id is null or partition.organization_id = attachment.organization_id)
         where attachment.id = $1`,
        [csvAttachment],
      ))
      expect(requirement.rows.length).toBeGreaterThan(0)
      for (const row of requirement.rows) {
        expect(row.requirements).toEqual(expect.arrayContaining([
          { resolverId: 'sync_excel.upload-attachments', targetEntity: UPLOAD_ENTITY_ID },
        ]))
      }

      const image = await uploadAttachmentFixture(request, fixture.admin, {
        entityId: UPLOAD_ENTITY_ID, recordId: uploadId,
        fileName: `${fixture.prefix}-preview.png`, mimeType: 'image/png', buffer: OWNER_ACCESS_PNG,
      })
      extraAttachments.push(image.id)
      expect(image.partitionCode).toBe('privateAttachments')

      const listPath = `/api/attachments?entityId=${encodeURIComponent(UPLOAD_ENTITY_ID)}&recordId=${uploadId}`
      const libraryPath = `/api/attachments/library?search=${encodeURIComponent(fixture.prefix)}`
      const expectDenied = async (token: string, ids: string[], label: string) => {
        for (const id of ids) {
          for (const path of [`/api/attachments/file/${id}`, `/api/attachments/image/${id}?width=16`, `/api/attachments/library/${id}`]) {
            const denied = await ownerPolicyRequest('GET', path, token)
            expect(denied.status, `${label}: ${path}`).toBe(404)
            expect(denied.bytes.toString()).not.toContain(fixture.prefix)
          }
        }
        const library = await ownerPolicyRequest<OwnerAccessList>('GET', libraryPath, token)
        expect(library.status, `${label}: library list`).toBe(200)
        for (const id of ids) expect(library.body?.items.map((item) => item.id) ?? []).not.toContain(id)
      }

      await setRoleAclFeatures(request, fixture.admin, { roleId: fixture.roleId, features: OWNER_ACCESS_FEATURES })
      const narrow = await fixture.unshared.refreshToken()
      await expectDenied(narrow, [csvAttachment, image.id], 'without sync_excel.view')
      const narrowList = await ownerPolicyRequest<OwnerAccessList>('GET', listPath, narrow)
      expect(narrowList.status).toBe(200)
      expect(narrowList.body).toMatchObject({ items: [] })
      const narrowPreview = await ownerPolicyRequest('GET', `/api/sync_excel/preview?uploadId=${uploadId}&entityType=${ENTITY_TYPE}`, narrow)
      expect(narrowPreview.status, 'the native preview applies the same gate').toBe(403)

      await setRoleAclFeatures(request, fixture.admin, {
        roleId: fixture.roleId, features: [...OWNER_ACCESS_FEATURES, 'sync_excel.view'],
      })
      const viewer = await fixture.unshared.refreshToken()
      const csvFile = await ownerPolicyRequest('GET', `/api/attachments/file/${csvAttachment}`, viewer)
      expect(csvFile.status).toBe(200)
      expect(csvFile.headers['cache-control']).toContain('private, no-store')
      expect(csvFile.bytes.toString('utf8')).toBe(csv)
      const imageFile = await ownerPolicyRequest('GET', `/api/attachments/image/${image.id}?width=16`, viewer)
      expect(imageFile.status).toBe(200)
      expect(imageFile.headers['content-type']).toContain('image/')
      const detail = await ownerPolicyRequest<{ item: OwnerAccessItem }>('GET', `/api/attachments/library/${csvAttachment}`, viewer)
      expect(detail.status).toBe(200)
      expect(detail.body?.item.id).toBe(csvAttachment)
      const viewerList = await ownerPolicyRequest<OwnerAccessList>('GET', listPath, viewer)
      expect(viewerList.status).toBe(200)
      expect(viewerList.body?.items.map((item) => item.id).sort()).toEqual([csvAttachment, image.id].sort())
      const viewerLibrary = await ownerPolicyRequest<OwnerAccessList>('GET', libraryPath, viewer)
      expect(viewerLibrary.status).toBe(200)
      expect(viewerLibrary.body?.items.map((item) => item.id)).toEqual(expect.arrayContaining([csvAttachment, image.id]))

      const foreignUploadId = randomUUID()
      const foreignOrgCopy = await fixture.foreignCopy(csvAttachment, 'organization', { recordId: foreignUploadId })
      uploadIds.push(foreignUploadId)
      await withClient((client) => client.query(
        `insert into sync_excel_uploads (id, attachment_id, filename, mime_type, file_size, entity_type, headers, sample_rows,
           total_rows, status, organization_id, tenant_id, created_at, updated_at)
         select $2, $3, filename, mime_type, file_size, entity_type, headers, sample_rows,
           total_rows, status, $4, $5, now(), now()
         from sync_excel_uploads where id = $1`,
        [uploadId, foreignUploadId, foreignOrgCopy.id, foreignOrgCopy.organizationId, foreignOrgCopy.tenantId],
      ))
      const orphan = async (recordId: string) => {
        const id = randomUUID()
        await withClient((client) => client.query(
          `insert into attachments (id, entity_id, record_id, tenant_id, organization_id, partition_code, file_name, mime_type,
             file_size, storage_driver, storage_path, storage_metadata, url, content, created_at)
           select $2, entity_id, $3, tenant_id, organization_id, partition_code, file_name, mime_type,
             file_size, storage_driver, storage_path, storage_metadata, url, content, now()
           from attachments where id = $1`,
          [csvAttachment, id, recordId],
        ))
        ownScopeOrphans.push(id)
        return id
      }
      const pointsAtForeignUpload = await orphan(foreignUploadId)
      const pointsAtMissingUpload = await orphan(randomUUID())
      const foreignTenantCopy = await fixture.foreignCopy(csvAttachment, 'tenant', { recordId: uploadId })
      await expectDenied(viewer, [pointsAtForeignUpload, pointsAtMissingUpload, foreignOrgCopy.id, foreignTenantCopy.id], 'out-of-scope or missing upload')
      for (const id of [pointsAtForeignUpload, pointsAtMissingUpload]) {
        expect((await ownerPolicyRequest('GET', `/api/attachments/file/${id}`, fixture.admin)).status, 'admin is held to the live-row check too').toBe(404)
      }

      await withClient((client) => client.query('delete from sync_excel_uploads where id = $1', [uploadId]))
      await expectDenied(viewer, [csvAttachment, image.id], 'after the upload row is deleted')
    } finally {
      if (ownScopeOrphans.length > 0) {
        await withClient((client) => client.query('delete from attachments where id = any($1::uuid[])', [ownScopeOrphans]))
      }
      if (uploadIds.length > 0) {
        await withClient((client) => client.query('delete from sync_excel_uploads where id = any($1::uuid[])', [uploadIds]))
      }
      for (const id of extraAttachments) await deleteAttachmentIfExists(request, fixture.admin, id)
      if (extraAttachments.length > 0) {
        await withClient((client) => client.query('delete from attachments where id = any($1::uuid[])', [extraAttachments]))
      }
    }
  })
})
