import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { deleteCatalogProductIfExists } from '@open-mercato/core/helpers/integration/catalogFixtures'
import {
  apiRequestWithSelectedOrg,
  createOrganizationFixture,
  deleteOrganizationIfExists,
} from '@open-mercato/core/helpers/integration/authFixtures'
import {
  deleteGeneralEntityIfExists,
  expectId,
  getTokenContext,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  ALL_ORGANIZATIONS,
  CATALOG_ITEMS_PATH,
  MODELS_PATH,
  PUBLISH_PATH,
  VALIDATE_PATH,
  VERSIONS_PATH,
  buildDefinition,
  createModelFixture,
  createPriceKindFixture,
  createUnitProductFixture,
  deleteModelIfExists,
  deletePriceKindIfExists,
  publishModel,
  readModel,
  uniqueSuffix,
} from './helpers/fixtures'
import { createUserWithFeatures, deleteScopedUser, type ScopedUser } from './helpers/users'

const MANAGER_FEATURES = ['product_configurator.models.view', 'product_configurator.models.manage', 'catalog.products.view']

type PublishedFixture = { modelId: string | null; versionId: string | null; productIds: string[]; priceKindId: string | null }

/** `adminToken` acts in the home organization without a selected organization; `modelToken` must act there too. */
async function publishModelFixture(
  request: APIRequestContext,
  adminToken: string,
  modelToken: string,
  fixture: PublishedFixture,
): Promise<string> {
  const suffix = uniqueSuffix()
  const partSku = `QA-PCFG-004-PART-${suffix}`
  const productId = await createUnitProductFixture(request, adminToken, { title: `QA PCFG 004 ${suffix}`, sku: `QA-PCFG-004-${suffix}` })
  fixture.productIds.push(productId)
  fixture.productIds.push(await createUnitProductFixture(request, adminToken, { title: `QA PCFG 004 part ${suffix}`, sku: partSku }))
  fixture.priceKindId = await createPriceKindFixture(request, adminToken)
  fixture.modelId = await createModelFixture(request, modelToken, {
    productId,
    priceKindId: fixture.priceKindId,
    draftDefinition: buildDefinition({ priceKindId: fixture.priceKindId, partSku }),
  })
  const draft = await readModel(request, modelToken, fixture.modelId)
  const published = await publishModel(request, modelToken, fixture.modelId, draft.updatedAt)
  expect(published.status(), 'publish of the scoping fixture').toBe(200)
  fixture.versionId = expectId((await readJsonSafe<{ modelVersionId?: string }>(published))?.modelVersionId, 'Publish should return a version id')
  return fixture.versionId
}

async function cleanupPublishedFixture(request: APIRequestContext, adminToken: string, fixture: PublishedFixture): Promise<void> {
  await deleteModelIfExists(request, adminToken, fixture.modelId)
  await deletePriceKindIfExists(request, adminToken, fixture.priceKindId)
  for (const id of fixture.productIds) await deleteCatalogProductIfExists(request, adminToken, id)
}

