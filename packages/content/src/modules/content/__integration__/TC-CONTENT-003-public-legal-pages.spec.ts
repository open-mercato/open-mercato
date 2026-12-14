import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  LEGAL_DOCUMENT_DOMAINS_PATH,
  cleanupIsolatedTenantActor,
  createAndPublishLegalDocument,
  createIsolatedTenantActor,
  fetchPublicLegalPage,
  hardDeleteDomainBindingsById,
  hardDeleteLegalDocumentsById,
  uniqueStamp,
  type IsolatedTenantFixture,
} from './helpers/legalFixtures'

/**
 * TC-CONTENT-003: Public /privacy and /terms render neutral sample + warning banner
 * for an unconfigured scope and published document text without the banner once published.
 */
test.describe('TC-CONTENT-003: Public /privacy and /terms sample vs published rendering', () => {
  test('renders sample + banner before publishing and published text without banner after', async ({ request }) => {
    const superadminToken = await getAuthToken(request, 'superadmin')
    const stamp = uniqueStamp()
    const hostname = `tc-content-003-${stamp}.legal-it.example`
    let tenant: IsolatedTenantFixture | null = null
    const createdDocIds: string[] = []
    let bindingId: string | null = null

    try {
      tenant = await createIsolatedTenantActor(request, superadminToken, {
        label: 'tc-content-003',
        features: ['content.legal_documents.view', 'content.legal_documents.manage'],
      })

      const bindRes = await apiRequest(request, 'POST', LEGAL_DOCUMENT_DOMAINS_PATH, {
        token: superadminToken,
        data: { hostname, tenantId: tenant.tenantId },
      })
      expect(bindRes.status(), 'binding hostname should return 201').toBe(201)
      bindingId = expectId((await readJsonSafe<{ id?: string }>(bindRes))?.id, 'domain binding id')

      // Unconfigured tenant scope -> sample prose + warning banner.
      const unconfiguredPrivacy = await fetchPublicLegalPage('/privacy', hostname)
      expect(unconfiguredPrivacy.status).toBe(200)
      expect(unconfiguredPrivacy.html).toContain('data-testid="legal-sample-banner"')
      expect(unconfiguredPrivacy.html).toContain('Sample document')

      const unconfiguredTerms = await fetchPublicLegalPage('/terms', hostname)
      expect(unconfiguredTerms.status).toBe(200)
      expect(unconfiguredTerms.html).toContain('data-testid="legal-sample-banner"')

      // Publish both documents for this tenant.
      const privacyDoc = await createAndPublishLegalDocument(request, tenant.token, {
        kind: 'privacy',
        title: `Published Privacy ${stamp}`,
        markdown: `# Published Privacy ${stamp}\n\nUnique privacy marker ${stamp}.`,
      })
      createdDocIds.push(privacyDoc.id)

      const termsDoc = await createAndPublishLegalDocument(request, tenant.token, {
        kind: 'terms',
        title: `Published Terms ${stamp}`,
        markdown: `# Published Terms ${stamp}\n\nUnique terms marker ${stamp}.`,
      })
      createdDocIds.push(termsDoc.id)

      // Published scope -> published text, no sample banner.
      const publishedPrivacy = await fetchPublicLegalPage('/privacy', hostname)
      expect(publishedPrivacy.status).toBe(200)
      expect(publishedPrivacy.html).toContain(`Unique privacy marker ${stamp}`)
      expect(publishedPrivacy.html).not.toContain('data-testid="legal-sample-banner"')

      const publishedTerms = await fetchPublicLegalPage('/terms', hostname)
      expect(publishedTerms.status).toBe(200)
      expect(publishedTerms.html).toContain(`Unique terms marker ${stamp}`)
      expect(publishedTerms.html).not.toContain('data-testid="legal-sample-banner"')
    } finally {
      await hardDeleteDomainBindingsById([bindingId])
      await hardDeleteLegalDocumentsById(createdDocIds)
      await cleanupIsolatedTenantActor(request, superadminToken, tenant)
    }
  })
})
