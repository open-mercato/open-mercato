import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  LEGAL_DOCUMENTS_PUBLIC_ACCESS_PATH,
  LEGAL_DOCUMENT_DOMAINS_PATH,
  cleanupIsolatedTenantActor,
  createAndPublishLegalDocument,
  createIsolatedTenantActor,
  fetchPublicLegalPage,
  hardDeleteDomainBindingsById,
  hardDeleteLegalDocumentsById,
  restorePublicAccessDefaultTenant,
  uniqueStamp,
  type IsolatedTenantFixture,
} from './helpers/legalFixtures'

/**
 * TC-CONTENT-007: Domain bindings CRUD + instance-scope enforcement + public-access PUT
 * immediate cache invalidation.
 */
test.describe('TC-CONTENT-007: Domain bindings CRUD and public-access cache invalidation', () => {
  test('enforces operator scope, normalization, platform-host 422, duplicate 409, and immediate default-tenant flip', async ({ request }) => {
    const superadminToken = await getAuthToken(request, 'superadmin')
    const stamp = uniqueStamp()
    const rawHost = `HTTPS://MixedCase-${stamp}.Legal-IT.Example.:443/privacy`
    const expectedNormalized = `mixedcase-${stamp}.legal-it.example`
    const hostB = `tenant-b-${stamp}.legal-it.example`

    let tenantA: IsolatedTenantFixture | null = null
    let tenantB: IsolatedTenantFixture | null = null
    const createdBindingIds: string[] = []
    const createdDocIds: string[] = []
    let previousDefaultTenantId: string | null = null

    try {
      const accessRes = await apiRequest(request, 'GET', LEGAL_DOCUMENTS_PUBLIC_ACCESS_PATH, {
        token: superadminToken,
      })
      const accessBody = await readJsonSafe<{ defaultTenantId?: string | null; envOverride?: boolean; updatedAt?: string | null }>(
        accessRes,
      )
      previousDefaultTenantId = accessBody?.defaultTenantId ?? null

      tenantA = await createIsolatedTenantActor(request, superadminToken, {
        label: 'tc-content-007-a',
        features: ['content.legal_documents.view', 'content.legal_documents.manage'],
      })
      tenantB = await createIsolatedTenantActor(request, superadminToken, {
        label: 'tc-content-007-b',
        features: ['content.legal_documents.view', 'content.legal_documents.manage'],
      })

      // 1. Tenant-scoped actor gets 403 on domain binding writes & public-access PUT.
      const tenantWriteBinding = await apiRequest(request, 'POST', LEGAL_DOCUMENT_DOMAINS_PATH, {
        token: tenantA.token,
        data: { hostname: expectedNormalized, tenantId: tenantA.tenantId },
      })
      expect(tenantWriteBinding.status(), 'tenant actor cannot create domain bindings').toBe(403)

      const tenantWriteAccess = await apiRequest(request, 'PUT', LEGAL_DOCUMENTS_PUBLIC_ACCESS_PATH, {
        token: tenantA.token,
        data: { defaultTenantId: tenantA.tenantId },
      })
      expect(tenantWriteAccess.status(), 'tenant actor cannot update public-access default tenant').toBe(403)

      // 2. Platform host binding rejected with 422.
      const platformReject = await apiRequest(request, 'POST', LEGAL_DOCUMENT_DOMAINS_PATH, {
        token: superadminToken,
        data: { hostname: 'openmercato.com', tenantId: tenantA.tenantId },
      })
      expect(platformReject.status(), 'platform hostname binding must be rejected with 422').toBe(422)

      // 3. Operator creates binding with unnormalized input -> stored normalized.
      const createA = await apiRequest(request, 'POST', LEGAL_DOCUMENT_DOMAINS_PATH, {
        token: superadminToken,
        data: { hostname: rawHost, tenantId: tenantA.tenantId },
      })
      expect(createA.status()).toBe(201)
      const createABody = await readJsonSafe<{ id?: string; hostname?: string }>(createA)
      const bindingAId = expectId(createABody?.id, 'binding A id')
      createdBindingIds.push(bindingAId)
      expect(createABody?.hostname).toBe(expectedNormalized)

      // 4. Duplicate hostname rejected with 409.
      const duplicateRes = await apiRequest(request, 'POST', LEGAL_DOCUMENT_DOMAINS_PATH, {
        token: superadminToken,
        data: { hostname: expectedNormalized.toUpperCase(), tenantId: tenantB.tenantId },
      })
      expect(duplicateRes.status(), 'duplicate hostname must return 409').toBe(409)

      // 5. Create binding for tenant B; tenant A GET sees only its own binding (read-only).
      const createB = await apiRequest(request, 'POST', LEGAL_DOCUMENT_DOMAINS_PATH, {
        token: superadminToken,
        data: { hostname: hostB, tenantId: tenantB.tenantId },
      })
      expect(createB.status()).toBe(201)
      const bindingBId = expectId((await readJsonSafe<{ id?: string }>(createB))?.id, 'binding B id')
      createdBindingIds.push(bindingBId)

      const tenantAGet = await apiRequest(request, 'GET', LEGAL_DOCUMENT_DOMAINS_PATH, {
        token: tenantA.token,
      })
      expect(tenantAGet.status()).toBe(200)
      const tenantABindings = await readJsonSafe<{ items?: Array<{ hostname: string; tenantId: string }>; canManage?: boolean }>(
        tenantAGet,
      )
      expect(tenantABindings?.canManage).toBe(false)
      expect(tenantABindings?.items?.map((i) => i.hostname)).toEqual([expectedNormalized])

      // 6. Operator deletes binding A.
      const deleteA = await apiRequest(
        request,
        'DELETE',
        `${LEGAL_DOCUMENT_DOMAINS_PATH}?id=${encodeURIComponent(bindingAId)}`,
        { token: superadminToken },
      )
      expect(deleteA.status()).toBe(200)

      // 7. Public-access PUT immediately updates what platform host renders without waiting out cache TTL.
      if (!accessBody?.envOverride) {
        const markerA = `TC007-PLATFORM-A-${stamp}`
        const markerB = `TC007-PLATFORM-B-${stamp}`
        const docA = await createAndPublishLegalDocument(request, tenantA.token, {
          kind: 'privacy',
          title: 'Tenant A Privacy',
          markdown: `# ${markerA}`,
        })
        createdDocIds.push(docA.id)

        const docB = await createAndPublishLegalDocument(request, tenantB.token, {
          kind: 'privacy',
          title: 'Tenant B Privacy',
          markdown: `# ${markerB}`,
        })
        createdDocIds.push(docB.id)

        const putA = await apiRequest(request, 'PUT', LEGAL_DOCUMENTS_PUBLIC_ACCESS_PATH, {
          token: superadminToken,
          data: { defaultTenantId: tenantA.tenantId, expectedUpdatedAt: accessBody?.updatedAt ?? undefined },
        })
        expect(putA.status()).toBe(200)
        const putABody = await readJsonSafe<{ updatedAt?: string | null }>(putA)

        const renderA = await fetchPublicLegalPage('/privacy', 'localhost')
        expect(renderA.html).toContain(markerA)

        const putB = await apiRequest(request, 'PUT', LEGAL_DOCUMENTS_PUBLIC_ACCESS_PATH, {
          token: superadminToken,
          data: { defaultTenantId: tenantB.tenantId, expectedUpdatedAt: putABody?.updatedAt ?? undefined },
        })
        expect(putB.status()).toBe(200)

        const renderB = await fetchPublicLegalPage('/privacy', 'localhost')
        expect(renderB.html).toContain(markerB)
        expect(renderB.html).not.toContain(markerA)
      }
    } finally {
      await restorePublicAccessDefaultTenant(request, superadminToken, previousDefaultTenantId)
      await hardDeleteDomainBindingsById(createdBindingIds)
      await hardDeleteLegalDocumentsById(createdDocIds)
      await cleanupIsolatedTenantActor(request, superadminToken, tenantA)
      await cleanupIsolatedTenantActor(request, superadminToken, tenantB)
    }
  })
})
