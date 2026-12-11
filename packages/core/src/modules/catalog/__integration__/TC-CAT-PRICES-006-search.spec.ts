import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { createVariantFixture } from '@open-mercato/core/helpers/integration/catalogFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  cleanupOmnibusTenantActor,
  cleanupSecondOrganizationActor,
  createOmnibusProductFixture,
  createOmnibusTenantActor,
  createPriceFixture,
  createPriceKindFixture,
  createSecondOrganizationActor,
  deleteEntityIfExists,
  uniqueStamp,
  type OmnibusTenantActor,
} from './omnibusHelpers'

const pricesPath = '/api/catalog/prices'
const features = ['catalog.products.view', 'catalog.products.manage', 'catalog.pricing.manage', 'catalog.settings.manage', 'catalog.variants.manage']

async function readPrices(request: APIRequestContext, token: string, search: string, filters: Record<string, string> = {}) {
  const params = new URLSearchParams({ pageSize: '1', search, ...filters })
  const response = await apiRequest(request, 'GET', `${pricesPath}?${params}`, { token })
  expect(response.status(), await response.text()).toBe(200)
  const payload = await readJsonSafe<{ items: { id: string; product_id: string }[]; total: number }>(response)
  expect(payload).not.toBeNull()
  return payload
}

test('counts and paginates all 501 product matches before applying the page limit', async ({ request }) => {
  const superadminToken = await getAuthToken(request, 'superadmin')
  const stamp = uniqueStamp()
  let actor: OmnibusTenantActor | null = null
  let priceKindId: string | null = null
  let productIds: string[] = []
  try {
    actor = await createOmnibusTenantActor(request, superadminToken, stamp, features)
    priceKindId = await createPriceKindFixture(request, actor.token, { stamp, suffix: 'bulk' })
    const { organizationId, tenantId } = actor
    // A single statement makes the 501-row boundary affordable in every CI shard.
    productIds = await withClient(async (client) => {
      const result = await client.query<{ product_id: string }>(
        `with products as (
           insert into catalog_products (organization_id, tenant_id, title, created_at, updated_at)
           select $1, $2, $3 || ' ' || seq, now(), now()
           from generate_series(1, 501) as seq
           returning id
         )
         insert into catalog_product_variant_prices
           (product_id, price_kind_id, organization_id, tenant_id, currency_code, unit_price_net, created_at, updated_at)
         select id, $4, $1, $2, 'EUR', 10, now(), now() from products
         returning product_id`,
        [organizationId, tenantId, `Bulk search ${stamp}`, priceKindId],
      )
      return result.rows.map((row) => row.product_id)
    })

    const lastPage = await readPrices(request, actor.token, `Bulk search ${stamp}`, { page: '501' })
    expect(lastPage?.total).toBe(501)
    expect(lastPage?.items).toHaveLength(1)

    const productId = productIds[500]
    const filtered = await readPrices(request, actor.token, `Bulk search ${stamp}`, { productId })
    expect(filtered?.total).toBe(1)
    expect(filtered?.items).toEqual([expect.objectContaining({ product_id: productId })])
  } finally {
    if (productIds.length > 0) {
      await withClient(async (client) => {
        await client.query('delete from catalog_product_variant_prices where product_id = any($1::uuid[])', [productIds])
        await client.query('delete from catalog_products where id = any($1::uuid[])', [productIds])
      })
    }
    await deleteEntityIfExists(request, actor?.token ?? null, '/api/catalog/price-kinds', priceKindId)
    await cleanupOmnibusTenantActor(request, superadminToken, actor)
  }
})

