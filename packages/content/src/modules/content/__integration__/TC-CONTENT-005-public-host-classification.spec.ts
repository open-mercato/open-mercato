import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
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
 * TC-CONTENT-005: Public-page host classification across all host classes.
 * - Platform host renders default tenant's document (and instance document once default is unset).
 * - Bound custom host renders its tenant's document.
 * - Unknown host (unbound + malformed) renders neutral sample + banner and NEVER leaks
 *   instance or default-tenant text.
 * - A DB binding row naming a platform host is inert because platform membership is evaluated first.
 */
test.describe('TC-CONTENT-005: Public legal page host classification', () => {
  test('classifies platform, bound, unknown, malformed, and platform-shadowing hosts safely', async ({ request }) => {
    const superadminToken = await getAuthToken(request, 'superadmin')
    const stamp = uniqueStamp()
    const instanceMarker = `TC005-INSTANCE-DOC-${stamp}`
    const tenantAMarker = `TC005-TENANT-A-DOC-${stamp}`
    const tenantBMarker = `TC005-TENANT-B-DEFAULT-${stamp}`
    const tenantAHost = `tenant-a-${stamp}.legal-it.example`
    const unknownHost = `unbound-${stamp}.legal-it.example`

    let tenantA: IsolatedTenantFixture | null = null
    let tenantB: IsolatedTenantFixture | null = null
    const createdDocIds: string[] = []
    const createdBindingIds: string[] = []
    let previousDefaultTenantId: string | null = null

    try {
      const initialAccess = await apiRequest(request, 'GET', LEGAL_DOCUMENTS_PUBLIC_ACCESS_PATH, {
        token: superadminToken,
      })
      const initialBody = await readJsonSafe<{ defaultTenantId?: string | null; envOverride?: boolean; updatedAt?: string | null }>(
        initialAccess,
      )
      test.skip(Boolean(initialBody?.envOverride), 'LEGAL_DOCUMENTS_DEFAULT_TENANT_ID env override is active')
      previousDefaultTenantId = initialBody?.defaultTenantId ?? null

      // Publish distinctive instance document.
      const instanceDoc = await createAndPublishLegalDocument(request, superadminToken, {
        kind: 'privacy',
        title: `Instance Privacy ${stamp}`,
        markdown: `# ${instanceMarker}`,
        scope: 'instance',
      })
      createdDocIds.push(instanceDoc.id)

      // Tenant A (custom-domain bound) and Tenant B (platform default tenant).
      tenantA = await createIsolatedTenantActor(request, superadminToken, {
        label: 'tc-content-005-a',
        features: ['content.legal_documents.view', 'content.legal_documents.manage'],
      })
      tenantB = await createIsolatedTenantActor(request, superadminToken, {
        label: 'tc-content-005-b',
        features: ['content.legal_documents.view', 'content.legal_documents.manage'],
      })

      const docA = await createAndPublishLegalDocument(request, tenantA.token, {
        kind: 'privacy',
        title: `Tenant A Privacy ${stamp}`,
        markdown: `# ${tenantAMarker}`,
      })
      createdDocIds.push(docA.id)

      const docB = await createAndPublishLegalDocument(request, tenantB.token, {
        kind: 'privacy',
        title: `Tenant B Privacy ${stamp}`,
        markdown: `# ${tenantBMarker}`,
      })
      createdDocIds.push(docB.id)

      // Bind tenantAHost -> Tenant A.
      const bindRes = await apiRequest(request, 'POST', LEGAL_DOCUMENT_DOMAINS_PATH, {
        token: superadminToken,
        data: { hostname: tenantAHost, tenantId: tenantA.tenantId },
      })
      expect(bindRes.status()).toBe(201)
      createdBindingIds.push(expectId((await readJsonSafe<{ id?: string }>(bindRes))?.id, 'tenant A binding id'))

      // Set Tenant B as platform host default tenant.
      const setDefaultRes = await apiRequest(request, 'PUT', LEGAL_DOCUMENTS_PUBLIC_ACCESS_PATH, {
        token: superadminToken,
        data: {
          defaultTenantId: tenantB.tenantId,
          expectedUpdatedAt: initialBody?.updatedAt ?? undefined,
        },
      })
      expect(setDefaultRes.status()).toBe(200)
      const afterSetDefault = await readJsonSafe<{ updatedAt?: string | null }>(setDefaultRes)

      // 1. Platform host renders default tenant B.
      const platformWithDefault = await fetchPublicLegalPage('/privacy', 'localhost')
      expect(platformWithDefault.status).toBe(200)
      expect(platformWithDefault.html).toContain(tenantBMarker)
      expect(platformWithDefault.html).not.toContain('data-testid="legal-sample-banner"')

      // 2. Bound host renders Tenant A.
      const boundPage = await fetchPublicLegalPage('/privacy', tenantAHost)
      expect(boundPage.status).toBe(200)
      expect(boundPage.html).toContain(tenantAMarker)
      expect(boundPage.html).not.toContain(tenantBMarker)
      expect(boundPage.html).not.toContain(instanceMarker)

      // 3. Unknown unbound host renders sample + banner, leaking neither instance nor default tenant.
      const unknownPage = await fetchPublicLegalPage('/privacy', unknownHost)
      expect(unknownPage.status).toBe(200)
      expect(unknownPage.html).toContain('data-testid="legal-sample-banner"')
      expect(unknownPage.html).not.toContain(instanceMarker)
      expect(unknownPage.html).not.toContain(tenantBMarker)
      expect(unknownPage.html).not.toContain(tenantAMarker)

      // 4. Malformed host renders sample + banner, leaking neither instance nor default tenant.
      const malformedPage = await fetchPublicLegalPage('/privacy', 'malformed host/with/path')
      expect(malformedPage.status).toBe(200)
      expect(malformedPage.html).toContain('data-testid="legal-sample-banner"')
      expect(malformedPage.html).not.toContain(instanceMarker)
      expect(malformedPage.html).not.toContain(tenantBMarker)

      // 5. Insert a DB binding row naming platform host `openmercato.com` -> Tenant A and verify it is inert.
      const injectedBindingId = await withClient(async (client) => {
        const res = await client.query<{ id: string }>(
          `insert into legal_document_domains (id, hostname, tenant_id, created_at, updated_at)
           values (gen_random_uuid(), 'openmercato.com', $1, now(), now())
           returning id`,
          [tenantA!.tenantId],
        )
        return res.rows[0].id
      })
      createdBindingIds.push(injectedBindingId)

      const platformShadowCheck = await fetchPublicLegalPage('/privacy', 'openmercato.com')
      expect(platformShadowCheck.status).toBe(200)
      expect(platformShadowCheck.html).toContain(tenantBMarker)
      expect(platformShadowCheck.html).not.toContain(tenantAMarker)

      // 6. Unset default tenant -> platform host immediately renders instance document.
      const unsetDefaultRes = await apiRequest(request, 'PUT', LEGAL_DOCUMENTS_PUBLIC_ACCESS_PATH, {
        token: superadminToken,
        data: {
          defaultTenantId: null,
          expectedUpdatedAt: afterSetDefault?.updatedAt ?? undefined,
        },
      })
      expect(unsetDefaultRes.status()).toBe(200)

      const platformAfterUnset = await fetchPublicLegalPage('/privacy', 'localhost')
      expect(platformAfterUnset.status).toBe(200)
      expect(platformAfterUnset.html).toContain(instanceMarker)
      expect(platformAfterUnset.html).not.toContain(tenantBMarker)
    } finally {
      await restorePublicAccessDefaultTenant(request, superadminToken, previousDefaultTenantId)
      await hardDeleteDomainBindingsById(createdBindingIds)
      await hardDeleteLegalDocumentsById(createdDocIds)
      await cleanupIsolatedTenantActor(request, superadminToken, tenantA)
      await cleanupIsolatedTenantActor(request, superadminToken, tenantB)
    }
  })
})
