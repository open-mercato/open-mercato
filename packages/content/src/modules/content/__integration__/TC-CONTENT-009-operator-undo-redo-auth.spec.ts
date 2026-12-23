import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  expectOperation,
  listUndoable,
  redoByLogId,
  redoOk,
  skipIfUndoTestsDisabled,
  undoByToken,
  undoOk,
} from '@open-mercato/core/helpers/integration/undoHarness'
import {
  LEGAL_DOCUMENTS_PATH,
  LEGAL_DOCUMENT_DOMAINS_PATH,
  hardDeleteDomainBindingsById,
  hardDeleteLegalDocumentsById,
  uniqueStamp,
} from './helpers/legalFixtures'

export const integrationMeta = { dependsOnModules: ['content', 'audit_logs'] }

async function settleAuditClock(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 50))
}

async function listDomainBindings(
  request: APIRequestContext,
  token: string,
  id: string,
): Promise<Array<{ id: string; hostname: string; tenantId: string }>> {
  const res = await apiRequest(request, 'GET', `${LEGAL_DOCUMENT_DOMAINS_PATH}?id=${encodeURIComponent(id)}`, { token })
  expect(res.status()).toBe(200)
  const body = await readJsonSafe<{ items?: Array<{ id: string; hostname: string; tenantId: string }> }>(res)
  return body?.items ?? []
}

async function listLegalDocuments(
  request: APIRequestContext,
  token: string,
  id: string,
  scope?: 'tenant' | 'instance',
): Promise<Array<{ id: string; tenantId: string | null; locales?: Record<string, { title: string; markdown: string }> }>> {
  const qs = new URLSearchParams({ id, includeLocales: 'true', ...(scope ? { scope } : {}) })
  const res = await apiRequest(request, 'GET', `${LEGAL_DOCUMENTS_PATH}?${qs.toString()}`, { token })
  expect(res.status()).toBe(200)
  const body = await readJsonSafe<{
    items?: Array<{ id: string; tenantId: string | null; locales?: Record<string, { title: string; markdown: string }> }>
  }>(res)
  return body?.items ?? []
}

/**
 * TC-CONTENT-009: Regression coverage for issue #13903.
 *
 * Verifies that a tenant admin cannot undo or redo operator-only content commands
 * (`content.legal_document_domains.*` and instance-scoped `content.legal_documents.*`),
 * even when the operator acted with the tenant's organization selected so the audit log
 * entry is filed under that tenant/organization. Also verifies operator undo/redo and
 * tenant-scoped legal document undo/redo continue to work.
 */
