import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest } from '@open-mercato/core/helpers/integration/api'
import {
  deleteGeneralEntityIfExists,
  expectId,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  createSalesQuoteFixture,
  deleteSalesEntityIfExists,
} from '@open-mercato/core/helpers/integration/salesFixtures'
import { createFreshOrgActor, type ScopedActor } from '@open-mercato/core/helpers/integration/scopedActorFixtures'

export const integrationMeta = {
  dependsOnModules: ['sales', 'catalog'],
}

type QuoteLinesResponse = {
  items?: Array<{
    id?: string
    product_id?: string | null
    catalog_snapshot?: {
      product?: {
        thumbnailUrl?: string | null
      }
    } | null
  }>
}

/**
 * TC-SALES-PRESENCE-001: sales.catalog-image:sales:sales_quote_line presence guard freshness
 *
 * Uses the two-line isolated-org sequence so presenceGuard actually probes and
 * caches `false` before the org's first catalog product is created, then asserts
 * immediate thumbnailUrl enrichment on line 2 without waiting for the 30s TTL.
 */
test.describe('TC-SALES-PRESENCE-001: sales.catalog-image presence guard freshness', () => {
  test('immediately populates catalog_snapshot.product.thumbnailUrl after creating the org first product', async ({ request }) => {
    let actor: ScopedActor | null = null
    let quoteId: string | null = null
    let productId: string | null = null

    try {
      actor = await createFreshOrgActor(request, {
        label: 'sales-presence',
        features: ['sales.*', 'catalog.*'],
      })
      const token = actor.token

      // 1. Create a quote and add line 1 without productId so items.length === 1.
      quoteId = await createSalesQuoteFixture(request, token, 'USD')
      const line1Res = await apiRequest(request, 'POST', '/api/sales/quote-lines', {
        token,
        data: {
          quoteId,
          name: `QA Presence Line 1 ${Date.now()}`,
          quantity: 1,
          unitPriceNet: 10,
          unitPriceGross: 10,
          currencyCode: 'USD',
        },
      })
      expect(line1Res.ok(), `Create quote line 1 failed: ${line1Res.status()}`).toBeTruthy()

      // 2. Pre-read quote lines to prime cached `false` for catalog_products & catalog_product_variants.
      const preRes = await apiRequest(
        request,
        'GET',
        `/api/sales/quote-lines?quoteId=${encodeURIComponent(quoteId)}&pageSize=20`,
        { token },
      )
      expect(preRes.ok(), `Pre-read quote lines failed: ${preRes.status()}`).toBeTruthy()
      const preBody = await readJsonSafe<QuoteLinesResponse>(preRes)
      expect(preBody?.items?.length).toBeGreaterThanOrEqual(1)

      // 3. Create the org's first catalog product with defaultMediaId set.
      const mediaId = randomUUID()
      const suffix = Date.now()
      const createProductRes = await apiRequest(request, 'POST', '/api/catalog/products', {
        token,
        data: {
          title: `QA Presence Product ${suffix}`,
          sku: `PRES-${suffix}`,
          defaultMediaId: mediaId,
          description:
            'Long enough description for SEO checks in QA automation flows. This text keeps validation satisfied.',
        },
      })
      expect(createProductRes.ok(), `Create catalog product failed: ${createProductRes.status()}`).toBeTruthy()
      const productBody = await readJsonSafe<{ id?: string }>(createProductRes)
      productId = expectId(productBody?.id, 'Expected product id from POST /api/catalog/products')

      // 4. Add line 2 referencing productId with no thumbnailUrl in catalogSnapshot.
      const line2Res = await apiRequest(request, 'POST', '/api/sales/quote-lines', {
        token,
        data: {
          quoteId,
          productId,
          name: `QA Presence Line 2 ${suffix}`,
          quantity: 1,
          unitPriceNet: 20,
          unitPriceGross: 20,
          currencyCode: 'USD',
          catalogSnapshot: { product: { title: `QA Presence Product ${suffix}` } },
        },
      })
      expect(line2Res.ok(), `Create quote line 2 failed: ${line2Res.status()}`).toBeTruthy()
      const line2Body = await readJsonSafe<{ id?: string }>(line2Res)
      const line2Id = expectId(line2Body?.id, 'Expected line 2 id')

      // 5. Immediately re-read quote lines and assert thumbnailUrl is enriched from defaultMediaId.
      const postRes = await apiRequest(
        request,
        'GET',
        `/api/sales/quote-lines?quoteId=${encodeURIComponent(quoteId)}&pageSize=20`,
        { token },
      )
      expect(postRes.ok(), `Post-write quote lines failed: ${postRes.status()}`).toBeTruthy()
      const postBody = await readJsonSafe<QuoteLinesResponse>(postRes)
      const line2 = (postBody?.items ?? []).find((entry) => entry.id === line2Id)
      expect(line2, 'Line 2 should appear in quote-lines response').toBeTruthy()
      expect(line2?.catalog_snapshot?.product?.thumbnailUrl).toContain(mediaId)
    } finally {
      if (actor) {
        await deleteSalesEntityIfExists(request, actor.token, '/api/sales/quotes', quoteId)
        await deleteGeneralEntityIfExists(request, actor.token, '/api/catalog/products', productId)
      }
      await actor?.cleanup()
    }
  })
})
