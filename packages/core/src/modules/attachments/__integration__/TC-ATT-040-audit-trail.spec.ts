import { expect, test } from '@playwright/test'
import { apiRequest } from '@open-mercato/core/helpers/integration/api'
import {
  deleteAttachmentIfExists,
  uploadAttachmentFixture,
} from '@open-mercato/core/helpers/integration/attachmentsFixtures'
import {
  createCompanyFixture,
  deleteEntityIfExists,
} from '@open-mercato/core/helpers/integration/crmFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  createMinimalRoleUser,
  type ScopedActor,
} from '@open-mercato/core/helpers/integration/scopedActorFixtures'

export const integrationMeta = {
  dependsOnModules: ['attachments', 'audit_logs', 'customers'],
}

type ActionLogItem = {
  id: string
  commandId: string
  actionLabel: string | null
  actorUserId: string | null
  resourceKind: string | null
  resourceId: string | null
  parentResourceKind?: string | null
  parentResourceId?: string | null
  undoToken: string | null
}

type ActionLogsResponse = {
  items?: ActionLogItem[]
}

type AccessLogItem = {
  id: string
  resourceKind: string
  resourceId: string
  accessType: string
  actorUserId: string | null
}

type AccessLogsResponse = {
  items?: AccessLogItem[]
  retention?: {
    coreRetentionDays: number
    nonCoreRetentionHours: number
    coreResourceKinds: string[]
  }
}

