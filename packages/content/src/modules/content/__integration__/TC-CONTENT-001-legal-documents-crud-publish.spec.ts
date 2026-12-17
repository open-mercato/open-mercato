import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { acknowledgeGlobalNotices, setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  LEGAL_DOCUMENTS_PATH,
  cleanupIsolatedTenantActor,
  createIsolatedTenantActor,
  hardDeleteLegalDocumentsById,
  uniqueStamp,
  type IsolatedTenantFixture,
} from './helpers/legalFixtures'

/**
 * TC-CONTENT-001: Legal documents draft CRUD roundtrip, publish, published-row 409s,
 * version increment, tenant scoping, and admin UI create -> edit -> publish flow.
 */
test.describe('TC-CONTENT-001: Legal documents CRUD, publish immutability, and admin UI', () => {
  test('supports draft CRUD, publish immutability (409), version increment, and tenant isolation', async ({ request }) => {
    const superadminToken = await getAuthToken(request, 'superadmin')
    let tenantA: IsolatedTenantFixture | null = null
    let tenantB: IsolatedTenantFixture | null = null
    const createdDocIds: string[] = []

    try {
      tenantA = await createIsolatedTenantActor(request, superadminToken, {
        label: 'tc-content-001-a',
        features: ['content.legal_documents.view', 'content.legal_documents.manage'],
      })
      tenantB = await createIsolatedTenantActor(request, superadminToken, {
        label: 'tc-content-001-b',
        features: ['content.legal_documents.view', 'content.legal_documents.manage'],
      })

      // 1. Create v1 draft in tenant A.
      const createV1 = await apiRequest(request, 'POST', LEGAL_DOCUMENTS_PATH, {
        token: tenantA.token,
        data: {
          kind: 'privacy',
          locales: {
            en: { title: 'Tenant A Privacy v1', markdown: '# Tenant A Privacy\nInitial draft body.' },
          },
        },
      })
      expect(createV1.status(), 'POST draft should return 201').toBe(201)
      const createdV1Body = await readJsonSafe<{ id?: string; version?: number }>(createV1)
      const v1Id = expectId(createdV1Body?.id, 'draft v1 id')
      createdDocIds.push(v1Id)
      expect(createdV1Body?.version).toBe(1)

      // 2. Read detail and update the draft.
      const detailV1 = await apiRequest(request, 'GET', `${LEGAL_DOCUMENTS_PATH}?id=${encodeURIComponent(v1Id)}`, {
        token: tenantA.token,
      })
      expect(detailV1.status()).toBe(200)
      const detailV1Body = await readJsonSafe<{ items?: Array<{ id: string; status: string; updatedAt: string }> }>(detailV1)
      expect(detailV1Body?.items?.[0]?.status).toBe('draft')

      const updateV1 = await apiRequest(request, 'PUT', LEGAL_DOCUMENTS_PATH, {
        token: tenantA.token,
        headers: {
          'x-om-ext-optimistic-lock-expected-updated-at': detailV1Body?.items?.[0]?.updatedAt ?? '',
        },
        data: {
          id: v1Id,
          locales: {
            en: { title: 'Tenant A Privacy v1 Updated', markdown: '# Tenant A Privacy\nUpdated draft body.' },
          },
        },
      })
      expect(updateV1.status(), 'PUT draft should return 200').toBe(200)

      // 3. Tenant B cannot see or mutate tenant A's draft.
      const crossTenantRead = await apiRequest(
        request,
        'GET',
        `${LEGAL_DOCUMENTS_PATH}?id=${encodeURIComponent(v1Id)}`,
        { token: tenantB.token },
      )
      expect(crossTenantRead.status()).toBe(200)
      const crossTenantBody = await readJsonSafe<{ items?: unknown[] }>(crossTenantRead)
      expect(crossTenantBody?.items ?? []).toHaveLength(0)

      // 4. Publish v1.
      const publishV1 = await apiRequest(
        request,
        'POST',
        `${LEGAL_DOCUMENTS_PATH}/${encodeURIComponent(v1Id)}/publish`,
        { token: tenantA.token, data: {} },
      )
      expect(publishV1.status(), 'publish draft v1 should return 200').toBe(200)
      const publishedV1 = await readJsonSafe<{ status?: string; version?: number; contentHash?: string }>(publishV1)
      expect(publishedV1?.status).toBe('published')
      expect(publishedV1?.version).toBe(1)
      expect(publishedV1?.contentHash).toMatch(/^sha256:[a-f0-9]{64}$/)

      // 5. Published-row immutability: PUT, DELETE, and re-publish all return 409.
      const editPublished = await apiRequest(request, 'PUT', LEGAL_DOCUMENTS_PATH, {
        token: tenantA.token,
        data: {
          id: v1Id,
          locales: { en: { title: 'Tampered', markdown: 'Should fail' } },
        },
      })
      expect(editPublished.status(), 'PUT published row must return 409').toBe(409)

      const deletePublished = await apiRequest(
        request,
        'DELETE',
        `${LEGAL_DOCUMENTS_PATH}?id=${encodeURIComponent(v1Id)}`,
        { token: tenantA.token },
      )
      expect(deletePublished.status(), 'DELETE published row must return 409').toBe(409)

      const republish = await apiRequest(
        request,
        'POST',
        `${LEGAL_DOCUMENTS_PATH}/${encodeURIComponent(v1Id)}/publish`,
        { token: tenantA.token, data: {} },
      )
      expect(republish.status(), 're-publishing published row must return 409').toBe(409)

      // 6. Creating a new version from v1 increments version to 2 and can be deleted while draft.
      const createV2 = await apiRequest(request, 'POST', LEGAL_DOCUMENTS_PATH, {
        token: tenantA.token,
        data: {
          kind: 'privacy',
          sourceDocumentId: v1Id,
        },
      })
      expect(createV2.status(), 'POST v2 draft from v1 should return 201').toBe(201)
      const v2Body = await readJsonSafe<{ id?: string; version?: number }>(createV2)
      const v2Id = expectId(v2Body?.id, 'draft v2 id')
      createdDocIds.push(v2Id)
      expect(v2Body?.version).toBe(2)

      const deleteDraft = await apiRequest(
        request,
        'DELETE',
        `${LEGAL_DOCUMENTS_PATH}?id=${encodeURIComponent(v2Id)}`,
        { token: tenantA.token },
      )
      expect(deleteDraft.status(), 'DELETE unpublished draft should return 200').toBe(200)
    } finally {
      await hardDeleteLegalDocumentsById(createdDocIds)
      await cleanupIsolatedTenantActor(request, superadminToken, tenantA)
      await cleanupIsolatedTenantActor(request, superadminToken, tenantB)
    }
  })

  test('supports creating and publishing a legal document through the admin UI', async ({ page, request }) => {
    const superadminToken = await getAuthToken(request, 'superadmin')
    const stamp = uniqueStamp()
    let tenant: IsolatedTenantFixture | null = null
    let createdDocId: string | null = null

    try {
      tenant = await createIsolatedTenantActor(request, superadminToken, {
        label: 'tc-content-001-ui',
        features: ['content.legal_documents.view', 'content.legal_documents.manage'],
      })

      await acknowledgeGlobalNotices(page)
      await setAuthSessionCookies(page, tenant.token)
      await page.goto('/backend/content/legal-documents')
      await expect(page.getByRole('heading', { name: 'Legal documents' })).toBeVisible()

      await page.getByRole('link', { name: 'New document' }).click()
      await expect(page).toHaveURL(/\/backend\/content\/legal-documents\/create/)

      const titleInput = page.locator('#legal-doc-title-en')
      await titleInput.fill(`UI Privacy Policy ${stamp}`)
      const markdownBox = page.getByRole('textbox', { name: 'editable markdown' })
      await markdownBox.click()
      await page.keyboard.type(`UI Privacy ${stamp} handled by {{controllerName}}.`)

      await page.getByRole('button', { name: 'Save draft' }).click()
      const uuidUrlPattern = /\/backend\/content\/legal-documents\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/
      await expect(page).toHaveURL(uuidUrlPattern)
      const match = page.url().match(uuidUrlPattern)
      createdDocId = match?.[1] ?? null
      expect(createdDocId).toBeTruthy()

      await page.getByRole('button', { name: 'Publish' }).click()
      await page.getByRole('button', { name: 'Publish now' }).click()

      await expect(page.getByText('Published version is immutable')).toBeVisible()
      await expect(page.getByRole('button', { name: 'New version from this' })).toBeVisible()
    } finally {
      await hardDeleteLegalDocumentsById([createdDocId])
      await cleanupIsolatedTenantActor(request, superadminToken, tenant)
    }
  })
})
