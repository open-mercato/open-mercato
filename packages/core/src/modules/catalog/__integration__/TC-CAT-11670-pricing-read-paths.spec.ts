import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import {
  apiRequest,
  getAuthToken,
  retryApiKeyVerification,
  withCredentialIsolatedRequest,
} from '@open-mercato/core/helpers/integration/api'
import {
  apiRequestWithSelectedOrg,
  createOrganizationFixture,
  deleteOrganizationIfExists,
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { createProductFixture, createVariantFixture, deleteCatalogProductIfExists } from '@open-mercato/core/helpers/integration/catalogFixtures'
import { deleteGeneralEntityIfExists, expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = { dependsOnModules: ['ai_assistant', 'sales'] }

const AMOUNT = '123.45'

test('TC-CAT-11670: offers and executed AI tools enforce pricing visibility independently of product access', async ({ request }) => {
  const adminToken = await getAuthToken(request, 'admin')
  const scope = getTokenContext(adminToken)
  const stamp = randomUUID()
  const password = `Qa!${randomUUID()}8a`
  const roleIds: string[] = []
  const userIds: string[] = []
  let productId: string | null = null
  let priceKindId: string | null = null
  let priceId: string | null = null
  let offerId: string | null = null
  let channelId: string | null = null

  const createRecord = async (path: string, data: Record<string, unknown>) => {
    const response = await apiRequest(request, 'POST', path, { token: adminToken, data })
    expect(response.status(), `create ${path}`).toBe(201)
    return expectId((await readJsonSafe<{ id?: string }>(response))?.id, path)
  }

  try {
    productId = await createProductFixture(request, adminToken, { title: `Pricing reads ${stamp}`, sku: `PR-${stamp}` })
    const variantId = await createVariantFixture(request, adminToken, { productId, name: `Variant ${stamp}`, sku: `PRV-${stamp}`, isDefault: true })
    priceKindId = await createRecord('/api/catalog/price-kinds', { code: `read-${stamp}`, title: `Pricing kind ${stamp}`, displayMode: 'excluding-tax', currencyCode: 'EUR', isPromotion: false })
    channelId = await createRecord('/api/sales/channels', { name: `Pricing channel ${stamp}`, code: `read-${stamp}` })
    offerId = await createRecord('/api/catalog/offers', { productId, channelId, title: `Pricing offer ${stamp}` })
    priceId = await createRecord('/api/catalog/prices', { productId, variantId, priceKindId, currencyCode: 'EUR', unitPriceNet: AMOUNT, minQuantity: 1 })

    const actors = [
      { name: 'product-only', features: [], seesPrices: false, listsPrices: false },
      { name: 'pricing-view', features: ['catalog.pricing.view'], seesPrices: true, listsPrices: true },
      { name: 'legacy-manage', features: ['catalog.pricing.manage'], seesPrices: true, listsPrices: false },
      { name: 'variant-only', features: ['catalog.variants.manage'], seesPrices: false, listsPrices: false },
    ]
    for (const actor of actors) {
      const name = `pricing-${actor.name}-${stamp}`
      const roleId = await createRoleFixture(request, adminToken, { name, tenantId: scope.tenantId })
      roleIds.push(roleId)
      await setRoleAclFeatures(request, adminToken, {
        roleId,
        features: ['catalog.products.view', 'sales.channels.manage', 'ai_assistant.view', ...actor.features],
        organizations: [scope.organizationId],
      })
      const email = `${name}@example.com`
      userIds.push(await createUserFixture(request, adminToken, { email, password, organizationId: scope.organizationId, roles: [name] }))
      const token = await getAuthToken(request, email, password)

      const offers = await apiRequest(request, 'GET', `/api/catalog/offers?id=${offerId}`, { token })
      expect(offers.status(), actor.name).toBe(200)
      const offer = (await readJsonSafe<{ items?: Array<Record<string, unknown>> }>(offers))?.items?.find((item) => item.id === offerId)
      expect(offer, actor.name).toBeTruthy()
      if (actor.seesPrices) {
        expect(JSON.stringify(offer?.productDefaultPrices), actor.name).toContain(AMOUNT)
      } else {
        expect(offer, actor.name).toMatchObject({ prices: [], productChannelPrice: null, productDefaultPrices: [] })
        expect(JSON.stringify(offer), actor.name).not.toContain(AMOUNT)
      }

      const kinds = await apiRequest(request, 'GET', '/api/catalog/price-kinds?pageSize=100', { token })
      expect(kinds.status(), `${actor.name} retains metadata access`).toBe(200)
      expect((await readJsonSafe<{ items?: Array<{ id?: string }> }>(kinds))?.items?.some((item) => item.id === priceKindId)).toBe(true)

      const tools = [
        { toolName: 'catalog.get_product', args: { productId, includeRelated: true } },
        { toolName: 'catalog.get_product_bundle', args: { productId } },
        { toolName: 'catalog.list_selected_products', args: { productIds: [productId] } },
        { toolName: 'catalog.list_offers', args: { productId } },
      ]
      for (const tool of tools) {
        const response = await apiRequest(request, 'POST', '/api/ai_assistant/tools/execute', { token, data: tool })
        expect(response.status(), `${actor.name}: ${tool.toolName}`).toBe(200)
        const text = await response.text()
        expect(text, `${actor.name}: ${tool.toolName} keeps product metadata`).toContain(productId)
        if (actor.seesPrices && tool.toolName !== 'catalog.list_offers') expect(text, `${actor.name}: ${tool.toolName}`).toContain(AMOUNT)
        else expect(text, `${actor.name}: ${tool.toolName}`).not.toContain(AMOUNT)
      }

      const prices = await apiRequest(request, 'POST', '/api/ai_assistant/tools/execute', { token, data: { toolName: 'catalog.list_prices', args: { productId } } })
      if (actor.listsPrices) {
        expect(prices.status()).toBe(200)
        expect(await prices.text()).toContain(AMOUNT)
      } else {
        expect(prices.status(), `${actor.name} cannot invoke pricing-view-only tool`).toBe(403)
      }

      const ordinarySearch = await apiRequest(request, 'POST', '/api/ai_assistant/tools/execute', { token, data: { toolName: 'catalog.search_products', args: { limit: 100 } } })
      expect(ordinarySearch.status()).toBe(200)
      expect(await ordinarySearch.text(), `${actor.name} keeps ordinary product search`).toContain(productId)
      const filteredSearch = await apiRequest(request, 'POST', '/api/ai_assistant/tools/execute', { token, data: { toolName: 'catalog.search_products', args: { priceMin: 1, limit: 100 } } })
      expect(filteredSearch.status()).toBe(200)
      const filteredText = await filteredSearch.text()
      if (actor.seesPrices) expect(filteredText).toContain(productId)
      else expect(filteredText).not.toContain(productId)
    }
  } finally {
    await deleteGeneralEntityIfExists(request, adminToken, '/api/catalog/prices', priceId)
    await deleteGeneralEntityIfExists(request, adminToken, '/api/catalog/offers', offerId)
    await deleteCatalogProductIfExists(request, adminToken, productId)
    await deleteGeneralEntityIfExists(request, adminToken, '/api/catalog/price-kinds', priceKindId)
    await deleteGeneralEntityIfExists(request, adminToken, '/api/sales/channels', channelId)
    for (const userId of userIds) await deleteUserIfExists(request, adminToken, userId)
    for (const roleId of roleIds) await deleteRoleIfExists(request, adminToken, roleId)
  }
})

test('TC-CAT-11670: mixed-organization reads expose prices only from the organization granting pricing-view', async ({ request }) => {
  const adminToken = await getAuthToken(request, 'superadmin')
  const scope = getTokenContext(adminToken)
  const stamp = randomUUID()
  const password = `Qa!${randomUUID()}8a`
  const roleIds: string[] = []
  const organizationIds: string[] = []
  const records: Array<{ organizationId: string; path: string; id: string }> = []
  const productIds: string[] = []
  let userId: string | null = null
  let apiKeyId: string | null = null

  try {
    for (const suffix of ['hidden', 'visible']) {
      const organizationId = await createOrganizationFixture(request, adminToken, { tenantId: scope.tenantId, name: `Pricing ${suffix} ${stamp}` })
      organizationIds.push(organizationId)
      const createRecord = async (path: string, data: Record<string, unknown>) => {
        const response = await apiRequestWithSelectedOrg(request, 'POST', path, { token: adminToken, selectedOrgId: organizationId, data })
        expect(response.status(), `create ${suffix} ${path}`).toBe(201)
        const id = expectId((await readJsonSafe<{ id?: string }>(response))?.id, path)
        records.push({ organizationId, path, id })
        return id
      }
      const productId = await createRecord('/api/catalog/products', { title: `Pricing ${stamp} ${suffix}`, sku: `MIX-${suffix}-${stamp}` })
      productIds.push(productId)
      const priceKindId = await createRecord('/api/catalog/price-kinds', { code: `mix-${suffix}-${stamp}`, title: `Kind ${suffix} ${stamp}`, displayMode: 'excluding-tax', currencyCode: 'EUR' })
      const channelId = await createRecord('/api/sales/channels', { name: `Channel ${suffix} ${stamp}`, code: `mix-${suffix}-${stamp}` })
      await createRecord('/api/catalog/offers', { title: `Pricing ${stamp} ${suffix}`, productId, channelId })
      await createRecord('/api/catalog/prices', { productId, priceKindId, currencyCode: 'EUR', unitPriceNet: AMOUNT, minQuantity: 1 })
    }

    const baseRoleName = `pricing-base-${stamp}`
    const baseRoleId = await createRoleFixture(request, adminToken, { name: baseRoleName, tenantId: scope.tenantId })
    roleIds.push(baseRoleId)
    await setRoleAclFeatures(request, adminToken, { roleId: baseRoleId, features: ['catalog.products.view', 'sales.channels.manage', 'ai_assistant.view'], organizations: null })
    const priceRoleName = `pricing-visible-${stamp}`
    const priceRoleId = await createRoleFixture(request, adminToken, { name: priceRoleName, tenantId: scope.tenantId })
    roleIds.push(priceRoleId)
    await setRoleAclFeatures(request, adminToken, { roleId: priceRoleId, features: ['catalog.pricing.view'], organizations: [organizationIds[1]] })
    const email = `pricing-mixed-${stamp}@example.com`
    userId = await createUserFixture(request, adminToken, { email, password, organizationId: organizationIds[0], roles: [baseRoleName, priceRoleName] })
    const token = await getAuthToken(request, email, password)
    const headers = { Cookie: 'om_selected_org=__all__' }

    const products = await apiRequest(request, 'GET', `/api/catalog/products?search=${stamp}&pageSize=100`, { token, headers })
    expect(products.status()).toBe(200)
    const productItems = (await readJsonSafe<{ items?: Array<Record<string, unknown>> }>(products))?.items ?? []
    expect(productItems.find((item) => item.id === productIds[0])).toMatchObject({ pricing: null })
    expect(productItems.find((item) => item.id === productIds[0])?.omnibus).toBeUndefined()
    expect(productItems.find((item) => item.id === productIds[1])?.pricing).toBeTruthy()

    const offers = await apiRequest(request, 'GET', `/api/catalog/offers?search=${stamp}&pageSize=100`, { token, headers })
    expect(offers.status()).toBe(200)
    const offerItems = (await readJsonSafe<{ items?: Array<Record<string, unknown>> }>(offers))?.items ?? []
    const hiddenOffer = offerItems.find((item) => (item.productId ?? item.product_id) === productIds[0])
    const visibleOffer = offerItems.find((item) => (item.productId ?? item.product_id) === productIds[1])
    expect(hiddenOffer).toMatchObject({ prices: [], productChannelPrice: null, productDefaultPrices: [] })
    expect(JSON.stringify(visibleOffer?.productDefaultPrices)).toContain(AMOUNT)

    const keyResponse = await apiRequest(request, 'POST', '/api/api_keys/keys', {
      token: adminToken,
      data: { name: `pricing-mixed-key-${stamp}`, roles: [baseRoleId, priceRoleId], organizationId: null },
    })
    expect(keyResponse.ok(), `create tenant-scoped API key failed: ${keyResponse.status()}`).toBeTruthy()
    const createdKey = await readJsonSafe<{ id?: string; secret?: string }>(keyResponse)
    apiKeyId = expectId(createdKey?.id, 'mixed-org api key id')
    expect(typeof createdKey?.secret === 'string' && createdKey.secret.length > 0).toBe(true)

    await withCredentialIsolatedRequest(async (isolatedRequest) => {
      for (const [index, productId] of productIds.entries()) {
        const tool = await retryApiKeyVerification(() =>
          isolatedRequest.fetch('/api/ai_assistant/tools/execute', {
            method: 'POST',
            headers: { 'x-api-key': createdKey!.secret!, 'Content-Type': 'application/json' },
            data: JSON.stringify({ toolName: 'catalog.get_product', args: { productId, includeRelated: true } }),
          }),
        )
        expect(tool.status()).toBe(200)
        const text = await tool.text()
        expect(text).toContain('"found":true')
        expect(text).toContain(productId)
        if (index === 0) expect(text).not.toContain(AMOUNT)
        else expect(text).toContain(AMOUNT)
      }
    })

    const selectedProduct = await apiRequestWithSelectedOrg(request, 'GET', `/api/catalog/products?id=${productIds[1]}`, { token, selectedOrgId: organizationIds[1] })
    expect(selectedProduct.status(), 'non-superadmin selects a pricing-enabled organization other than home').toBe(200)
    expect((await readJsonSafe<{ items?: Array<Record<string, unknown>> }>(selectedProduct))?.items?.find((item) => item.id === productIds[1])?.pricing).toBeTruthy()
  } finally {
    if (apiKeyId) {
      await apiRequest(request, 'DELETE', `/api/api_keys/keys?id=${encodeURIComponent(apiKeyId)}`, { token: adminToken }).catch(() => undefined)
    }
    if (userId) await deleteUserIfExists(request, adminToken, userId)
    for (const roleId of roleIds) await deleteRoleIfExists(request, adminToken, roleId)
    for (const record of [...records].reverse()) {
      const response = await apiRequestWithSelectedOrg(request, 'DELETE', record.path, { token: adminToken, selectedOrgId: record.organizationId, data: { id: record.id } })
      expect([200, 404]).toContain(response.status())
    }
    for (const organizationId of organizationIds) await deleteOrganizationIfExists(request, adminToken, organizationId)
  }
})