test.describe('TC-CONTENT-009: Operator undo/redo authorization for content commands (#13903)', () => {
  test.beforeAll(skipIfUndoTestsDisabled)

  test('blocks tenant admin from undoing or redoing legal_document_domains create/update/delete (403) while operator controls work', async ({ request }) => {
    const superadminToken = await getAuthToken(request, 'superadmin')
    const adminToken = await getAuthToken(request, 'admin')
    const { tenantId } = getTokenContext(adminToken)
    const stamp = uniqueStamp()
    const initialHost = `undo-auth-a-${stamp}.legal-it.example`
    const updatedHost = `undo-auth-b-${stamp}.legal-it.example`
    const createdIds: string[] = []

    try {
      // 1. Create domain binding as operator (with default tenant org selected).
      const createRes = await apiRequest(request, 'POST', LEGAL_DOCUMENT_DOMAINS_PATH, {
        token: superadminToken,
        data: { hostname: initialHost, tenantId },
      })
      expect(createRes.status()).toBe(201)
      const createOp = expectOperation(createRes, 'content.legal_document_domains.create')
      const bindingId = expectId((await readJsonSafe<{ id?: string }>(createRes))?.id, 'domain binding id')
      createdIds.push(bindingId)

      // Tenant admin cannot undo create (403) and binding remains active.
      const adminUndoCreate = await undoByToken(request, adminToken, createOp.undoToken)
      expect(adminUndoCreate.status(), 'tenant admin undo of domain create must return 403').toBe(403)
      expect((await listDomainBindings(request, superadminToken, bindingId)).length).toBe(1)

      // Operator undoes create (200); tenant admin cannot redo it (403).
      const undoneCreateLogId = await undoOk(request, superadminToken, createOp.undoToken, 'operator undo domain create')
      expect((await listDomainBindings(request, superadminToken, bindingId)).length).toBe(0)

      const adminRedoCreate = await redoByLogId(request, adminToken, undoneCreateLogId)
      expect(adminRedoCreate.status(), 'tenant admin redo of domain create must return 403').toBe(403)

      // Operator redoes create (200).
      const redoneCreate = await redoOk(request, superadminToken, undoneCreateLogId, 'operator redo domain create')
      expect(redoneCreate.logId).toBeTruthy()
      const activeList = await apiRequest(
        request,
        'GET',
        `${LEGAL_DOCUMENT_DOMAINS_PATH}?search=${encodeURIComponent(initialHost)}`,
        { token: superadminToken },
      )
      expect(activeList.status()).toBe(200)
      const activeItems = (await readJsonSafe<{ items?: Array<{ id: string; hostname: string }> }>(activeList))?.items ?? []
      const activeBinding = activeItems.find((item) => item.hostname === initialHost)
      expect(activeBinding, 'binding exists after operator redo').toBeTruthy()
      const activeId = activeBinding!.id
      if (!createdIds.includes(activeId)) createdIds.push(activeId)
      await settleAuditClock()

      // 2. Update domain binding as operator.
      const updateRes = await apiRequest(request, 'PUT', LEGAL_DOCUMENT_DOMAINS_PATH, {
        token: superadminToken,
        data: { id: activeId, hostname: updatedHost, tenantId },
      })
      expect(updateRes.status()).toBe(200)
      const updateOp = expectOperation(updateRes, 'content.legal_document_domains.update')

      // Tenant admin cannot undo update (403).
      const adminUndoUpdate = await undoByToken(request, adminToken, updateOp.undoToken)
      expect(adminUndoUpdate.status(), 'tenant admin undo of domain update must return 403').toBe(403)
      expect((await listDomainBindings(request, superadminToken, activeId))[0]?.hostname).toBe(updatedHost)

      // Operator undoes update (200); tenant admin cannot redo it (403); operator redoes (200).
      const undoneUpdateLogId = await undoOk(request, superadminToken, updateOp.undoToken, 'operator undo domain update')
      expect((await listDomainBindings(request, superadminToken, activeId))[0]?.hostname).toBe(initialHost)

      const adminRedoUpdate = await redoByLogId(request, adminToken, undoneUpdateLogId)
      expect(adminRedoUpdate.status(), 'tenant admin redo of domain update must return 403').toBe(403)

      await redoOk(request, superadminToken, undoneUpdateLogId, 'operator redo domain update')
      expect((await listDomainBindings(request, superadminToken, activeId))[0]?.hostname).toBe(updatedHost)
      await settleAuditClock()

      // 3. Delete domain binding as operator — reproduces the exact steps from issue #13903.
      const tenantDirectDelete = await apiRequest(
        request,
        'DELETE',
        `${LEGAL_DOCUMENT_DOMAINS_PATH}?id=${encodeURIComponent(activeId)}`,
        { token: adminToken },
      )
      expect(tenantDirectDelete.status(), 'tenant admin direct delete must return 403').toBe(403)

      const deleteRes = await apiRequest(
        request,
        'DELETE',
        `${LEGAL_DOCUMENT_DOMAINS_PATH}?id=${encodeURIComponent(activeId)}`,
        { token: superadminToken },
      )
      expect(deleteRes.status()).toBe(200)
      const deleteOp = expectOperation(deleteRes, 'content.legal_document_domains.delete')

      // Even if the tenant admin inspects undoable actions and grabs the token, undo must return 403.
      const listed = (await listUndoable(request, adminToken, {
        resourceKind: 'content.legal_document_domain',
      })) as { items?: Array<{ undoToken?: string | null; resourceId?: string | null }> } | null
      const discoveredToken = listed?.items?.find((item) => item.resourceId === activeId)?.undoToken ?? deleteOp.undoToken

      const adminUndoDelete = await undoByToken(request, adminToken, discoveredToken)
      expect(adminUndoDelete.status(), 'tenant admin undo of domain delete must return 403').toBe(403)
      expect((await listDomainBindings(request, superadminToken, activeId)).length).toBe(0)

      // Operator undoes delete (200); tenant admin cannot redo delete (403); operator redoes delete (200).
      const undoneDeleteLogId = await undoOk(request, superadminToken, deleteOp.undoToken, 'operator undo domain delete')
      expect((await listDomainBindings(request, superadminToken, activeId)).length).toBe(1)

      const adminRedoDelete = await redoByLogId(request, adminToken, undoneDeleteLogId)
      expect(adminRedoDelete.status(), 'tenant admin redo of domain delete must return 403').toBe(403)

      await redoOk(request, superadminToken, undoneDeleteLogId, 'operator redo domain delete')
      expect((await listDomainBindings(request, superadminToken, activeId)).length).toBe(0)
    } finally {
      await hardDeleteDomainBindingsById(createdIds)
    }
  })

  test('blocks tenant admin from undoing or redoing instance-scoped legal_documents while allowing tenant-scoped control', async ({ request }) => {
    const superadminToken = await getAuthToken(request, 'superadmin')
    const adminToken = await getAuthToken(request, 'admin')
    const stamp = uniqueStamp()
    const instanceKind = `qa_inst_${stamp.replace(/-/g, '').slice(0, 12)}`
    const tenantKind = `qa_ten_${stamp.replace(/-/g, '').slice(0, 12)}`
    const createdDocIds: string[] = []

    try {
      // 1. Instance-scoped create/update/delete by operator.
      const createRes = await apiRequest(request, 'POST', LEGAL_DOCUMENTS_PATH, {
        token: superadminToken,
        data: {
          kind: instanceKind,
          scope: 'instance',
          locales: { en: { title: 'Instance Draft v1', markdown: '# v1' } },
        },
      })
      expect(createRes.status()).toBe(201)
      const createOp = expectOperation(createRes, 'content.legal_documents.create (instance)')
      const docId = expectId((await readJsonSafe<{ id?: string }>(createRes))?.id, 'instance doc id')
      createdDocIds.push(docId)

      const adminUndoCreate = await undoByToken(request, adminToken, createOp.undoToken)
      expect(adminUndoCreate.status(), 'tenant admin undo of instance doc create must return 403').toBe(403)

      const undoneCreateLogId = await undoOk(request, superadminToken, createOp.undoToken, 'operator undo instance doc create')
      const adminRedoCreate = await redoByLogId(request, adminToken, undoneCreateLogId)
      expect(adminRedoCreate.status(), 'tenant admin redo of instance doc create must return 403').toBe(403)

      await redoOk(request, superadminToken, undoneCreateLogId, 'operator redo instance doc create')
      const listAfterRedo = await apiRequest(
        request,
        'GET',
        `${LEGAL_DOCUMENTS_PATH}?scope=instance&kind=${encodeURIComponent(instanceKind)}`,
        { token: superadminToken },
      )
      const activeInstanceDoc = ((await readJsonSafe<{ items?: Array<{ id: string }> }>(listAfterRedo))?.items ?? [])[0]
      expect(activeInstanceDoc, 'instance draft exists after operator redo').toBeTruthy()
      const activeId = activeInstanceDoc!.id
      if (!createdDocIds.includes(activeId)) createdDocIds.push(activeId)
      await settleAuditClock()

      // Instance update
      const updateRes = await apiRequest(request, 'PUT', LEGAL_DOCUMENTS_PATH, {
        token: superadminToken,
        data: {
          id: activeId,
          scope: 'instance',
          locales: { en: { title: 'Instance Draft v2', markdown: '# v2' } },
        },
      })
      expect(updateRes.status()).toBe(200)
      const updateOp = expectOperation(updateRes, 'content.legal_documents.update (instance)')

      const adminUndoUpdate = await undoByToken(request, adminToken, updateOp.undoToken)
      expect(adminUndoUpdate.status(), 'tenant admin undo of instance doc update must return 403').toBe(403)

      const undoneUpdateLogId = await undoOk(request, superadminToken, updateOp.undoToken, 'operator undo instance doc update')
      const adminRedoUpdate = await redoByLogId(request, adminToken, undoneUpdateLogId)
      expect(adminRedoUpdate.status(), 'tenant admin redo of instance doc update must return 403').toBe(403)

      await redoOk(request, superadminToken, undoneUpdateLogId, 'operator redo instance doc update')
      await settleAuditClock()

      // Instance delete
      const deleteRes = await apiRequest(
        request,
        'DELETE',
        `${LEGAL_DOCUMENTS_PATH}?id=${encodeURIComponent(activeId)}&scope=instance`,
        { token: superadminToken },
      )
      expect(deleteRes.status()).toBe(200)
      const deleteOp = expectOperation(deleteRes, 'content.legal_documents.delete (instance)')

      const adminUndoDelete = await undoByToken(request, adminToken, deleteOp.undoToken)
      expect(adminUndoDelete.status(), 'tenant admin undo of instance doc delete must return 403').toBe(403)

      const undoneDeleteLogId = await undoOk(request, superadminToken, deleteOp.undoToken, 'operator undo instance doc delete')
      const adminRedoDelete = await redoByLogId(request, adminToken, undoneDeleteLogId)
      expect(adminRedoDelete.status(), 'tenant admin redo of instance doc delete must return 403').toBe(403)

      await redoOk(request, superadminToken, undoneDeleteLogId, 'operator redo instance doc delete')

      // 2. Control: tenant admin CAN still undo & redo their own tenant-scoped legal document.
      const tenantCreate = await apiRequest(request, 'POST', LEGAL_DOCUMENTS_PATH, {
        token: adminToken,
        data: {
          kind: tenantKind,
          locales: { en: { title: 'Tenant Draft v1', markdown: '# tenant' } },
        },
      })
      expect(tenantCreate.status()).toBe(201)
      const tenantDocId = expectId((await readJsonSafe<{ id?: string }>(tenantCreate))?.id, 'tenant doc id')
      createdDocIds.push(tenantDocId)
      await settleAuditClock()

      const tenantUpdate = await apiRequest(request, 'PUT', LEGAL_DOCUMENTS_PATH, {
        token: adminToken,
        data: {
          id: tenantDocId,
          locales: { en: { title: 'Tenant Draft v2', markdown: '# tenant v2' } },
        },
      })
      expect(tenantUpdate.status()).toBe(200)
      const tenantUpdateOp = expectOperation(tenantUpdate, 'content.legal_documents.update (tenant)')

      const undoneTenantLogId = await undoOk(request, adminToken, tenantUpdateOp.undoToken, 'tenant admin undo own doc')
      expect((await listLegalDocuments(request, adminToken, tenantDocId))[0]?.locales?.en?.title).toBe('Tenant Draft v1')

      await redoOk(request, adminToken, undoneTenantLogId, 'tenant admin redo own doc')
      expect((await listLegalDocuments(request, adminToken, tenantDocId))[0]?.locales?.en?.title).toBe('Tenant Draft v2')
    } finally {
      await hardDeleteLegalDocumentsById(createdDocIds)
    }
  })
})
