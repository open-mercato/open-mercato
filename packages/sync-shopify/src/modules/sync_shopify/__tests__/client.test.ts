import { clearShopifyAccessTokenCache, createShopifyClient, normalizeShopDomain, ShopifyClientError } from '../lib/client'

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  })
}

describe('normalizeShopDomain', () => {
  it('accepts a myshopify host and strips a scheme', () => {
    expect(normalizeShopDomain('https://Demo-Store.myshopify.com/admin')).toBe('demo-store.myshopify.com')
  })

  it('rejects a custom domain', () => {
    expect(() => normalizeShopDomain('shop.example.com')).toThrow(ShopifyClientError)
  })
})

describe('createShopifyClient', () => {
  beforeEach(() => {
    clearShopifyAccessTokenCache()
  })

  const credentials = {
    shopDomain: 'demo-store.myshopify.com',
    accessToken: 'shpat_test',
    apiVersion: '2026-07',
  }

  it('sends the admin token and reads a product page', async () => {
    const fetchImpl = jest.fn(async (_url: string, init?: RequestInit) => {
      expect(init?.headers).toMatchObject({ 'X-Shopify-Access-Token': 'shpat_test' })
      expect(init?.signal).toBeInstanceOf(AbortSignal)
      const body = JSON.parse(String(init?.body))
      expect(body.variables).toEqual({ first: 25, after: null, variantFirst: 50 })
      return jsonResponse({
        data: {
          products: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [{
              id: 'gid://shopify/Product/1',
              title: 'Beans',
              descriptionHtml: '<p>Dark</p>',
              handle: 'beans',
              status: 'ACTIVE',
              vendor: 'Kaldi',
              productType: 'Coffee',
              tags: ['retail'],
              variants: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [{ id: 'gid://shopify/ProductVariant/9', sku: 'BEAN', barcode: null, title: '250g', price: '12.00', compareAtPrice: null, selectedOptions: [] }],
              },
            }],
          },
        },
      })
    })

    const page = await createShopifyClient(credentials, { fetchImpl: fetchImpl as unknown as typeof fetch }).listProducts(null, 100)
    expect(page.hasNextPage).toBe(false)
    expect(page.nodes[0]?.variants[0]?.sku).toBe('BEAN')
    expect(String(fetchImpl.mock.calls[0]?.[0])).toBe('https://demo-store.myshopify.com/admin/api/2026-07/graphql.json')
  })

  it('sums tax rates on one line and reads order settlement amounts', async () => {
    const money = (amount: string) => ({ shopMoney: { amount, currencyCode: 'EUR' } })
    const fetchImpl = jest.fn(async () => jsonResponse({ data: { orders: {
      pageInfo: { hasNextPage: false, endCursor: null },
      nodes: [{
        id: 'gid://shopify/Order/1',
        name: '#1',
        currencyCode: 'EUR',
        totalReceivedSet: money('112.00'),
        totalRefundedSet: money('56.00'),
        totalOutstandingSet: money('0.00'),
        currentTotalPriceSet: money('56.00'),
        currentTotalTaxSet: money('6.00'),
        lineItems: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{
          id: 'gid://shopify/LineItem/1',
          title: 'Two taxes',
          quantity: 1,
          originalUnitPriceSet: money('100.00'),
          discountedTotalSet: money('100.00'),
          taxLines: [
            { rate: 0.05, ratePercentage: null, priceSet: money('5.00') },
            { rate: 0.07, ratePercentage: 7, priceSet: money('7.00') },
          ],
        }] },
      }],
    } } }))
    const page = await createShopifyClient(credentials, { fetchImpl: fetchImpl as typeof fetch }).listOrders(null, 25)
    expect(page.nodes[0]).toMatchObject({
      totalReceived: { amount: '112.00' },
      totalRefunded: { amount: '56.00' },
      totalOutstanding: { amount: '0.00' },
      currentTotal: { amount: '56.00' },
      currentTotalTax: { amount: '6.00' },
      lines: [expect.objectContaining({ taxRate: 12, taxTotal: { amount: '12.00', currencyCode: 'EUR' } })],
    })
  })

  it('drains nested product variants and order line items past the first page', async () => {
    const variantNodes = Array.from({ length: 3 }, (_, index) => ({
      id: `gid://shopify/ProductVariant/${index + 1}`,
      sku: `SKU-${index + 1}`,
      barcode: null,
      title: `V${index + 1}`,
      price: '1.00',
      compareAtPrice: null,
      selectedOptions: [],
    }))
    const lineNodes = Array.from({ length: 3 }, (_, index) => ({
      id: `gid://shopify/LineItem/${index + 1}`,
      title: `Line ${index + 1}`,
      sku: null,
      quantity: 1,
      variant: { id: `gid://shopify/ProductVariant/${index + 1}` },
      originalUnitPriceSet: { shopMoney: { amount: '10.00', currencyCode: 'USD' } },
      discountedUnitPriceSet: { shopMoney: { amount: '10.00', currencyCode: 'USD' } },
      originalTotalSet: { shopMoney: { amount: '10.00', currencyCode: 'USD' } },
      discountedTotalSet: { shopMoney: { amount: '10.00', currencyCode: 'USD' } },
      discountAllocations: [],
      taxLines: [],
    }))

    const fetchImpl = jest.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { query: string; variables: Record<string, unknown> }
      if (body.query.includes('ShopifyProducts')) {
        return jsonResponse({
          data: {
            products: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [{
                id: 'gid://shopify/Product/1',
                title: 'Many variants',
                descriptionHtml: null,
                handle: 'many',
                status: 'ACTIVE',
                vendor: null,
                productType: null,
                tags: [],
                variants: {
                  pageInfo: { hasNextPage: true, endCursor: 'v1' },
                  nodes: variantNodes.slice(0, 2),
                },
              }],
            },
          },
        })
      }
      if (body.query.includes('ShopifyProductVariants')) {
        expect(body.variables).toMatchObject({ id: 'gid://shopify/Product/1', after: 'v1', first: 2 })
        return jsonResponse({
          data: {
            product: {
              variants: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: variantNodes.slice(2),
              },
            },
          },
        })
      }
      if (body.query.includes('ShopifyOrders') && !body.query.includes('ShopifyOrderLineItems')) {
        return jsonResponse({
          data: {
            orders: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [{
                id: 'gid://shopify/Order/1',
                name: '#2001',
                email: null,
                createdAt: '2026-10-01T00:00:00.000Z',
                currencyCode: 'USD',
                taxesIncluded: true,
                displayFinancialStatus: 'PAID',
                displayFulfillmentStatus: null,
                customer: null,
                totalPriceSet: { shopMoney: { amount: '30.00', currencyCode: 'USD' } },
                subtotalPriceSet: { shopMoney: { amount: '30.00', currencyCode: 'USD' } },
                totalDiscountsSet: { shopMoney: { amount: '0.00', currencyCode: 'USD' } },
                totalShippingPriceSet: { shopMoney: { amount: '0.00', currencyCode: 'USD' } },
                totalTaxSet: { shopMoney: { amount: '0.00', currencyCode: 'USD' } },
                shippingLines: { nodes: [] },
                lineItems: {
                  pageInfo: { hasNextPage: true, endCursor: 'l1' },
                  nodes: lineNodes.slice(0, 2),
                },
              }],
            },
          },
        })
      }
      if (body.query.includes('ShopifyOrderLineItems')) {
        expect(body.variables).toMatchObject({ id: 'gid://shopify/Order/1', after: 'l1', first: 2 })
        return jsonResponse({
          data: {
            order: {
              lineItems: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: lineNodes.slice(2),
              },
            },
          },
        })
      }
      throw new Error(`Unexpected query: ${body.query.slice(0, 80)}`)
    })

    const client = createShopifyClient(credentials, {
      fetchImpl: fetchImpl as unknown as typeof fetch,
      nestedPageSize: 2,
    })
    const products = await client.listProducts(null, 10)
    expect(products.nodes[0]?.variants.map((variant) => variant.id)).toEqual([
      'gid://shopify/ProductVariant/1',
      'gid://shopify/ProductVariant/2',
      'gid://shopify/ProductVariant/3',
    ])
    const orders = await client.listOrders(null, 10)
    expect(orders.nodes[0]?.lines).toHaveLength(3)
    expect(orders.nodes[0]?.taxesIncluded).toBe(true)
  })

  it('surfaces GraphQL errors and a page without a cursor', async () => {
    const errorFetch = jest.fn(async () => jsonResponse({ errors: [{ message: 'Throttled' }] }))
    await expect(createShopifyClient(credentials, { fetchImpl: errorFetch as unknown as typeof fetch }).shop())
      .rejects.toThrow('Throttled')

    const cursorFetch = jest.fn(async () => jsonResponse({
      data: { orders: { pageInfo: { hasNextPage: true, endCursor: null }, nodes: [] } },
    }))
    await expect(createShopifyClient(credentials, { fetchImpl: cursorFetch as unknown as typeof fetch }).listOrders(null, 10))
      .rejects.toThrow('without a cursor')
  })

  it('exchanges client credentials once and reuses the token', async () => {
    const fetchImpl = jest.fn(async (url: string, init?: RequestInit) => {
      if (String(url).endsWith('/admin/oauth/access_token')) {
        const params = new URLSearchParams(String(init?.body))
        expect(params.get('grant_type')).toBe('client_credentials')
        expect(params.get('client_id')).toBe('client-id')
        expect(params.get('client_secret')).toBe('client-secret')
        return jsonResponse({ access_token: 'exchanged-token', expires_in: 86_399, scope: 'read_products' })
      }
      expect(init?.headers).toMatchObject({ 'X-Shopify-Access-Token': 'exchanged-token' })
      return jsonResponse({ data: { shop: { name: 'Demo', currencyCode: 'USD' } } })
    })
    const client = createShopifyClient({
      shopDomain: 'demo-store.myshopify.com',
      clientId: 'client-id',
      clientSecret: 'client-secret',
    }, { fetchImpl: fetchImpl as unknown as typeof fetch })

    await client.shop()
    await client.shop()

    const tokenCalls = fetchImpl.mock.calls.filter((call) => String(call[0]).endsWith('/admin/oauth/access_token'))
    expect(tokenCalls).toHaveLength(1)
    expect(fetchImpl).toHaveBeenCalledTimes(3)
  })

  it('retries HTTP 429 and a GraphQL throttle, then stops at the retry bound', async () => {
    const waits: number[] = []
    const sleep = async (ms: number) => { waits.push(ms) }
    let calls = 0
    const fetchImpl = jest.fn(async () => {
      calls += 1
      if (calls === 1) return jsonResponse({ errors: [{ message: 'Throttled' }] }, 429, { 'retry-after': '2' })
      if (calls === 2) {
        return jsonResponse({
          errors: [{ message: 'Throttled', extensions: { code: 'THROTTLED' } }],
          extensions: { cost: { requestedQueryCost: 40, throttleStatus: { currentlyAvailable: 10, restoreRate: 10 } } },
        })
      }
      return jsonResponse({ data: { shop: { name: 'Demo', currencyCode: 'USD' } } })
    })
    const shop = await createShopifyClient(credentials, {
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleep,
    }).shop()
    expect(shop.name).toBe('Demo')
    expect(waits).toEqual([2000, 3000])

    waits.length = 0
    const limited = jest.fn(async () => jsonResponse({
      errors: [{ message: 'Throttled', extensions: { code: 'THROTTLED' } }],
    }))
    await expect(createShopifyClient(credentials, {
      fetchImpl: limited as unknown as typeof fetch,
      sleep,
    }).shop()).rejects.toThrow('Shopify Admin API throttled the request.')
    expect(limited).toHaveBeenCalledTimes(6)
    expect(waits).toEqual([1000, 2000, 3000, 4000, 5000])
  })

  it('drains shipping lines past the first page', async () => {
    const shipping = (index: number) => ({
      id: `gid://shopify/ShippingLine/${index}`,
      title: `Ship ${index}`,
      originalPriceSet: { shopMoney: { amount: '5.00', currencyCode: 'EUR' } },
      discountedPriceSet: { shopMoney: { amount: '4.00', currencyCode: 'EUR' } },
      taxLines: [],
    })
    const fetchImpl = jest.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { query: string; variables: Record<string, unknown> }
      if (body.query.includes('ShopifyOrderShippingLines')) {
        expect(body.variables).toMatchObject({ id: 'gid://shopify/Order/9', after: 's1', first: 2 })
        return jsonResponse({
          data: { order: { shippingLines: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [shipping(3)] } } },
        })
      }
      return jsonResponse({
        data: { orders: {
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: [{
            id: 'gid://shopify/Order/9',
            name: '#9',
            currencyCode: 'EUR',
            shippingLines: {
              pageInfo: { hasNextPage: true, endCursor: 's1' },
              nodes: [shipping(1), shipping(2)],
            },
            lineItems: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
          }],
        } },
      })
    })
    const page = await createShopifyClient(credentials, {
      fetchImpl: fetchImpl as unknown as typeof fetch,
      nestedPageSize: 2,
    }).listOrders(null, 10)
    expect(page.nodes[0]?.shippingLines.map((line) => line.id)).toEqual([
      'gid://shopify/ShippingLine/1',
      'gid://shopify/ShippingLine/2',
      'gid://shopify/ShippingLine/3',
    ])
  })

  it('drains inventory levels past the first page and reads on-hand quantities', async () => {
    const level = (id: string) => ({
      id: `gid://shopify/InventoryLevel/${id}`,
      location: { id: `gid://shopify/Location/${id}` },
      quantities: [{ name: 'available', quantity: 1 }, { name: 'on_hand', quantity: Number(id) }],
    })
    const fetchImpl = jest.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { query: string; variables: Record<string, unknown> }
      if (body.query.includes('query ShopifyLocations')) {
        expect(body.variables).toEqual({ first: 10, after: null })
        return jsonResponse({
          data: {
            locations: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [{ id: 'gid://shopify/Location/1', name: 'Dock', isActive: false }],
            },
          },
        })
      }
      if (body.query.includes('query ShopifyInventoryLevels')) {
        expect(body.variables).toEqual({
          id: 'gid://shopify/InventoryItem/1',
          first: 2,
          after: body.variables.after === null ? null : 'lvl-2',
        })
        return jsonResponse({
          data: {
            inventoryItem: {
              inventoryLevels: body.variables.after === null ? {
                pageInfo: { hasNextPage: true, endCursor: 'lvl-2' },
                nodes: [level('1'), level('2')],
              } : {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [level('3')],
              },
            },
          },
        })
      }
      expect(body.variables).toEqual({ first: 10, after: null })
      expect(body.query).not.toContain('inventoryLevels')
      return jsonResponse({
        data: {
          inventoryItems: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [{
              id: 'gid://shopify/InventoryItem/1',
              variant: { id: 'gid://shopify/ProductVariant/1' },
            }],
          },
        },
      })
    })
    const shopify = createShopifyClient(credentials, {
      fetchImpl: fetchImpl as unknown as typeof fetch,
      nestedPageSize: 2,
    })
    const locations = await shopify.listLocations(null, 10)
    expect(locations.nodes).toEqual([{ id: 'gid://shopify/Location/1', name: 'Dock', isActive: false }])
    const items = await shopify.listInventoryItems(null, 10)
    expect(items.nodes[0]?.variantId).toBe('gid://shopify/ProductVariant/1')
    expect(items.nodes[0]?.levels.map((entry) => entry.onHand)).toEqual([1, 2, 3])
    expect(fetchImpl).toHaveBeenCalledTimes(4)
  })

  it('separates a standard 25-item batch from bounded per-item level queries', async () => {
    const itemIds = Array.from({ length: 25 }, (_, index) => `gid://shopify/InventoryItem/${index + 1}`)
    const readIds: string[] = []
    const fetchImpl = jest.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { query: string; variables: Record<string, unknown> }
      if (body.query.includes('query ShopifyInventoryItems')) {
        expect(body.variables).toEqual({ first: 25, after: 'item-page-1' })
        expect(body.query).not.toContain('inventoryLevels')
        return jsonResponse({ data: { inventoryItems: {
          pageInfo: { hasNextPage: true, endCursor: 'item-page-2' },
          nodes: itemIds.map((id) => ({ id, variant: { id: id.replace('InventoryItem', 'ProductVariant') } })),
        } } })
      }
      expect(body.query).toContain('query ShopifyInventoryLevels')
      expect(body.variables.first).toBe(50)
      expect(body.variables.after).toBeNull()
      readIds.push(String(body.variables.id))
      return jsonResponse({ data: { inventoryItem: { inventoryLevels: {
        pageInfo: { hasNextPage: false, endCursor: null },
        nodes: [{ id: `${body.variables.id}-level`, location: { id: 'gid://shopify/Location/1' }, quantities: [{ name: 'on_hand', quantity: 7 }] }],
      } } } })
    })
    const page = await createShopifyClient(credentials, { fetchImpl: fetchImpl as unknown as typeof fetch }).listInventoryItems('item-page-1', 25)
    expect(readIds).toEqual(itemIds)
    expect(page).toMatchObject({ endCursor: 'item-page-2', hasNextPage: true })
    expect(page.nodes).toHaveLength(25)
    expect(page.nodes.every((item) => item.levels.length === 1 && item.levels[0]?.onHand === 7)).toBe(true)
    expect(fetchImpl).toHaveBeenCalledTimes(26)
  })

  it.each([
    { inventoryItem: null },
    { inventoryItem: { inventoryLevels: null } },
    { inventoryItem: { inventoryLevels: { nodes: [], pageInfo: { hasNextPage: true, endCursor: null } } } },
  ])('refuses incomplete inventory-level scans: %j', async (levelData) => {
    const fetchImpl = jest.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { query: string }
      return jsonResponse({ data: body.query.includes('query ShopifyInventoryItems') ? {
        inventoryItems: {
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: [{ id: 'gid://shopify/InventoryItem/1', variant: { id: 'gid://shopify/ProductVariant/1' } }],
        },
      } : levelData })
    })
    await expect(createShopifyClient(credentials, { fetchImpl: fetchImpl as unknown as typeof fetch }).listInventoryItems(null, 25)).rejects.toThrow()
  })

  it.each([
    null,
    {},
    { id: 'gid://shopify/InventoryLevel/1' },
    { location: { id: 'gid://shopify/Location/1' } },
  ])('refuses inventory levels without complete identity: %j', async (level) => {
    const fetchImpl = jest.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { query: string }
      return jsonResponse({ data: body.query.includes('query ShopifyInventoryItems') ? {
        inventoryItems: {
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: [{ id: 'gid://shopify/InventoryItem/1', variant: { id: 'gid://shopify/ProductVariant/1' } }],
        },
      } : {
        inventoryItem: { inventoryLevels: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [level] } },
      } })
    })
    await expect(createShopifyClient(credentials, { fetchImpl: fetchImpl as unknown as typeof fetch }).listInventoryItems(null, 25)).rejects.toThrow('without its ID or location ID')
  })

  it.each([null, {}, { variant: { id: 'gid://shopify/ProductVariant/1' } }])('refuses inventory items without identity: %j', async (item) => {
    const fetchImpl = jest.fn(async () => jsonResponse({ data: {
      inventoryItems: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [item] },
    } }))
    await expect(createShopifyClient(credentials, { fetchImpl: fetchImpl as unknown as typeof fetch }).listInventoryItems(null, 25)).rejects.toThrow('without its ID')
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it.each([
    null,
    {},
    { nodes: [], pageInfo: {} },
    { pageInfo: { hasNextPage: false, endCursor: null } },
  ])('refuses incomplete inventory-item connections: %j', async (connection) => {
    const fetchImpl = jest.fn(async () => jsonResponse({ data: { inventoryItems: connection } }))
    await expect(createShopifyClient(credentials, { fetchImpl: fetchImpl as unknown as typeof fetch }).listInventoryItems(null, 25)).rejects.toThrow('incomplete inventory connection')
  })

  it.each([null, undefined, 'unknown', ''])('preserves a level with an unknown on-hand quantity: %j', async (quantity) => {
    const fetchImpl = jest.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { query: string }
      return jsonResponse({ data: body.query.includes('query ShopifyInventoryItems') ? {
        inventoryItems: {
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: [{ id: 'gid://shopify/InventoryItem/1', variant: { id: 'gid://shopify/ProductVariant/1' } }],
        },
      } : {
        inventoryItem: { inventoryLevels: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{
          id: 'gid://shopify/InventoryLevel/1', location: { id: 'gid://shopify/Location/1' }, quantities: [{ name: 'on_hand', quantity }],
        }] } },
      } })
    })
    const page = await createShopifyClient(credentials, { fetchImpl: fetchImpl as unknown as typeof fetch }).listInventoryItems(null, 25)
    expect(page.nodes[0]?.levels).toEqual([{ id: 'gid://shopify/InventoryLevel/1', locationId: 'gid://shopify/Location/1', onHand: null }])
  })

  it('omits the client secret from a refused token exchange', async () => {
    const fetchImpl = jest.fn(async () => jsonResponse({
      error: 'shop_not_permitted',
      error_description: 'Client credentials cannot be performed on this shop.',
    }, 400))
    await expect(createShopifyClient({
      shopDomain: 'demo-store.myshopify.com',
      clientId: 'client-id',
      clientSecret: 'super-secret-value',
    }, { fetchImpl: fetchImpl as unknown as typeof fetch }).shop()).rejects.toThrow(
      'Shopify refused the client credentials (HTTP 400). shop_not_permitted: Client credentials cannot be performed on this shop.',
    )
  })
})