test.describe('TC-PCFG-004: organization and tenant scoping of models', () => {
  test('a model of another organization is invisible, and "all organizations" is rejected on custom routes', async ({ request }) => {
    test.setTimeout(120_000)
    const token = await getAuthToken(request, 'superadmin')
    const adminToken = await getAuthToken(request, 'admin')
    const { organizationId: homeOrganizationId, tenantId } = getTokenContext(token)
    expect(getTokenContext(adminToken).organizationId).toBe(homeOrganizationId)
    const suffix = uniqueSuffix()
    let otherOrganizationId: string | null = null
    let modelId: string | null = null
    const homePublished: PublishedFixture = { modelId: null, versionId: null, productIds: [], priceKindId: null }

    try {
      otherOrganizationId = await createOrganizationFixture(request, token, { name: `QA PCFG 004 ${suffix}`, tenantId })
      modelId = await createModelFixture(request, token, {
        productId: randomUUID(),
        priceKindId: randomUUID(),
        selectedOrgId: otherOrganizationId,
      })

      const ownRead = await apiRequestWithSelectedOrg(request, 'GET', `${MODELS_PATH}?id=${modelId}`, {
        token,
        selectedOrgId: otherOrganizationId,
      })
      expect(ownRead.status(), 'the owning organization reads its model').toBe(200)

      const fromHome = { token, selectedOrgId: homeOrganizationId }
      const crossRead = await apiRequestWithSelectedOrg(request, 'GET', `${MODELS_PATH}?id=${modelId}`, fromHome)
      expect(crossRead.status()).toBe(404)
      const crossList = await apiRequestWithSelectedOrg(request, 'GET', `${MODELS_PATH}?pageSize=100`, fromHome)
      expect(crossList.status()).toBe(200)
      const crossListBody = await readJsonSafe<{ items?: Array<{ id: string }> }>(crossList)
      expect(crossListBody?.items?.map((item) => item.id)).not.toContain(modelId)
      const crossVersions = await apiRequestWithSelectedOrg(request, 'GET', `${VERSIONS_PATH}?modelId=${modelId}`, fromHome)
      expect(crossVersions.status()).toBe(404)
      const crossValidate = await apiRequestWithSelectedOrg(request, 'POST', VALIDATE_PATH, { ...fromHome, data: { id: modelId } })
      expect(crossValidate.status()).toBe(404)
      const crossPublish = await apiRequestWithSelectedOrg(request, 'POST', PUBLISH_PATH, { ...fromHome, data: { id: modelId } })
      expect(crossPublish.status()).toBe(404)
      const crossUpdate = await apiRequestWithSelectedOrg(request, 'PUT', MODELS_PATH, { ...fromHome, data: { id: modelId, title: 'Hijack' } })
      expect(crossUpdate.status()).toBe(404)
      const crossDelete = await apiRequestWithSelectedOrg(request, 'DELETE', `${MODELS_PATH}?id=${modelId}`, fromHome)
      expect(crossDelete.status()).toBe(404)
      const stillOwned = await apiRequestWithSelectedOrg(request, 'GET', `${MODELS_PATH}?id=${modelId}`, {
        token,
        selectedOrgId: otherOrganizationId,
      })
      expect(stillOwned.status(), 'the model survives a delete from another organization').toBe(200)

      const homeVersionId = await publishModelFixture(request, adminToken, adminToken, homePublished)
      const ownVersion = await apiRequestWithSelectedOrg(request, 'GET', `${VERSIONS_PATH}?id=${homeVersionId}`, fromHome)
      expect(ownVersion.status(), 'the owning organization reads its published version').toBe(200)
      const crossVersion = await apiRequestWithSelectedOrg(request, 'GET', `${VERSIONS_PATH}?id=${homeVersionId}`, {
        token,
        selectedOrgId: otherOrganizationId,
      })
      expect(crossVersion.status(), 'a version of another organization by id').toBe(404)

      const allOrganizations = { token, selectedOrgId: ALL_ORGANIZATIONS }
      for (const [method, path, data] of [
        ['POST', VALIDATE_PATH, { id: modelId }],
        ['POST', PUBLISH_PATH, { id: modelId }],
        ['GET', `${CATALOG_ITEMS_PATH}?skus=ANY`, undefined],
        ['GET', `${VERSIONS_PATH}?modelId=${modelId}`, undefined],
      ] as const) {
        const response = await apiRequestWithSelectedOrg(request, method, path, { ...allOrganizations, data })
        expect(response.status(), `${method} ${path} with all organizations`).toBe(400)
        expect((await readJsonSafe<{ code?: string }>(response))?.code).toBe('organization_scope_required')
      }
    } finally {
      await deleteModelIfExists(request, token, modelId, otherOrganizationId ?? undefined)
      await cleanupPublishedFixture(request, adminToken, homePublished)
      await deleteOrganizationIfExists(request, token, otherOrganizationId)
    }
  })

  test('a model of another tenant is invisible to a manager of the home tenant, and the reverse', async ({ request }) => {
    test.setTimeout(120_000)
    const superadminToken = await getAuthToken(request, 'superadmin')
    const adminToken = await getAuthToken(request, 'admin')
    expect(getTokenContext(adminToken).organizationId).toBe(getTokenContext(superadminToken).organizationId)
    const suffix = uniqueSuffix()
    let foreignTenantId: string | null = null
    let foreignOrganizationId: string | null = null
    let foreignAdmin: ScopedUser | null = null
    let homeManager: ScopedUser | null = null
    let foreignModelId: string | null = null
    let homeModelId: string | null = null
    const homePublished: PublishedFixture = { modelId: null, versionId: null, productIds: [], priceKindId: null }

    try {
      const tenantResponse = await apiRequest(request, 'POST', '/api/directory/tenants', {
        token: superadminToken,
        data: { name: `QA PCFG 004 tenant ${suffix}` },
      })
      expect(tenantResponse.status(), 'POST /api/directory/tenants should return 201').toBe(201)
      foreignTenantId = expectId((await readJsonSafe<{ id?: string }>(tenantResponse))?.id, 'Tenant create should return an id')
      foreignOrganizationId = await createOrganizationFixture(request, superadminToken, {
        name: `QA PCFG 004 foreign ${suffix}`,
        tenantId: foreignTenantId,
      })
      foreignAdmin = await createUserWithFeatures(request, superadminToken, 'foreign-admin', MANAGER_FEATURES, {
        tenantId: foreignTenantId,
        organizationId: foreignOrganizationId,
      })
      homeManager = await createUserWithFeatures(request, superadminToken, 'home-manager', MANAGER_FEATURES)

      foreignModelId = await createModelFixture(request, foreignAdmin.token, { productId: randomUUID(), priceKindId: randomUUID() })
      homeModelId = await createModelFixture(request, homeManager.token, { productId: randomUUID(), priceKindId: randomUUID() })

      const asHome = { token: homeManager.token }
      const homeRead = await apiRequest(request, 'GET', `${MODELS_PATH}?id=${foreignModelId}`, asHome)
      expect(homeRead.status(), 'detail of a foreign-tenant model').toBe(404)
      const homeList = await apiRequest(request, 'GET', `${MODELS_PATH}?pageSize=100`, asHome)
      expect(homeList.status(), 'list of the home tenant').toBe(200)
      const homeListBody = await readJsonSafe<{ items?: Array<{ id: string }> }>(homeList)
      expect(homeListBody?.items?.map((item) => item.id), 'list of the home tenant').not.toContain(foreignModelId)
      const scopeOverride = new URLSearchParams({
        'filter[conditions][0][field]': 'tenant_id',
        'filter[conditions][0][op]': 'is_not',
        'filter[conditions][0][value]': getTokenContext(homeManager.token).tenantId,
        'filter[conditions][1][field]': 'organization_id',
        'filter[conditions][1][op]': 'is_not_empty',
      }).toString()
      const overrideList = await apiRequest(request, 'GET', `${MODELS_PATH}?pageSize=100&${scopeOverride}`, asHome)
      expect(overrideList.status()).toBe(200)
      const overrideListBody = await readJsonSafe<{ items?: Array<{ id: string }> }>(overrideList)
      expect(overrideListBody?.items?.some((item) => item.id === foreignModelId), 'advanced filters on the scope columns').toBe(false)
      const overrideRead = await apiRequest(request, 'GET', `${MODELS_PATH}?id=${foreignModelId}&${scopeOverride}`, asHome)
      expect(overrideRead.status(), 'detail of a foreign-tenant model through advanced filters').toBe(404)

      for (const [method, path, data] of [
        ['GET', `${VERSIONS_PATH}?modelId=${foreignModelId}`, undefined],
        ['POST', VALIDATE_PATH, { id: foreignModelId }],
        ['POST', PUBLISH_PATH, { id: foreignModelId }],
        ['PUT', MODELS_PATH, { id: foreignModelId, title: 'Hijack' }],
        ['DELETE', `${MODELS_PATH}?id=${foreignModelId}`, undefined],
      ] as const) {
        const response = await apiRequest(request, method, path, { ...asHome, data })
        expect(response.status(), `${method} ${path} on a foreign-tenant model`).toBe(404)
      }

      const foreignRead = await apiRequest(request, 'GET', `${MODELS_PATH}?id=${homeModelId}`, { token: foreignAdmin.token })
      expect(foreignRead.status(), 'the foreign tenant cannot read a home-tenant model').toBe(404)
      const foreignValidate = await apiRequest(request, 'POST', VALIDATE_PATH, { token: foreignAdmin.token, data: { id: homeModelId } })
      expect(foreignValidate.status()).toBe(404)

      const homeVersionId = await publishModelFixture(request, adminToken, homeManager.token, homePublished)
      const homeVersion = await apiRequest(request, 'GET', `${VERSIONS_PATH}?id=${homeVersionId}`, asHome)
      expect(homeVersion.status(), 'the home tenant reads its published version').toBe(200)
      const foreignVersion = await apiRequest(request, 'GET', `${VERSIONS_PATH}?id=${homeVersionId}`, { token: foreignAdmin.token })
      expect(foreignVersion.status(), 'the foreign tenant cannot read a home-tenant version by id').toBe(404)

      const ownerRead = await apiRequest(request, 'GET', `${MODELS_PATH}?id=${foreignModelId}`, { token: foreignAdmin.token })
      const ownerBody = await readJsonSafe<{ items?: Array<{ id: string; title: string }> }>(ownerRead)
      expect(ownerBody?.items?.[0], 'the foreign model is unchanged and not deleted').toMatchObject({ id: foreignModelId, title: 'QA configurator model' })

      const superadminInForeignTenant = await apiRequest(request, 'POST', VALIDATE_PATH, {
        token: superadminToken,
        headers: { Cookie: `om_selected_tenant=${foreignTenantId}; om_selected_org=${foreignOrganizationId}` },
        data: { id: foreignModelId },
      })
      expect(superadminInForeignTenant.status(), 'a superadmin acting in the foreign tenant reaches its model on a custom route').toBe(200)
    } finally {
      await deleteModelIfExists(request, foreignAdmin?.token ?? null, foreignModelId)
      await deleteModelIfExists(request, homeManager?.token ?? null, homeModelId)
      await cleanupPublishedFixture(request, adminToken, homePublished)
      await deleteScopedUser(request, superadminToken, foreignAdmin)
      await deleteScopedUser(request, superadminToken, homeManager)
      await deleteOrganizationIfExists(request, superadminToken, foreignOrganizationId)
      await deleteGeneralEntityIfExists(request, superadminToken, '/api/directory/tenants', foreignTenantId)
    }
  })
})
