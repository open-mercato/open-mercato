import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  LEGAL_DOCUMENTS_CURRENT_PATH,
  cleanupIsolatedTenantActor,
  createAndPublishLegalDocument,
  createIsolatedTenantActor,
  hardDeleteLegalDocumentsById,
  uniqueStamp,
  type IsolatedTenantFixture,
} from './helpers/legalFixtures'

/**
 * TC-CONTENT-002: GET /api/content/legal-documents/current is scope-exact.
 * A tenant with published rows gets its own; a tenant with NO published rows gets an
 * empty result even while instance-scoped published documents exist (no inheritance, no sample).
 */
test.describe('TC-CONTENT-002: Current legal documents resolver is scope-exact', () => {
  test('returns tenant published rows when present and empty when absent despite instance docs', async ({ request }) => {
    const superadminToken = await getAuthToken(request, 'superadmin')
    const stamp = uniqueStamp()
    let tenantWithDocs: IsolatedTenantFixture | null = null
    let tenantWithoutDocs: IsolatedTenantFixture | null = null
    const createdDocIds: string[] = []

    try {
      const instanceDoc = await createAndPublishLegalDocument(request, superadminToken, {
        kind: 'privacy',
        title: `Instance Privacy ${stamp}`,
        markdown: `# Instance Privacy Marker ${stamp}`,
        scope: 'instance',
      })
      createdDocIds.push(instanceDoc.id)

      tenantWithDocs = await createIsolatedTenantActor(request, superadminToken, {
        label: 'tc-content-002-with',
        features: ['content.legal_documents.view', 'content.legal_documents.manage'],
      })
      tenantWithoutDocs = await createIsolatedTenantActor(request, superadminToken, {
        label: 'tc-content-002-without',
        features: ['content.legal_documents.view'],
      })

      const tenantDoc = await createAndPublishLegalDocument(request, tenantWithDocs.token, {
        kind: 'privacy',
        title: `Tenant Own Privacy ${stamp}`,
        markdown: `# Tenant Own Privacy Marker ${stamp}`,
      })
      createdDocIds.push(tenantDoc.id)

      // Tenant with published docs receives its own document.
      const withRes = await apiRequest(
        request,
        'GET',
        `${LEGAL_DOCUMENTS_CURRENT_PATH}?kinds=privacy,terms&locale=en`,
        { token: tenantWithDocs.token },
      )
      expect(withRes.status()).toBe(200)
      const withBody = await readJsonSafe<{ items?: Array<{ id: string; kind: string; title: string; markdown: string }> }>(withRes)
      expect(withBody?.items).toHaveLength(1)
      expect(withBody?.items?.[0]?.id).toBe(tenantDoc.id)
      expect(withBody?.items?.[0]?.title).toBe(`Tenant Own Privacy ${stamp}`)
      expect(withBody?.items?.[0]?.markdown).toContain(`Tenant Own Privacy Marker ${stamp}`)
      expect(withBody?.items?.[0]?.markdown).not.toContain(`Instance Privacy Marker ${stamp}`)

      // Tenant with NO published rows receives empty items (never inherits instance row, never returns sample).
      const withoutRes = await apiRequest(
        request,
        'GET',
        `${LEGAL_DOCUMENTS_CURRENT_PATH}?kinds=privacy,terms&locale=en`,
        { token: tenantWithoutDocs.token },
      )
      expect(withoutRes.status()).toBe(200)
      const withoutBody = await readJsonSafe<{ items?: unknown[] }>(withoutRes)
      expect(withoutBody?.items).toEqual([])
    } finally {
      await hardDeleteLegalDocumentsById(createdDocIds)
      await cleanupIsolatedTenantActor(request, superadminToken, tenantWithDocs)
      await cleanupIsolatedTenantActor(request, superadminToken, tenantWithoutDocs)
    }
  })
})