test('TC-ATT-040: attachment uploads, reads, tag updates, and deletes are recorded in action and access audit logs', async ({ request }) => {
  let actor: ScopedActor | null = null
  let companyId: string | null = null
  let libraryAttachmentId: string | null = null
  let companyAttachmentId: string | null = null

  try {
    actor = await createMinimalRoleUser(request, {
      label: 'att-audit-040',
      features: [
        'attachments.view',
        'attachments.manage',
        'customers.*',
        'audit_logs.view_self',
      ],
    })

    const suffix = Date.now()
    companyId = await createCompanyFixture(request, actor.token, `QA Audit Trail Co ${suffix}`)

    // 1. Upload one file to the library and one to the company.
    const libraryUpload = await uploadAttachmentFixture(request, actor.token, {
      entityId: 'attachments:library',
      recordId: `library-${suffix}`,
      fileName: `audit-lib-${suffix}.txt`,
      mimeType: 'text/plain',
      buffer: Buffer.from(`library audit payload ${suffix}`),
    })
    libraryAttachmentId = libraryUpload.id

    const companyUpload = await uploadAttachmentFixture(request, actor.token, {
      entityId: 'customers:customer_entity',
      recordId: companyId,
      fileName: `audit-company-${suffix}.txt`,
      mimeType: 'text/plain',
      buffer: Buffer.from(`company audit payload ${suffix}`),
    })
    companyAttachmentId = companyUpload.id

    // 2. Download, read details, list library, and list company attachments.
    const downloadRes = await apiRequest(
      request,
      'GET',
      `/api/attachments/file/${encodeURIComponent(companyAttachmentId)}?download=1`,
      { token: actor.token },
    )
    expect(downloadRes.status(), 'GET /api/attachments/file/:id should return 200').toBe(200)

    const detailRes = await apiRequest(
      request,
      'GET',
      `/api/attachments/library/${encodeURIComponent(companyAttachmentId)}`,
      { token: actor.token },
    )
    expect(detailRes.status(), 'GET /api/attachments/library/:id should return 200').toBe(200)

    const libraryListRes = await apiRequest(request, 'GET', '/api/attachments/library?page=1&pageSize=25', {
      token: actor.token,
    })
    expect(libraryListRes.status(), 'GET /api/attachments/library should return 200').toBe(200)

    const recordListRes = await apiRequest(
      request,
      'GET',
      `/api/attachments?entityId=${encodeURIComponent('customers:customer_entity')}&recordId=${encodeURIComponent(companyId)}`,
      { token: actor.token },
    )
    expect(recordListRes.status(), 'GET /api/attachments should return 200').toBe(200)

    // 3. Update tags on the company attachment.
    const patchRes = await apiRequest(
      request,
      'PATCH',
      `/api/attachments/library/${encodeURIComponent(companyAttachmentId)}`,
      {
        token: actor.token,
        data: { tags: ['audit-checked'] },
      },
    )
    expect(patchRes.status(), 'PATCH /api/attachments/library/:id should return 200').toBe(200)

    // 4. Delete one file via DELETE /api/attachments?id= and the other via DELETE /api/attachments/library/:id.
    const deleteRecordRes = await apiRequest(
      request,
      'DELETE',
      `/api/attachments?id=${encodeURIComponent(companyAttachmentId)}`,
      { token: actor.token },
    )
    expect(deleteRecordRes.status(), 'DELETE /api/attachments?id= should return 200').toBe(200)
    const deletedCompanyAttachmentId = companyAttachmentId
    companyAttachmentId = null

    const deleteLibraryRes = await apiRequest(
      request,
      'DELETE',
      `/api/attachments/library/${encodeURIComponent(libraryAttachmentId)}`,
      { token: actor.token },
    )
    expect(deleteLibraryRes.status(), 'DELETE /api/attachments/library/:id should return 200').toBe(200)
    const deletedLibraryAttachmentId = libraryAttachmentId
    libraryAttachmentId = null

    // 5. Control: read the company record to verify access logging works for standard CRUD.
    const companyReadRes = await apiRequest(
      request,
      'GET',
      `/api/customers/companies?id=${encodeURIComponent(companyId)}`,
      { token: actor.token },
    )
    expect(companyReadRes.status(), 'GET /api/customers/companies?id= should return 200').toBe(200)

    // 6. Assert action logs contain create, update, and delete entries for the attachment and actor.
    const actorUserId = actor.userId
    const actorToken = actor.token
    await expect
      .poll(
        async () => {
          const res = await apiRequest(
            request,
            'GET',
            '/api/audit_logs/audit-logs/actions?resourceKind=attachments.attachment&pageSize=100',
            { token: actorToken },
          )
          if (!res.ok()) return null
          const body = await readJsonSafe<ActionLogsResponse>(res)
          const items = body?.items ?? []
          const forCompanyFile = items.filter(
            (entry) => entry.resourceId === deletedCompanyAttachmentId && entry.actorUserId === actorUserId,
          )
          const forLibraryFile = items.filter(
            (entry) => entry.resourceId === deletedLibraryAttachmentId && entry.actorUserId === actorUserId,
          )
          return {
            hasCompanyCreate: forCompanyFile.some(
              (entry) =>
                entry.commandId === 'attachments.attachment.create'
                && entry.parentResourceKind === 'customers:customer_entity'
                && entry.parentResourceId === companyId
                && entry.undoToken === null,
            ),
            hasCompanyUpdate: forCompanyFile.some(
              (entry) => entry.commandId === 'attachments.attachment.update' && entry.undoToken === null,
            ),
            hasCompanyDelete: forCompanyFile.some(
              (entry) =>
                entry.commandId === 'attachments.attachment.delete'
                && entry.parentResourceKind === 'customers:customer_entity'
                && entry.parentResourceId === companyId
                && entry.undoToken === null,
            ),
            hasLibraryCreate: forLibraryFile.some((entry) => entry.commandId === 'attachments.attachment.create'),
            hasLibraryDelete: forLibraryFile.some((entry) => entry.commandId === 'attachments.attachment.delete'),
          }
        },
        { timeout: 15_000, intervals: [250, 500, 1000] },
      )
      .toEqual({
        hasCompanyCreate: true,
        hasCompanyUpdate: true,
        hasCompanyDelete: true,
        hasLibraryCreate: true,
        hasLibraryDelete: true,
      })

    // 7. Assert access logs contain read entries for the attachment and 7-day core retention registration.
    await expect
      .poll(
        async () => {
          const res = await apiRequest(
            request,
            'GET',
            '/api/audit_logs/audit-logs/access?resourceKind=attachments.attachment&pageSize=100',
            { token: actorToken },
          )
          if (!res.ok()) return null
          const body = await readJsonSafe<AccessLogsResponse>(res)
          const items = body?.items ?? []
          const forCompanyFile = items.filter(
            (entry) => entry.resourceId === deletedCompanyAttachmentId && entry.actorUserId === actorUserId,
          )
          return {
            registeredCoreRetention: body?.retention?.coreResourceKinds?.includes('attachments.attachment') ?? false,
            hasItemRead: forCompanyFile.some((entry) => entry.accessType === 'read:item'),
            hasListRead: forCompanyFile.some((entry) => entry.accessType === 'read:list'),
          }
        },
        { timeout: 15_000, intervals: [250, 500, 1000] },
      )
      .toEqual({
        registeredCoreRetention: true,
        hasItemRead: true,
        hasListRead: true,
      })

    // 8. Control check: assert the company read was recorded in access logs for this actor.
    await expect
      .poll(
        async () => {
          const res = await apiRequest(
            request,
            'GET',
            '/api/audit_logs/audit-logs/access?pageSize=100',
            { token: actorToken },
          )
          if (!res.ok()) return false
          const body = await readJsonSafe<AccessLogsResponse>(res)
          const items = body?.items ?? []
          return items.some(
            (entry) =>
              entry.resourceId === companyId
              && entry.actorUserId === actorUserId
              && entry.resourceKind !== 'attachments.attachment',
          )
        },
        { timeout: 15_000, intervals: [250, 500, 1000] },
      )
      .toBe(true)
  } finally {
    if (actor) {
      await deleteAttachmentIfExists(request, actor.token, companyAttachmentId)
      await deleteAttachmentIfExists(request, actor.token, libraryAttachmentId)
      await deleteEntityIfExists(request, actor.token, '/api/customers/companies', companyId)
      await actor.cleanup()
    }
  }
})
