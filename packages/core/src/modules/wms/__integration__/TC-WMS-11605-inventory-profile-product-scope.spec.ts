import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequestWithSelectedOrg } from '@open-mercato/core/helpers/integration/authFixtures'
import { createProductFixture, deleteCatalogProductIfExists } from '@open-mercato/core/helpers/integration/catalogFixtures'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createMultiOrgAdmin } from '@open-mercato/core/helpers/integration/scopedActorFixtures'

export const integrationMeta = {
  dependsOnModules: ['auth', 'catalog', 'directory', 'wms'],
}

test('TC-WMS-11605 requires the product to exist within the selected inventory profile organization', async ({ request }) => {
  const actor = await createMultiOrgAdmin(request, {
    label: 'wms-inventory-profile',
    features: ['catalog.products.view', 'catalog.products.manage', 'wms.view', 'wms.manage_inventory'],
  })
  const selectedOrgId = expectId(actor.otherOrgId, 'Missing selected organization')
  const selectedRequest = (method: string, path: string, data?: Record<string, unknown>) =>
    apiRequestWithSelectedOrg(request, method, path, { token: actor.token, selectedOrgId, data })
  const suffix = randomUUID().slice(0, 8)
  const profilesEndpoint = '/api/wms/inventory-profiles'
  let homeProductId: string | null = null
  let selectedProductId: string | null = null
  let profileId: string | null = null

  try {
    homeProductId = await createProductFixture(request, actor.token, {
      title: `Home catalog product ${suffix}`,
      sku: `WMS11605-H-${suffix}`,
    })
    const selectedProduct = await selectedRequest('POST', '/api/catalog/products', {
      title: `Selected catalog product ${suffix}`,
      sku: `WMS11605-S-${suffix}`,
      description: 'A catalog product in the active organization for inventory profiles.',
    })
    await expect(selectedProduct).toBeOK()
    selectedProductId = expectId((await readJsonSafe<{ id?: string }>(selectedProduct))?.id, 'Missing selected product')

    const profileDefaults = { defaultUom: 'pc', defaultStrategy: 'fifo' }
    const foreignCreate = await selectedRequest('POST', profilesEndpoint, { ...profileDefaults, catalogProductId: homeProductId })
    expect(foreignCreate.status()).toBe(422)
    expect(await readJsonSafe(foreignCreate)).toMatchObject({ fieldErrors: { catalogProductId: expect.any(String) } })

    const validCreate = await selectedRequest('POST', profilesEndpoint, { ...profileDefaults, catalogProductId: selectedProductId })
    expect(validCreate.status()).toBe(201)
    profileId = expectId((await readJsonSafe<{ id?: string }>(validCreate))?.id, 'Missing inventory profile')

    const foreignUpdate = await selectedRequest('PUT', profilesEndpoint, { id: profileId, catalogProductId: homeProductId })
    expect(foreignUpdate.status()).toBe(422)
    expect(await readJsonSafe(foreignUpdate)).toMatchObject({ fieldErrors: { catalogProductId: expect.any(String) } })

    const profiles = await selectedRequest('GET', `${profilesEndpoint}?ids=${profileId}`)
    await expect(profiles).toBeOK()
    expect(await readJsonSafe(profiles)).toMatchObject({
      items: [{ id: profileId, catalog_product_id: selectedProductId }],
    })
  } finally {
    try {
      if (profileId) await selectedRequest('DELETE', `${profilesEndpoint}?id=${profileId}`)
      if (selectedProductId) await selectedRequest('DELETE', `/api/catalog/products?id=${selectedProductId}`)
      await deleteCatalogProductIfExists(request, actor.token, homeProductId)
    } finally {
      await actor.cleanup()
    }
  }
})
