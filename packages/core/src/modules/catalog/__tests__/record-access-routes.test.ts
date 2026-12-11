import { createRecordAccessFixture, type RecordAccessFixture } from '@open-mercato/shared/lib/access/__fixtures__/recordAccessFixture'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const PRODUCT_ID = '44444444-4444-4444-8444-444444444444'
const VARIANT_ID = '55555555-5555-4555-8555-555555555555'
const PRODUCT_ENTITY = 'catalog:catalog_product'

const mockFindWithDecryption = jest.fn()
const mockEmFindOne = jest.fn()
const mockEmFind = jest.fn()
const mockEmCount = jest.fn()
let mockFixture: RecordAccessFixture | null = null
let mockReadableProductIds: string[] | null = null

const mockEm = {
  fork: () => mockEm,
  findOne: (...args: unknown[]) => mockEmFindOne(...args),
  find: (...args: unknown[]) => mockEmFind(...args),
  count: (...args: unknown[]) => mockEmCount(...args),
}

function createMockContainer() {
  return {
    resolve: (name: string) => {
      if (name === 'accessScopeQueryHook') return mockFixture?.queryHook ?? null
      if (name === 'accessScopeFieldHook') return mockFixture?.fieldHook ?? null
      if (name === 'em') return mockEm
      return null
    },
  }
}

let mockContainer = createMockContainer()

jest.mock('@open-mercato/shared/lib/access/route', () => {
  const actual = jest.requireActual('@open-mercato/shared/lib/access/route')
  return {
    ...actual,
    resolveRouteRecordReadGuard: (...args: Parameters<typeof actual.resolveRouteRecordReadGuard>) => {
      const guard = actual.resolveRouteRecordReadGuard(...args)
      if (!mockReadableProductIds) return guard
      const readable = mockReadableProductIds
      return { ...guard, filterIds: async (_entityId: string, ids: readonly string[]) => ids.filter((id) => readable.includes(id)) }
    },
  }
})

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => mockContainer,
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: async () => ({ sub: 'user-1', userId: 'user-1', tenantId: TENANT_ID, orgId: ORG_ID }),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: async () => ({ selectedId: ORG_ID, filterIds: [ORG_ID], allowedIds: [ORG_ID], tenantId: TENANT_ID }),
  resolveAuthorizedOrganizationIdForRequest: async () => ORG_ID,
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => mockFindWithDecryption(...args),
}))

import { GET as getPriceHistory } from '../api/prices/history/route'
import { GET as getProductMedia } from '../api/product-media/route'

const deny = { [PRODUCT_ENTITY]: { kind: 'deny' as const, reason: 'not-shared' } }

describe('catalog direct reads — record access', () => {
  beforeEach(() => {
    mockFindWithDecryption.mockReset()
    mockEmFindOne.mockReset()
    mockEmFind.mockReset()
    mockEmCount.mockReset()
    mockFixture = null
    mockReadableProductIds = null
    mockContainer = createMockContainer()
  })

  it('price history is empty for an unreadable product', async () => {
    mockFixture = createRecordAccessFixture({ decisions: deny })

    const response = await getPriceHistory(new Request(`http://localhost/api/catalog/prices/history?productId=${PRODUCT_ID}&includeTotal=true`))

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ items: [], nextCursor: null, total: 0 })
    expect(mockFindWithDecryption).not.toHaveBeenCalled()
  })

  it('price history by variant drops rows of an unreadable product', async () => {
    mockFixture = createRecordAccessFixture({ decisions: deny })
    mockFindWithDecryption.mockResolvedValueOnce([{ id: VARIANT_ID, productId: PRODUCT_ID, recordedAt: new Date() }])

    const response = await getPriceHistory(new Request(`http://localhost/api/catalog/prices/history?variantId=${VARIANT_ID}`))

    expect(response.status).toBe(200)
    expect((await response.json()).items).toEqual([])
  })

  it('price history by variant pages only rows of readable products', async () => {
    const OTHER_PRODUCT_ID = '66666666-6666-4666-8666-666666666666'
    mockFixture = createRecordAccessFixture({
      decisions: {
        [PRODUCT_ENTITY]: { kind: 'terms', terms: [{ op: 'eq', column: 'id', value: PRODUCT_ID }], fingerprint: 'one' },
      },
    })
    mockReadableProductIds = [PRODUCT_ID]
    mockFindWithDecryption
      .mockResolvedValueOnce([{ id: 'h1', productId: OTHER_PRODUCT_ID }])
      .mockResolvedValueOnce([{ id: 'h2', productId: PRODUCT_ID }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])

    const response = await getPriceHistory(new Request(`http://localhost/api/catalog/prices/history?variantId=${VARIANT_ID}`))

    expect(response.status).toBe(200)
    const pageWhere = mockFindWithDecryption.mock.calls[3][2] as Record<string, unknown>
    expect(JSON.stringify(pageWhere)).toContain(JSON.stringify({ productId: { $in: [PRODUCT_ID] } }))
  })

  it('product media answers 404 for an unreadable product', async () => {
    mockFixture = createRecordAccessFixture({ decisions: deny })
    mockEmFindOne.mockResolvedValueOnce({ id: PRODUCT_ID, organizationId: ORG_ID, tenantId: TENANT_ID })

    await expect(getProductMedia(new Request(`http://localhost/api/catalog/product-media?productId=${PRODUCT_ID}`)))
      .rejects.toMatchObject({ status: 404 })
    expect(mockEmFind).not.toHaveBeenCalled()
  })

  it('product media is unchanged without a provider', async () => {
    mockEmFindOne.mockResolvedValueOnce({ id: PRODUCT_ID, organizationId: ORG_ID, tenantId: TENANT_ID })
    mockEmFind.mockResolvedValueOnce([])

    const response = await getProductMedia(new Request(`http://localhost/api/catalog/product-media?productId=${PRODUCT_ID}`))

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ items: [] })
  })
})
