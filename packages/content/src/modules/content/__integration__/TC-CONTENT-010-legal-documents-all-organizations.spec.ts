import { randomBytes, randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  apiRequestWithSelectedOrg,
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  expectOperation,
  undoTestsDisabled,
} from '@open-mercato/core/helpers/integration/undoHarness'
import {
  LEGAL_DOCUMENTS_CURRENT_PATH,
  LEGAL_DOCUMENTS_PATH,
  LEGAL_DOCUMENTS_PUBLIC_ACCESS_PATH,
  LEGAL_DOCUMENT_DOMAINS_PATH,
  hardDeleteLegalDocumentsById,
  uniqueStamp,
} from './helpers/legalFixtures'

export const integrationMeta = { dependsOnModules: ['auth', 'directory', 'content', 'audit_logs'] }

const AUDIT_REPLAY_FEATURES = [
  'audit_logs.view_self',
  'audit_logs.view_tenant',
  'audit_logs.undo_self',
  'audit_logs.undo_tenant',
  'audit_logs.redo_self',
  'audit_logs.redo_tenant',
]

const CONTENT_ADMIN_FEATURES = [
  'content.legal_documents.view',
  'content.legal_documents.manage',
  ...AUDIT_REPLAY_FEATURES,
]

type Cleanup = {
  superadminToken: string | null
  docIds: string[]
  userIds: string[]
  roleIds: string[]
  organizationIds: string[]
}

function createCleanup(): Cleanup {
  return {
    superadminToken: null,
    docIds: [],
    userIds: [],
    roleIds: [],
    organizationIds: [],
  }
}

async function createScopedContentAdmin(
  request: APIRequestContext,
  superadminToken: string,
  cleanup: Cleanup,
  input: { label: string; organizations: string[] | null; homeOrganizationId: string; tenantId: string },
): Promise<string> {
  const stamp = randomUUID()
  const email = `tc-content-010-${input.label}-${stamp}@example.com`
  const password = `Aa1!${randomBytes(20).toString('hex')}`
  const roleId = await createRoleFixture(request, superadminToken, {
    name: `TC-CONTENT-010 ${input.label} ${stamp}`,
    tenantId: input.tenantId,
  })
  cleanup.roleIds.push(roleId)
  await setRoleAclFeatures(request, superadminToken, {
    roleId,
    features: CONTENT_ADMIN_FEATURES,
    organizations: input.organizations,
  })
  const roleIds = [roleId]
  if (input.organizations !== null) {
    const auditRoleId = await createRoleFixture(request, superadminToken, {
      name: `TC-CONTENT-010 ${input.label} tenant-wide audit replay ${stamp}`,
      tenantId: input.tenantId,
    })
    cleanup.roleIds.push(auditRoleId)
    await setRoleAclFeatures(request, superadminToken, {
      roleId: auditRoleId,
      features: AUDIT_REPLAY_FEATURES,
      organizations: null,
    })
    roleIds.push(auditRoleId)
  }
  const userId = await createUserFixture(request, superadminToken, {
    email,
    password,
    organizationId: input.homeOrganizationId,
    roles: roleIds,
  })
  cleanup.userIds.push(userId)
  return getAuthToken(request, email, password)
}

async function runCleanup(request: APIRequestContext, cleanup: Cleanup): Promise<void> {
  await hardDeleteLegalDocumentsById(cleanup.docIds).catch(() => undefined)
  for (const userId of cleanup.userIds) await deleteUserIfExists(request, cleanup.superadminToken, userId)
  for (const roleId of cleanup.roleIds) await deleteRoleIfExists(request, cleanup.superadminToken, roleId)
  for (const organizationId of cleanup.organizationIds) {
    await deleteOrganizationIfExists(request, cleanup.superadminToken, organizationId)
  }
}

async function settleAuditClock(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 50))
}

/**
 * TC-CONTENT-010: Tenant-wide write authorization for legal documents (#14639).
 *
 * 1. An organization-restricted admin granted `content.legal_documents.manage` only in Org B
 *    receives 403 on create, update, delete, publish, and undo/redo of tenant-wide legal documents
 *    (as well as operator-only domain bindings and public-access config), while reads still return 200.
 * 2. A tenant-wide admin (unrestricted across all organizations in the tenant) succeeds (201/200)
 *    on create, update, publish, delete, and undo/redo of tenant legal documents.
 * 3. Superadmin instance-scope create, update, publish, and delete remain fully functional.
 */
