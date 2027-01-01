import { randomBytes, randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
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
import {
  expectId,
  getTokenContext,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/generalFixtures'
import { getLocales, setLocales } from './helpers/translationFixtures'

export const integrationMeta = {
  dependsOnModules: ['auth', 'catalog', 'directory', 'translations'],
}

const ENTITY_TYPE = 'catalog:catalog_product'

function translationPath(productId: string): string {
  return `/api/translations/${ENTITY_TYPE}/${productId}`
}

async function createProductInOrg(
  request: APIRequestContext,
  token: string,
  organizationId: string,
  input: { title: string; sku: string },
): Promise<string> {
  const res = await apiRequestWithSelectedOrg(request, 'POST', '/api/catalog/products', {
    token,
    selectedOrgId: organizationId,
    data: {
      title: input.title,
      sku: input.sku,
      description:
        'Long enough description for SEO checks in QA automation flows. This text keeps the create validation satisfied.',
    },
  })
  expect(res.status(), `POST /api/catalog/products in org ${organizationId} should return 201`).toBe(201)
  const body = await readJsonSafe<{ id?: string; productId?: string }>(res)
  return expectId(body?.id ?? body?.productId, 'created catalog product id')
}

async function deleteProductInOrg(
  request: APIRequestContext,
  token: string,
  organizationId: string | null,
  productId: string | null,
): Promise<void> {
  if (!organizationId || !productId) return
  await apiRequestWithSelectedOrg(
    request,
    'DELETE',
    `/api/catalog/products?id=${encodeURIComponent(productId)}`,
    { token, selectedOrgId: organizationId },
  ).catch(() => undefined)
}

async function deleteTranslationInOrg(
  request: APIRequestContext,
  token: string,
  organizationId: string | null,
  productId: string | null,
): Promise<void> {
  if (!organizationId || !productId) return
  await apiRequestWithSelectedOrg(
    request,
    'DELETE',
    translationPath(productId),
    { token, selectedOrgId: organizationId },
  ).catch(() => undefined)
}

/**
 * TC-TRANS-AUTHORIZED-ORG-SCOPE: Verify fail-closed authorized organization scope on translations API routes.
 *
 * Covers:
 * 1. Missing auth -> 401 on entity translations and locales routes.
 * 2. Org B restricted user (home org = Org A) cannot read, save, or delete Org A translations:
 *    - No om_selected_org cookie -> 400 organization_scope_required (zero raw auth.orgId fallback).
 *    - om_selected_org=__all__ -> 400 organization_scope_required on single-org entity routes.
 *    - om_selected_org=<orgA> or <nonexistent> -> 422 organization_selection_invalid (or 403),
 *      expiring om_selected_org cookie on GET only and never on PUT/DELETE.
 *    - om_selected_org=<orgB> targeting Org A's product -> 404 (cross-org isolation; Org A row untouched).
 * 3. Org B restricted user with valid om_selected_org=<orgB> can PUT, GET, and DELETE Org B translations.
 * 4. Tenant-wide /api/translations/locales:
 *    - Restricted Org B user can GET locales (including under __all__) but PUT returns 403.
 *    - Stale om_selected_org returns 422 + clears cookie on GET only; PUT never clears cookie.
 *    - Superadmin under __all__ can GET and PUT locales, while entity routes reject __all__ with 400.
 * 5. Explicitly empty organization scope (`organizations: []`) fails closed with 403 on all routes.
 */
test.describe('TC-TRANS-AUTHORIZED-ORG-SCOPE: translations API authorized organization scope', () => {
  test('enforces cross-org isolation, 422 stale selection, 400 All-orgs, and valid Org B operations', async ({ request }) => {
    test.slow()
    const suffix = randomUUID().slice(0, 8)
    const superadminToken = await getAuthToken(request, 'superadmin')
    const { tenantId } = getTokenContext(superadminToken)
    expectId(tenantId, 'superadmin token should carry tenantId')
    const originalLocales = await getLocales(request, superadminToken)

    let orgAId: string | null = null
    let orgBId: string | null = null
    let productAId: string | null = null
    let productBId: string | null = null
    let orgBRoleId: string | null = null
    let orgBUserId: string | null = null
    let emptyRoleId: string | null = null
    let emptyUserId: string | null = null

    try {
      orgAId = await createOrganizationFixture(request, superadminToken, {
        name: `QA Trans Scope Org A ${suffix}`,
        tenantId,
      })
      orgBId = await createOrganizationFixture(request, superadminToken, {
        name: `QA Trans Scope Org B ${suffix}`,
        tenantId,
      })

      productAId = await createProductInOrg(request, superadminToken, orgAId, {
        title: `QA Trans Org A Product ${suffix}`,
        sku: `QA-TRANS-ORGA-${suffix}`,
      })
      productBId = await createProductInOrg(request, superadminToken, orgBId, {
        title: `QA Trans Org B Product ${suffix}`,
        sku: `QA-TRANS-ORGB-${suffix}`,
      })

      const orgATranslation = { de: { title: `Org A Titel ${suffix}` } }
      const seedOrgATransRes = await apiRequestWithSelectedOrg(
        request,
        'PUT',
        translationPath(productAId),
        { token: superadminToken, selectedOrgId: orgAId, data: orgATranslation },
      )
      expect(seedOrgATransRes.status(), 'seeding Org A translation should return 200').toBe(200)

      // --- Scenario 1: Unauthenticated -> 401 ---
      await withCredentialIsolatedRequest(async (anon) => {
        const anonLocales = await anon.get('/api/translations/locales')
        expect(anonLocales.status()).toBe(401)
        const anonEntity = await anon.get(translationPath(productAId!))
        expect(anonEntity.status()).toBe(401)
      })

      // Provision restricted user: home organization is Org A, but role ACL only permits Org B.
      orgBRoleId = await createRoleFixture(request, superadminToken, {
        name: `qa_trans_orgb_${suffix}`,
        tenantId,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: orgBRoleId,
        features: [
          'translations.view',
          'translations.manage',
          'catalog.products.view',
          'catalog.products.manage',
        ],
        organizations: [orgBId],
      })
      const orgBEmail = `qa-trans-orgb-${suffix}@example.com`
      const orgBPassword = `Fixture-${randomBytes(12).toString('hex')}-Aa1!`
      orgBUserId = await createUserFixture(request, superadminToken, {
        email: orgBEmail,
        password: orgBPassword,
        organizationId: orgAId,
        roles: [orgBRoleId],
      })
      const orgBToken = await withCredentialIsolatedRequest((isolated) =>
        getAuthToken(isolated, orgBEmail, orgBPassword),
      )

      // --- Scenario 2: Restricted Org B user (home orgA) fails closed against Org A ---
      await withCredentialIsolatedRequest(async (isolated) => {
        // 2a. No om_selected_org cookie -> 400 organization_scope_required (zero raw auth.orgId fallback)
        for (const method of ['GET', 'PUT', 'DELETE'] as const) {
          const res = await apiRequest(isolated, method, translationPath(productAId!), {
            token: orgBToken,
            ...(method === 'PUT' ? { data: { de: { title: 'Tampered No Cookie' } } } : {}),
          })
          expect(res.status(), `${method} without org cookie must return 400, not fall back to home Org A`).toBe(400)
          expect((await readJsonSafe<{ code?: string }>(res))?.code).toBe('organization_scope_required')
        }

        // 2b. om_selected_org=__all__ -> 400 organization_scope_required on single-org entity route
        for (const method of ['GET', 'PUT', 'DELETE'] as const) {
          const res = await apiRequest(isolated, method, translationPath(productAId!), {
            token: orgBToken,
            headers: { Cookie: 'om_selected_org=__all__' },
            ...(method === 'PUT' ? { data: { de: { title: 'Tampered All Orgs' } } } : {}),
          })
          expect(res.status(), `${method} with __all__ must return 400`).toBe(400)
          expect((await readJsonSafe<{ code?: string }>(res))?.code).toBe('organization_scope_required')
        }

        // 2c. Unauthorized orgA cookie -> 422 organization_selection_invalid (or 403), cookie cleared only on GET
        const unauthorizedGet = await apiRequestWithSelectedOrg(
          isolated,
          'GET',
          translationPath(productAId!),
          { token: orgBToken, selectedOrgId: orgAId! },
        )
        expect([403, 422], 'GET with unauthorized Org A must fail closed').toContain(unauthorizedGet.status())
        if (unauthorizedGet.status() === 422) {
          expect((await readJsonSafe<{ code?: string }>(unauthorizedGet))?.code).toBe('organization_selection_invalid')
          const setCookie = unauthorizedGet.headers()['set-cookie'] ?? ''
          expect(setCookie).toContain('om_selected_org=;')
          expect(setCookie).toMatch(/Max-Age=0/i)
        }

        const unauthorizedPut = await apiRequestWithSelectedOrg(
          isolated,
          'PUT',
          translationPath(productAId!),
          { token: orgBToken, selectedOrgId: orgAId!, data: { de: { title: 'Tampered Org A' } } },
        )
        expect([403, 422], 'PUT with unauthorized Org A must fail closed').toContain(unauthorizedPut.status())
        if (unauthorizedPut.status() === 422) {
          expect((await readJsonSafe<{ code?: string }>(unauthorizedPut))?.code).toBe('organization_selection_invalid')
          expect(unauthorizedPut.headers()['set-cookie'] ?? '').toBe('')
        }

        // 2d. Stale/nonexistent om_selected_org -> 422 organization_selection_invalid, cookie cleared on GET only
        const staleOrgId = randomUUID()
        const staleGet = await apiRequestWithSelectedOrg(
          isolated,
          'GET',
          translationPath(productBId!),
          { token: orgBToken, selectedOrgId: staleOrgId },
        )
        expect(staleGet.status(), 'GET with stale org must return 422').toBe(422)
        expect((await readJsonSafe<{ code?: string }>(staleGet))?.code).toBe('organization_selection_invalid')
        expect(staleGet.headers()['set-cookie'] ?? '').toContain('om_selected_org=;')

        const stalePut = await apiRequestWithSelectedOrg(
          isolated,
          'PUT',
          translationPath(productBId!),
          { token: orgBToken, selectedOrgId: staleOrgId, data: { de: { title: 'Stale Write' } } },
        )
        expect(stalePut.status(), 'PUT with stale org must return 422').toBe(422)
        expect((await readJsonSafe<{ code?: string }>(stalePut))?.code).toBe('organization_selection_invalid')
        expect(stalePut.headers()['set-cookie'] ?? '', 'PUT 422 must not clear om_selected_org').toBe('')

        const staleDelete = await apiRequestWithSelectedOrg(
          isolated,
          'DELETE',
          translationPath(productBId!),
          { token: orgBToken, selectedOrgId: staleOrgId },
        )
        expect(staleDelete.status(), 'DELETE with stale org must return 422').toBe(422)
        expect((await readJsonSafe<{ code?: string }>(staleDelete))?.code).toBe('organization_selection_invalid')
        expect(staleDelete.headers()['set-cookie'] ?? '', 'DELETE 422 must not clear om_selected_org').toBe('')

        // 2e. Valid Org B selection targeting Org A's product -> 404 cross-org isolation
        const crossGet = await apiRequestWithSelectedOrg(
          isolated,
          'GET',
          translationPath(productAId!),
          { token: orgBToken, selectedOrgId: orgBId! },
        )
        expect(crossGet.status(), 'GET Org A product under Org B scope must return 404').toBe(404)

        const crossPut = await apiRequestWithSelectedOrg(
          isolated,
          'PUT',
          translationPath(productAId!),
          { token: orgBToken, selectedOrgId: orgBId!, data: { de: { title: 'Cross-Org Overwrite' } } },
        )
        expect(crossPut.status(), 'PUT Org A product under Org B scope must return 404').toBe(404)

        const crossDelete = await apiRequestWithSelectedOrg(
          isolated,
          'DELETE',
          translationPath(productAId!),
          { token: orgBToken, selectedOrgId: orgBId! },
        )
        expect(crossDelete.status(), 'DELETE Org A product under Org B scope must return 404').toBe(404)

        // --- Scenario 3: Valid Org B selection on Org B product succeeds (PUT -> GET -> DELETE) ---
        const orgBTranslation = { de: { title: `Org B Titel ${suffix}` } }
        const saveOrgB = await apiRequestWithSelectedOrg(
          isolated,
          'PUT',
          translationPath(productBId!),
          { token: orgBToken, selectedOrgId: orgBId!, data: orgBTranslation },
        )
        expect(saveOrgB.status(), 'PUT Org B translation under Org B scope should return 200').toBe(200)

        const readOrgB = await apiRequestWithSelectedOrg(
          isolated,
          'GET',
          translationPath(productBId!),
          { token: orgBToken, selectedOrgId: orgBId! },
        )
        expect(readOrgB.status(), 'GET Org B translation under Org B scope should return 200').toBe(200)
        expect((await readJsonSafe<{ translations?: unknown }>(readOrgB))?.translations).toEqual(orgBTranslation)

        const deleteOrgB = await apiRequestWithSelectedOrg(
          isolated,
          'DELETE',
          translationPath(productBId!),
          { token: orgBToken, selectedOrgId: orgBId! },
        )
        expect(deleteOrgB.status(), 'DELETE Org B translation under Org B scope should return 204').toBe(204)

        // --- Scenario 4: Tenant-wide /api/translations/locales ---
        const localesOrgB = await apiRequestWithSelectedOrg(
          isolated,
          'GET',
          '/api/translations/locales',
          { token: orgBToken, selectedOrgId: orgBId! },
        )
        expect(localesOrgB.status(), 'GET locales with valid Org B should return 200').toBe(200)

        const localesAll = await apiRequest(isolated, 'GET', '/api/translations/locales', {
          token: orgBToken,
          headers: { Cookie: 'om_selected_org=__all__' },
        })
        expect(localesAll.status(), 'GET locales under __all__ should remain readable').toBe(200)

        const localesStaleGet = await apiRequestWithSelectedOrg(
          isolated,
          'GET',
          '/api/translations/locales',
          { token: orgBToken, selectedOrgId: staleOrgId },
        )
        expect(localesStaleGet.status(), 'GET locales with stale org must return 422').toBe(422)
        expect((await readJsonSafe<{ code?: string }>(localesStaleGet))?.code).toBe('organization_selection_invalid')
        expect(localesStaleGet.headers()['set-cookie'] ?? '').toContain('om_selected_org=;')

        const localesPutRestricted = await apiRequestWithSelectedOrg(
          isolated,
          'PUT',
          '/api/translations/locales',
          { token: orgBToken, selectedOrgId: orgBId!, data: { locales: ['en', 'de'] } },
        )
        expect(localesPutRestricted.status(), 'PUT locales by restricted user must return 403').toBe(403)
      })

      // Verify Org A translation was never modified or deleted.
      const verifyOrgA = await apiRequestWithSelectedOrg(
        request,
        'GET',
        translationPath(productAId),
        { token: superadminToken, selectedOrgId: orgAId },
      )
      expect(verifyOrgA.status()).toBe(200)
      expect((await readJsonSafe<{ translations?: unknown }>(verifyOrgA))?.translations).toEqual(orgATranslation)

      // Superadmin under __all__: tenant-wide locales work, single-org entity route returns 400.
      await withCredentialIsolatedRequest(async (isolated) => {
        const superAllLocalesGet = await apiRequest(isolated, 'GET', '/api/translations/locales', {
          token: superadminToken,
          headers: { Cookie: 'om_selected_org=__all__' },
        })
        expect(superAllLocalesGet.status()).toBe(200)

        const superAllLocalesPut = await apiRequest(isolated, 'PUT', '/api/translations/locales', {
          token: superadminToken,
          headers: { Cookie: 'om_selected_org=__all__' },
          data: { locales: originalLocales.length > 0 ? originalLocales : ['en'] },
        })
        expect(superAllLocalesPut.status(), 'superadmin PUT locales under __all__ should succeed').toBe(200)

        const superAllEntity = await apiRequest(isolated, 'GET', translationPath(productAId!), {
          token: superadminToken,
          headers: { Cookie: 'om_selected_org=__all__' },
        })
        expect(superAllEntity.status(), 'superadmin GET entity translations under __all__ must return 400').toBe(400)
        expect((await readJsonSafe<{ code?: string }>(superAllEntity))?.code).toBe('organization_scope_required')

        const staleOrgId = randomUUID()
        const superStaleLocalesPut = await apiRequestWithSelectedOrg(
          isolated,
          'PUT',
          '/api/translations/locales',
          {
            token: superadminToken,
            selectedOrgId: staleOrgId,
            data: { locales: originalLocales.length > 0 ? originalLocales : ['en'] },
          },
        )
        expect(superStaleLocalesPut.status(), 'superadmin PUT locales with stale org must return 422').toBe(422)
        expect((await readJsonSafe<{ code?: string }>(superStaleLocalesPut))?.code).toBe('organization_selection_invalid')
        expect(superStaleLocalesPut.headers()['set-cookie'] ?? '').toBe('')
      })

      // --- Scenario 5: Explicitly empty org scope (`organizations: []`) -> 403 ---
      emptyRoleId = await createRoleFixture(request, superadminToken, {
        name: `qa_trans_empty_${suffix}`,
        tenantId,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: emptyRoleId,
        features: [
          'translations.view',
          'translations.manage',
          'catalog.products.view',
          'catalog.products.manage',
        ],
        organizations: [],
      })
      const emptyEmail = `qa-trans-empty-${suffix}@example.com`
      const emptyPassword = `Fixture-${randomBytes(12).toString('hex')}-Aa1!`
      emptyUserId = await createUserFixture(request, superadminToken, {
        email: emptyEmail,
        password: emptyPassword,
        organizationId: orgAId,
        roles: [emptyRoleId],
      })
      const emptyToken = await withCredentialIsolatedRequest((isolated) =>
        getAuthToken(isolated, emptyEmail, emptyPassword),
      )

      await withCredentialIsolatedRequest(async (isolated) => {
        const emptyEntityGet = await apiRequest(isolated, 'GET', translationPath(productAId!), { token: emptyToken })
        expect(emptyEntityGet.status(), 'GET entity translations with empty org scope must return 403').toBe(403)

        const emptyEntityPut = await apiRequest(isolated, 'PUT', translationPath(productAId!), {
          token: emptyToken,
          data: { de: { title: 'Empty Scope Write' } },
        })
        expect(emptyEntityPut.status(), 'PUT entity translations with empty org scope must return 403').toBe(403)

        const emptyLocalesGet = await apiRequest(isolated, 'GET', '/api/translations/locales', { token: emptyToken })
        expect(emptyLocalesGet.status(), 'GET locales with empty org scope must return 403').toBe(403)
      })
    } finally {
      await deleteTranslationInOrg(request, superadminToken, orgBId, productBId)
      await deleteTranslationInOrg(request, superadminToken, orgAId, productAId)
      await deleteProductInOrg(request, superadminToken, orgBId, productBId)
      await deleteProductInOrg(request, superadminToken, orgAId, productAId)
      await deleteUserIfExists(request, superadminToken, emptyUserId)
      await deleteRoleIfExists(request, superadminToken, emptyRoleId)
      await deleteUserIfExists(request, superadminToken, orgBUserId)
      await deleteRoleIfExists(request, superadminToken, orgBRoleId)
      await deleteOrganizationIfExists(request, superadminToken, orgBId)
      await deleteOrganizationIfExists(request, superadminToken, orgAId)
      if (originalLocales.length > 0) {
        await setLocales(request, superadminToken, originalLocales).catch(() => undefined)
      }
    }
  })
})
