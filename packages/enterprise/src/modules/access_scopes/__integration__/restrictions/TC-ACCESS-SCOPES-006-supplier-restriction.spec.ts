import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest } from '@open-mercato/core/helpers/integration/api'
import { createProductFixture, deleteCatalogProductIfExists } from '@open-mercato/core/helpers/integration/catalogFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { AccessScopeFixtures } from '../helpers/accessScopes'

/**
 * TC-ACCESS-SCOPES-006: a purchaser restricted to one supplier.
 *
 * Spec: .ai/specs/enterprise/2026-11-20-enterprise-access-scopes.md (Phase 4 integration tests).
 * Catalog products have no supplier column, so the test-only `access_scope_fixtures` module adds
 * an extension table and binds `catalog:catalog_product` to the `fixture_supplier` dimension
 * through `via`. Products have no detail route; the product page reads the list route by id.
 *
 * Requires the app and the Playwright process to run with OM_ENABLE_ENTERPRISE_MODULES=true,
 * OM_ENABLE_ENTERPRISE_MODULES_ACCESS_SCOPES=true and OM_ENABLE_TEST_ACCESS_SCOPES_FIXTURE=1
 * (folder meta.ts files). The supplier rows are written through DATABASE_URL.
 */

const SEARCH_POLL_TIMEOUT_MS = 30_000

type ProductList = { items?: Array<{ id?: string }> }
type SearchBody = { results?: Array<{ recordId?: string }> }
type ToolBody = { success?: boolean; result?: { found?: boolean; items?: Array<{ id?: string }> } }

async function productIds(request: APIRequestContext, token: string, query: Record<string, string>): Promise<string[]> {
  const params = new URLSearchParams({ pageSize: '100', ...query })
  const response = await apiRequest(request, 'GET', `/api/catalog/products?${params}`, { token })
  expect(response.status(), `GET /api/catalog/products?${params}`).toBe(200)
  const body = await readJsonSafe<ProductList>(response)
  return (body?.items ?? []).map((item) => String(item.id ?? '')).filter((id) => id.length > 0).sort()
}

async function searchProductIds(request: APIRequestContext, token: string, query: string): Promise<string[] | null> {
  const params = new URLSearchParams({ q: query, limit: '50', entityTypes: 'catalog:catalog_product', strategies: 'tokens' })
  const response = await apiRequest(request, 'GET', `/api/search/search?${params}`, { token })
  if (response.status() !== 200) return null
  const body = await readJsonSafe<SearchBody>(response)
  return (body?.results ?? []).map((result) => String(result.recordId ?? '')).filter((id) => id.length > 0)
}

async function runTool(request: APIRequestContext, token: string, toolName: string, args: Record<string, unknown>): Promise<ToolBody> {
  const response = await apiRequest(request, 'POST', '/api/ai_assistant/tools/execute', { token, data: { toolName, args } })
  const body = await readJsonSafe<ToolBody>(response)
  expect(response.status(), `${toolName}: ${JSON.stringify(body)}`).toBe(200)
  return body ?? {}
}

test.describe('TC-ACCESS-SCOPES-006: supplier restriction on products', () => {
  test('purchaser sees only own suppliers in list, export, search, detail and AI tools', async ({ request }) => {
    test.setTimeout(180_000)
    const fixtures = await AccessScopeFixtures.create(request)
    const products: string[] = []
    try {
      const word = `Qasupplier${fixtures.marker}`
      const north = await createProductFixture(request, fixtures.adminToken, { title: `${word} north`, sku: `QA-NORTH-${fixtures.marker}` })
      products.push(north)
      const south = await createProductFixture(request, fixtures.adminToken, { title: `${word} south`, sku: `QA-SOUTH-${fixtures.marker}` })
      products.push(south)
      const unassigned = await createProductFixture(request, fixtures.adminToken, { title: `${word} unassigned`, sku: `QA-NONE-${fixtures.marker}` })
      products.push(unassigned)
      const ours = [north, south, unassigned]
      await withClient(async (client) => {
        for (const [productId, supplier] of [[north, 'north_supply'], [south, 'south_supply']] as const) {
          await client.query(
            `insert into access_scope_fixture_product_suppliers (tenant_id, organization_id, product_id, supplier_code, created_at, updated_at)
             values ($1, $2, $3, $4, now(), now())`,
            [fixtures.tenantId, fixtures.homeOrganizationId, productId, supplier],
          )
        }
      })

      const roleId = await fixtures.role('purchaser', ['catalog.products.view', 'search.view', 'ai_assistant.view'], [fixtures.homeOrganizationId])
      const purchaser = await fixtures.user('purchaser', [roleId])
      const token = purchaser.token

      expect(await productIds(request, token, { ids: ours.join(',') }), 'without a grant the purchaser sees every product')
        .toEqual([...ours].sort())

      const assignmentId = await fixtures.assignmentId(purchaser.id, roleId)
      await fixtures.grant({
        subjectKind: 'role_assignment',
        subjectId: assignmentId,
        featurePatterns: null,
        organizationIds: null,
        restrictions: { fixture_supplier: ['north_supply'] },
      })

      expect(await productIds(request, token, { ids: ours.join(',') }), 'list shows only the own supplier').toEqual([north])
      expect(await productIds(request, fixtures.adminToken, { ids: ours.join(',') }), 'the administrator is unaffected')
        .toEqual([...ours].sort())
      expect(await productIds(request, token, { id: south }), 'detail of another supplier is not found').toEqual([])
      expect(await productIds(request, token, { id: north })).toEqual([north])

      const exportResponse = await apiRequest(request, 'GET', '/api/catalog/products?format=json&exportScope=full', { token })
      expect(exportResponse.status()).toBe(200)
      const exported = await exportResponse.text()
      expect(exported).toContain(north)
      expect(exported).not.toContain(south)
      expect(exported).not.toContain(unassigned)

      await expect.poll(async () => {
        const ids = await searchProductIds(request, fixtures.adminToken, word)
        return ids !== null && ours.every((id) => ids.includes(id))
      }, { message: 'administrator search indexes all three products', timeout: SEARCH_POLL_TIMEOUT_MS }).toBe(true)
      const searched = await searchProductIds(request, token, word)
      expect(searched).not.toBeNull()
      expect(searched).toContain(north)
      expect(searched).not.toContain(south)
      expect(searched).not.toContain(unassigned)

      expect((await runTool(request, token, 'catalog.get_product', { productId: north })).result?.found).not.toBe(false)
      expect((await runTool(request, token, 'catalog.get_product', { productId: south })).result?.found).toBe(false)
      const listed = (await runTool(request, token, 'catalog.list_products', { q: word, limit: 50 })).result?.items ?? []
      const listedIds = listed.map((item) => String(item.id ?? ''))
      expect(listedIds).toContain(north)
      expect(listedIds).not.toContain(south)
      expect(listedIds).not.toContain(unassigned)
    } finally {
      await withClient((client) => client.query(
        'delete from access_scope_fixture_product_suppliers where product_id = any($1::uuid[])',
        [products],
      )).catch(() => undefined)
      for (const id of products) await deleteCatalogProductIfExists(request, fixtures.adminToken, id).catch(() => undefined)
      await fixtures.cleanup()
    }
  })
})