test('matches products and tenant-wide price kinds while isolating organizations and tenants', async ({ request }) => {
  const superadminToken = await getAuthToken(request, 'superadmin')
  const stamp = uniqueStamp()
  const tenants: OmnibusTenantActor[] = []
  const fixtures: { token: string; path: string; id: string }[] = []
  let secondOrg: Awaited<ReturnType<typeof createSecondOrganizationActor>> | null = null
  try {
    const home = await createOmnibusTenantActor(request, superadminToken, stamp, features)
    tenants.push(home)
    const foreign = await createOmnibusTenantActor(request, superadminToken, `${stamp}-foreign`, features)
    tenants.push(foreign)
    secondOrg = await createSecondOrganizationActor(request, superadminToken, home, stamp, features)
    const priceKinds = new Map<string, string>()
    for (const actor of tenants) {
      const id = await createPriceKindFixture(request, actor.token, { stamp, suffix: 'scope' })
      priceKinds.set(actor.tenantId, id)
      fixtures.push({ token: actor.token, path: '/api/catalog/price-kinds', id })
    }

    const scopedActors = [
      { token: home.token, tenantId: home.tenantId },
      { token: secondOrg.token, tenantId: home.tenantId },
      { token: foreign.token, tenantId: foreign.tenantId },
    ]
    const prices: { token: string; id: string; productId: string }[] = []
    for (const [index, actor] of scopedActors.entries()) {
      const productId = await createOmnibusProductFixture(request, actor.token, `${stamp}-product-${index}`)
      fixtures.push({ token: actor.token, path: '/api/catalog/products', id: productId })
      const priceKindId = priceKinds.get(actor.tenantId)
      if (!priceKindId) throw new Error('[internal] Missing price kind fixture')
      const id = await createPriceFixture(request, actor.token, {
        productId, priceKindId, unitPriceNet: 10, unitPriceGross: 12.3,
      })
      prices.push({ token: actor.token, id, productId })
      fixtures.push({ token: actor.token, path: pricesPath, id })
    }

    for (const { token, id } of prices) {
      for (const term of [`Product ${stamp}`, `scope ${stamp}`]) {
        const page = await readPrices(request, token, term)
        expect(page?.total).toBe(1)
        expect(page?.items).toEqual([expect.objectContaining({ id })])
      }
    }
    const [homePrice, otherOrgPrice, foreignTenantPrice] = prices
    // A home price with a foreign reference must not match the linked product's title.
    const setHomeProduct = (productId: string) => withClient((client) => client.query(
      'update catalog_product_variant_prices set product_id = $1 where id = $2 and tenant_id = $3',
      [productId, homePrice.id, home.tenantId],
    ))
    try {
      for (const [index, foreignPrice] of [otherOrgPrice, foreignTenantPrice].entries()) {
        await setHomeProduct(foreignPrice.productId)
        const foreignTerm = `Product ${stamp}-product-${index + 1}`
        const empty = await readPrices(request, home.token, foreignTerm)
        expect(empty).toMatchObject({ total: 0, items: [] })
      }
    } finally {
      await setHomeProduct(homePrice.productId)
    }

    const variantName = `QA Variant ${stamp}\\literal`
    const variantId = await createVariantFixture(request, home.token, {
      productId: homePrice.productId, name: variantName, sku: `QA-PRICE-VARIANT-${stamp}`,
    })
    fixtures.splice(fixtures.findIndex((fixture) => fixture.id === homePrice.id), 0, {
      token: home.token, path: '/api/catalog/variants', id: variantId,
    })
    // Exercise the product-through-variant join with a price lacking a direct product link.
    await withClient((client) => client.query(
      'update catalog_product_variant_prices set product_id = null, variant_id = $1 where id = $2 and tenant_id = $3',
      [variantId, homePrice.id, home.tenantId],
    ))
    for (const term of [`Product ${stamp}-product-0`, variantName, 'EUR']) {
      const page = await readPrices(request, home.token, term)
      expect(page?.total).toBe(1)
      expect(page?.items).toEqual([expect.objectContaining({ id: homePrice.id })])
    }
  } finally {
    for (const { token, path, id } of fixtures.reverse()) {
      await deleteEntityIfExists(request, token, path, id)
    }
    await cleanupSecondOrganizationActor(request, superadminToken, secondOrg)
    for (const actor of tenants.reverse()) {
      await cleanupOmnibusTenantActor(request, superadminToken, actor)
    }
  }
})