test.describe('TC-CONTENT-010: Tenant-wide write authorization for legal documents (#14639)', () => {
  test('blocks org-restricted admin writes/publishes/replay (403), allows tenant-wide admin (200/201), and preserves superadmin instance scope', async ({ request }) => {
    const cleanup = createCleanup()
    const stamp = uniqueStamp()
    const suffix = stamp.replace(/-/g, '')
    const tenantKind = `qa_allorg_t_${suffix}`
    const unrestrictedKind = `qa_allorg_u_${suffix}`
    const instanceKind = `qa_allorg_i_${suffix}`

    try {
      const superadminToken = await getAuthToken(request, 'superadmin')
      cleanup.superadminToken = superadminToken
      const adminToken = await getAuthToken(request, 'admin')
      const { tenantId, organizationId: orgA } = getTokenContext(adminToken)

      const orgB = await createOrganizationFixture(request, superadminToken, {
        name: `TC-CONTENT-010 Org B ${randomUUID()}`,
        tenantId,
      })
      cleanup.organizationIds.push(orgB)

      const limitedToken = await createScopedContentAdmin(request, superadminToken, cleanup, {
        label: 'limited',
        organizations: [orgB],
        homeOrganizationId: orgA,
        tenantId,
      })
      const unrestrictedToken = await createScopedContentAdmin(request, superadminToken, cleanup, {
        label: 'unrestricted',
        organizations: null,
        homeOrganizationId: orgA,
        tenantId,
      })

      // Seed baseline published v1 + editable draft v2 as tenant admin.
      const createV1 = await apiRequest(request, 'POST', LEGAL_DOCUMENTS_PATH, {
        token: adminToken,
        data: {
          kind: tenantKind,
          locales: { en: { title: 'Baseline Published v1', markdown: '# Baseline Published v1' } },
        },
      })
      expect(createV1.status(), 'tenant admin create v1 should return 201').toBe(201)
      const v1Id = expectId((await readJsonSafe<{ id?: string }>(createV1))?.id, 'v1 id')
      cleanup.docIds.push(v1Id)

      const publishV1 = await apiRequest(request, 'POST', `${LEGAL_DOCUMENTS_PATH}/${encodeURIComponent(v1Id)}/publish`, {
        token: adminToken,
        data: {},
      })
      expect(publishV1.status(), 'tenant admin publish v1 should return 200').toBe(200)

      const createV2 = await apiRequest(request, 'POST', LEGAL_DOCUMENTS_PATH, {
        token: adminToken,
        data: {
          kind: tenantKind,
          locales: { en: { title: 'Tenant Admin Draft v2', markdown: '# Original Draft Body' } },
        },
      })
      expect(createV2.status(), 'tenant admin create draft v2 should return 201').toBe(201)
      const v2Id = expectId((await readJsonSafe<{ id?: string }>(createV2))?.id, 'v2 id')
      cleanup.docIds.push(v2Id)
      await settleAuditClock()

      const adminUpdateV2 = await apiRequestWithSelectedOrg(request, 'PUT', LEGAL_DOCUMENTS_PATH, {
        token: unrestrictedToken,
        selectedOrgId: orgB,
        data: {
          id: v2Id,
          locales: { en: { title: 'Tenant Admin Draft v2 Edited', markdown: '# Edited Draft Body' } },
        },
      })
      expect(adminUpdateV2.status(), 'tenant admin update draft v2 should return 200').toBe(200)
      const adminUpdateOp = undoTestsDisabled()
        ? null
        : expectOperation(adminUpdateV2, 'content.legal_documents.update (tenant)')

      // --- 1. Org-restricted admin (scoped to Org B) ---
      // Read access remains allowed (200).
      const limitedList = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `${LEGAL_DOCUMENTS_PATH}?kind=${encodeURIComponent(tenantKind)}`,
        { token: limitedToken, selectedOrgId: orgB },
      )
      expect(limitedList.status(), 'org-restricted admin list legal documents must still return 200').toBe(200)

      // Confirm feature-check passes in Org B so 403s below prove requireTenantWideWriteAccess enforcement.
      const featureCheck = await apiRequestWithSelectedOrg(
        request,
        'POST',
        '/api/auth/feature-check',
        { token: limitedToken, selectedOrgId: orgB, data: { features: ['content.legal_documents.manage'] } },
      )
      expect(featureCheck.status()).toBe(200)
      expect((await readJsonSafe<{ ok?: boolean }>(featureCheck))?.ok).toBe(true)

      const outsideContentScopeFeatureCheck = await apiRequestWithSelectedOrg(
        request,
        'POST',
        '/api/auth/feature-check',
        {
          token: limitedToken,
          selectedOrgId: orgA,
          data: { features: ['content.legal_documents.manage', ...AUDIT_REPLAY_FEATURES] },
        },
      )
      expect(outsideContentScopeFeatureCheck.status()).toBe(200)
      const outsideContentScopeFeatures = await readJsonSafe<{ ok?: boolean; granted?: string[] }>(outsideContentScopeFeatureCheck)
      expect(outsideContentScopeFeatures?.ok).toBe(false)
      expect(outsideContentScopeFeatures?.granted).toEqual(AUDIT_REPLAY_FEATURES)

      // POST create -> 403
      const limitedCreate = await apiRequestWithSelectedOrg(
        request,
        'POST',
        LEGAL_DOCUMENTS_PATH,
        {
          token: limitedToken,
          selectedOrgId: orgB,
          data: {
            kind: tenantKind,
            locales: { en: { title: 'Hijacked Terms From Org B', markdown: '# Hijacked' } },
          },
        },
      )
      expect(limitedCreate.status(), 'org-restricted admin POST /api/content/legal-documents must return 403').toBe(403)
      expect(
        (await readJsonSafe<{ requiredFeatures?: unknown }>(limitedCreate))?.requiredFeatures,
        '403 must come from requireTenantWideWriteAccess, not the route feature dispatcher',
      ).toBeUndefined()

      // PUT update on tenant admin's draft -> 403
      const limitedUpdate = await apiRequestWithSelectedOrg(
        request,
        'PUT',
        LEGAL_DOCUMENTS_PATH,
        {
          token: limitedToken,
          selectedOrgId: orgB,
          data: {
            id: v2Id,
            locales: { en: { title: 'Tampered By Org B', markdown: '# Tampered' } },
          },
        },
      )
      expect(limitedUpdate.status(), 'org-restricted admin PUT /api/content/legal-documents must return 403').toBe(403)
      expect((await readJsonSafe<{ requiredFeatures?: unknown }>(limitedUpdate))?.requiredFeatures).toBeUndefined()

      // DELETE on tenant admin's draft -> 403
      const limitedDelete = await apiRequestWithSelectedOrg(
        request,
        'DELETE',
        `${LEGAL_DOCUMENTS_PATH}?id=${encodeURIComponent(v2Id)}`,
        { token: limitedToken, selectedOrgId: orgB },
      )
      expect(limitedDelete.status(), 'org-restricted admin DELETE /api/content/legal-documents must return 403').toBe(403)
      expect((await readJsonSafe<{ requiredFeatures?: unknown }>(limitedDelete))?.requiredFeatures).toBeUndefined()

      // POST publish on tenant admin's draft -> 403
      const limitedPublish = await apiRequestWithSelectedOrg(
        request,
        'POST',
        `${LEGAL_DOCUMENTS_PATH}/${encodeURIComponent(v2Id)}/publish`,
        { token: limitedToken, selectedOrgId: orgB, data: {} },
      )
      expect(limitedPublish.status(), 'org-restricted admin POST /api/content/legal-documents/[id]/publish must return 403').toBe(403)
      expect((await readJsonSafe<{ requiredFeatures?: unknown }>(limitedPublish))?.requiredFeatures).toBeUndefined()

      // Operator-only domain binding and public-access writes -> 403
      const limitedDomain = await apiRequestWithSelectedOrg(
        request,
        'POST',
        LEGAL_DOCUMENT_DOMAINS_PATH,
        { token: limitedToken, selectedOrgId: orgB, data: { hostname: `orgb-${suffix}.legal-it.example`, tenantId } },
      )
      expect(limitedDomain.status(), 'org-restricted admin POST /api/content/legal-document-domains must return 403').toBe(403)

      const limitedPublicAccess = await apiRequestWithSelectedOrg(
        request,
        'PUT',
        LEGAL_DOCUMENTS_PUBLIC_ACCESS_PATH,
        { token: limitedToken, selectedOrgId: orgB, data: { defaultTenantId: tenantId } },
      )
      expect(limitedPublicAccess.status(), 'org-restricted admin PUT /api/content/legal-documents/public-access must return 403').toBe(403)

      // Undo and redo of tenant legal document change -> 403 for org-restricted admin
      if (adminUpdateOp) {
        const limitedUndo = await apiRequestWithSelectedOrg(
          request,
          'POST',
          '/api/audit_logs/audit-logs/actions/undo',
          { token: limitedToken, selectedOrgId: orgB, data: { undoToken: adminUpdateOp.undoToken } },
        )
        expect(limitedUndo.status(), 'org-restricted admin undo of legal document change must return 403').toBe(403)

        const unrestrictedUndo = await apiRequestWithSelectedOrg(
          request,
          'POST',
          '/api/audit_logs/audit-logs/actions/undo',
          { token: unrestrictedToken, selectedOrgId: orgB, data: { undoToken: adminUpdateOp.undoToken } },
        )
        expect(unrestrictedUndo.status(), 'tenant-wide admin undo draft update must return 200').toBe(200)
        const undoneLogId = expectId(
          (await readJsonSafe<{ logId?: string }>(unrestrictedUndo))?.logId,
          'undone log id',
        )

        const limitedRedo = await apiRequestWithSelectedOrg(
          request,
          'POST',
          '/api/audit_logs/audit-logs/actions/redo',
          { token: limitedToken, selectedOrgId: orgB, data: { logId: undoneLogId } },
        )
        expect(limitedRedo.status(), 'org-restricted admin redo of legal document change must return 403').toBe(403)

        const unrestrictedRedo = await apiRequestWithSelectedOrg(
          request,
          'POST',
          '/api/audit_logs/audit-logs/actions/redo',
          { token: unrestrictedToken, selectedOrgId: orgB, data: { logId: undoneLogId } },
        )
        expect(unrestrictedRedo.status(), 'tenant-wide admin redo draft update must return 200').toBe(200)
      }

      // Verify draft v2 and current published version for Org A remained completely intact.
      const draftCheck = await apiRequest(
        request,
        'GET',
        `${LEGAL_DOCUMENTS_PATH}?id=${encodeURIComponent(v2Id)}&includeLocales=true`,
        { token: adminToken },
      )
      expect(draftCheck.status()).toBe(200)
      const draftRow = (await readJsonSafe<{
        items?: Array<{ status: string; locales?: { en?: { title?: string } } }>
      }>(draftCheck))?.items?.[0]
      expect(draftRow?.status).toBe('draft')
      expect(draftRow?.locales?.en?.title).toBe('Tenant Admin Draft v2 Edited')

      const currentForOrgA = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `${LEGAL_DOCUMENTS_CURRENT_PATH}?kinds=${encodeURIComponent(tenantKind)}&locale=en`,
        { token: adminToken, selectedOrgId: orgA },
      )
      expect(currentForOrgA.status()).toBe(200)
      const currentItems = (await readJsonSafe<{ items?: Array<{ id: string; title: string; version: number }> }>(currentForOrgA))?.items ?? []
      expect(currentItems).toHaveLength(1)
      expect(currentItems[0]).toMatchObject({ id: v1Id, title: 'Baseline Published v1', version: 1 })

      // --- 2. Tenant-wide admin (unrestricted across all organizations) ---
      const unrestrictedCreate1 = await apiRequestWithSelectedOrg(
        request,
        'POST',
        LEGAL_DOCUMENTS_PATH,
        {
          token: unrestrictedToken,
          selectedOrgId: orgB,
          data: {
            kind: unrestrictedKind,
            locales: { en: { title: 'Tenant-Wide Draft v1', markdown: '# Tenant-Wide v1' } },
          },
        },
      )
      expect(unrestrictedCreate1.status(), 'tenant-wide admin POST must return 201').toBe(201)
      const uDoc1Id = expectId((await readJsonSafe<{ id?: string }>(unrestrictedCreate1))?.id, 'unrestricted doc 1 id')
      cleanup.docIds.push(uDoc1Id)

      const unrestrictedUpdate = await apiRequestWithSelectedOrg(
        request,
        'PUT',
        LEGAL_DOCUMENTS_PATH,
        {
          token: unrestrictedToken,
          selectedOrgId: orgB,
          data: {
            id: uDoc1Id,
            locales: { en: { title: 'Tenant-Wide Draft v1 Updated', markdown: '# Tenant-Wide v1 Updated' } },
          },
        },
      )
      expect(unrestrictedUpdate.status(), 'tenant-wide admin PUT must return 200').toBe(200)

      const unrestrictedPublish = await apiRequestWithSelectedOrg(
        request,
        'POST',
        `${LEGAL_DOCUMENTS_PATH}/${encodeURIComponent(uDoc1Id)}/publish`,
        { token: unrestrictedToken, selectedOrgId: orgB, data: {} },
      )
      expect(unrestrictedPublish.status(), 'tenant-wide admin publish must return 200').toBe(200)

      const unrestrictedCreate2 = await apiRequestWithSelectedOrg(
        request,
        'POST',
        LEGAL_DOCUMENTS_PATH,
        {
          token: unrestrictedToken,
          selectedOrgId: orgB,
          data: {
            kind: unrestrictedKind,
            locales: { en: { title: 'Tenant-Wide Draft v2', markdown: '# Removable Draft' } },
          },
        },
      )
      expect(unrestrictedCreate2.status(), 'tenant-wide admin POST v2 must return 201').toBe(201)
      const uDoc2Id = expectId((await readJsonSafe<{ id?: string }>(unrestrictedCreate2))?.id, 'unrestricted doc 2 id')
      cleanup.docIds.push(uDoc2Id)

      const unrestrictedDelete = await apiRequestWithSelectedOrg(
        request,
        'DELETE',
        `${LEGAL_DOCUMENTS_PATH}?id=${encodeURIComponent(uDoc2Id)}`,
        { token: unrestrictedToken, selectedOrgId: orgB },
      )
      expect(unrestrictedDelete.status(), 'tenant-wide admin DELETE draft must return 200').toBe(200)

      // --- 3. Superadmin instance scope preserved ---
      const instanceCreate1 = await apiRequest(request, 'POST', LEGAL_DOCUMENTS_PATH, {
        token: superadminToken,
        data: {
          kind: instanceKind,
          scope: 'instance',
          locales: { en: { title: 'Instance Legal v1', markdown: '# Instance Legal v1' } },
        },
      })
      expect(instanceCreate1.status(), 'superadmin instance POST must return 201').toBe(201)
      const instDoc1Id = expectId((await readJsonSafe<{ id?: string }>(instanceCreate1))?.id, 'instance doc 1 id')
      cleanup.docIds.push(instDoc1Id)

      const instanceUpdate = await apiRequest(request, 'PUT', LEGAL_DOCUMENTS_PATH, {
        token: superadminToken,
        data: {
          id: instDoc1Id,
          scope: 'instance',
          locales: { en: { title: 'Instance Legal v1 Updated', markdown: '# Instance Legal v1 Updated' } },
        },
      })
      expect(instanceUpdate.status(), 'superadmin instance PUT must return 200').toBe(200)

      const instancePublish = await apiRequest(
        request,
        'POST',
        `${LEGAL_DOCUMENTS_PATH}/${encodeURIComponent(instDoc1Id)}/publish`,
        { token: superadminToken, data: { scope: 'instance' } },
      )
      expect(instancePublish.status(), 'superadmin instance publish must return 200').toBe(200)

      const instanceCreate2 = await apiRequest(request, 'POST', LEGAL_DOCUMENTS_PATH, {
        token: superadminToken,
        data: {
          kind: instanceKind,
          scope: 'instance',
          locales: { en: { title: 'Instance Legal v2', markdown: '# Instance Draft' } },
        },
      })
      expect(instanceCreate2.status(), 'superadmin instance POST v2 must return 201').toBe(201)
      const instDoc2Id = expectId((await readJsonSafe<{ id?: string }>(instanceCreate2))?.id, 'instance doc 2 id')
      cleanup.docIds.push(instDoc2Id)

      const instanceDelete = await apiRequest(
        request,
        'DELETE',
        `${LEGAL_DOCUMENTS_PATH}?id=${encodeURIComponent(instDoc2Id)}&scope=instance`,
        { token: superadminToken },
      )
      expect(instanceDelete.status(), 'superadmin instance DELETE draft must return 200').toBe(200)
    } finally {
      await runCleanup(request, cleanup)
    }
  })
})
