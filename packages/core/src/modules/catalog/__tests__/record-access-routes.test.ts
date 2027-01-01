import { createRecordAccessFixture, type RecordAccessFixture } from '@open-mercato/shared/lib/access/__fixtures__/recordAccessFixture'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const SECOND_ORG_ID = '77777777-7777-4777-8777-777777777777'
const FOREIGN_ORG_ID = '88888888-8888-4888-8888-888888888888'
const PRODUCT_ID = '44444444-4444-4444-8444-444444444444'
const VARIANT_ID = '55555555-5555-4555-8555-555555555555'
const PRICE_KIND_ID = '99999999-9999-4999-8999-999999999999'
const PRODUCT_ENTITY = 'catalog:catalog_product'

const mockFindWithDecryption = jest.fn()
const mockFindOneWithDecryption = jest.fn()
const mockEmCount = jest.fn()
const mockResolveOmnibusBlocks = jest.fn()
const mockGetOmnibusConfig = jest.fn()
let mockFixture: RecordAccessFixture | null = null
let mockReadableProductIds: string[] | null = null
let mockAuth: { sub: string; userId: string; tenantId: string | null; orgId: string | null } = {
  sub: 'user-1',
  userId: 'user-1',
  tenantId: TENANT_ID,
  orgId: ORG_ID,
}
let mockOrgScope: {
  selectedId: string | null
  filterIds: string[] | null
  allowedIds: string[] | null
  tenantId: string | null
  selectionRejected?: boolean
} = { selectedId: ORG_ID, filterIds: [ORG_ID], allowedIds: [ORG_ID], tenantId: TENANT_ID }
let mockFeatureRejectedScope = false
let mockGuardAllowedOrgIds: string[] | null = null
const mockCanReadSpy = jest.fn()

const mockEm = {
  fork: () => mockEm,
  count: (...args: unknown[]) => mockEmCount(...args),
}

function createMockContainer() {
  return {
    resolve: (name: string) => {
      if (name === 'accessScopeQueryHook') return mockFixture?.queryHook ?? null
      if (name === 'accessScopeFieldHook') return mockFixture?.fieldHook ?? null
      if (name === 'em') return mockEm
      if (name === 'catalogOmnibusService') {
        return { resolveOmnibusBlocks: mockResolveOmnibusBlocks, getConfig: mockGetOmnibusConfig }
      }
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
      const options = mockGuardAllowedOrgIds !== null
        ? { organizationScope: { allowedOrganizationIds: mockGuardAllowedOrgIds } }
        : args[2]
      const guard = actual.resolveRouteRecordReadGuard(args[0], args[1], options)
      const wrappedGuard = {
        ...guard,
        canRead: async (...canReadArgs: Parameters<typeof guard.canRead>) => {
          mockCanReadSpy(...canReadArgs)
          return guard.canRead(...canReadArgs)
        },
        ...(mockReadableProductIds
          ? {
              filterIds: async (_entityId: string, ids: readonly string[]) =>
                ids.filter((id) => mockReadableProductIds!.includes(id)),
            }
          : {}),
      }
      return wrappedGuard
    },
  }
})

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => mockContainer,
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: async () => mockAuth,
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: async () => mockOrgScope,
  isSelectionRejectedByFeatureScope: () => mockFeatureRejectedScope,
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => mockFindWithDecryption(...args),
  findOneWithDecryption: (...args: unknown[]) => mockFindOneWithDecryption(...args),
}))

import { GET as getPriceHistory } from '../api/prices/history/route'
import { GET as getOmnibusPreview } from '../api/prices/omnibus-preview/route'
import { GET as getProductMedia } from '../api/product-media/route'
import { CatalogPriceHistoryEntry, CatalogPriceKind, CatalogProduct } from '../data/entities'

const deny = { [PRODUCT_ENTITY]: { kind: 'deny' as const, reason: 'not-shared' } }

describe('catalog direct reads — record access', () => {
  beforeEach(() => {
    mockFindWithDecryption.mockReset()
    mockFindOneWithDecryption.mockReset()
    mockEmCount.mockReset()
    mockResolveOmnibusBlocks.mockReset().mockResolvedValue([null])
    mockGetOmnibusConfig.mockReset().mockResolvedValue(null)
    mockCanReadSpy.mockReset()
    mockFixture = null
    mockReadableProductIds = null
    mockAuth = { sub: 'user-1', userId: 'user-1', tenantId: TENANT_ID, orgId: ORG_ID }
    mockOrgScope = { selectedId: ORG_ID, filterIds: [ORG_ID], allowedIds: [ORG_ID], tenantId: TENANT_ID }
    mockFeatureRejectedScope = false
    mockGuardAllowedOrgIds = null
    mockContainer = createMockContainer()
  })

  it('price history is empty for an unreadable product', async () => {
    mockFixture = createRecordAccessFixture({ decisions: deny })
    mockFindOneWithDecryption.mockResolvedValueOnce({ id: PRODUCT_ID, organizationId: ORG_ID })

    const response = await getPriceHistory(new Request(`http://localhost/api/catalog/prices/history?productId=${PRODUCT_ID}&includeTotal=true`))

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ items: [], nextCursor: null, total: 0 })
    expect(mockCanReadSpy).toHaveBeenCalledWith(PRODUCT_ENTITY, PRODUCT_ID, { organizationId: ORG_ID })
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
    mockFindOneWithDecryption.mockResolvedValueOnce({ id: PRODUCT_ID, organizationId: ORG_ID, tenantId: TENANT_ID })

    await expect(getProductMedia(new Request(`http://localhost/api/catalog/product-media?productId=${PRODUCT_ID}`)))
      .rejects.toMatchObject({ status: 404 })
    expect(mockFindWithDecryption).not.toHaveBeenCalled()
  })

  it('product media is unchanged without a provider', async () => {
    mockFindOneWithDecryption.mockResolvedValueOnce({ id: PRODUCT_ID, organizationId: ORG_ID, tenantId: TENANT_ID })
    mockFindWithDecryption.mockResolvedValueOnce([])

    const response = await getProductMedia(new Request(`http://localhost/api/catalog/product-media?productId=${PRODUCT_ID}`))

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ items: [] })
    expect(mockCanReadSpy).toHaveBeenCalledWith(PRODUCT_ENTITY, PRODUCT_ID, { organizationId: ORG_ID })
  })

  describe('organization target on recordAccess.canRead under unset and __all__ org contexts (#14356)', () => {
    const multiOrgCases: Array<[string, Record<string, string>]> = [
      ['om_selected_org unset', {}],
      ['om_selected_org=__all__', { cookie: 'om_selected_org=__all__' }],
    ]

    it.each(multiOrgCases)('product media returns 200 for an allowed-org product with %s', async (_label, headers) => {
      mockOrgScope = { selectedId: null, filterIds: [ORG_ID, SECOND_ORG_ID], allowedIds: [ORG_ID, SECOND_ORG_ID], tenantId: TENANT_ID }
      mockGuardAllowedOrgIds = [ORG_ID, SECOND_ORG_ID]
      mockFindOneWithDecryption.mockResolvedValueOnce({ id: PRODUCT_ID, organizationId: SECOND_ORG_ID, tenantId: TENANT_ID })
      mockFindWithDecryption.mockResolvedValueOnce([])

      const response = await getProductMedia(
        new Request(`http://localhost/api/catalog/product-media?productId=${PRODUCT_ID}`, { headers }),
      )

      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({ items: [] })
      expect(mockFindOneWithDecryption).toHaveBeenCalledWith(
        mockEm,
        CatalogProduct,
        { id: PRODUCT_ID, organizationId: { $in: [ORG_ID, SECOND_ORG_ID] }, tenantId: TENANT_ID },
        { fields: ['id', 'organizationId', 'tenantId'] },
        { tenantId: TENANT_ID, organizationId: null },
      )
      expect(mockCanReadSpy).toHaveBeenCalledWith(PRODUCT_ENTITY, PRODUCT_ID, { organizationId: SECOND_ORG_ID })
    })

    it.each(multiOrgCases)('product media returns 404 when canRead rejects a foreign-org product with %s', async (_label, headers) => {
      mockOrgScope = { selectedId: null, filterIds: [ORG_ID], allowedIds: [ORG_ID], tenantId: TENANT_ID }
      mockGuardAllowedOrgIds = [ORG_ID]
      mockFindOneWithDecryption.mockResolvedValueOnce({ id: PRODUCT_ID, organizationId: FOREIGN_ORG_ID, tenantId: TENANT_ID })

      await expect(
        getProductMedia(new Request(`http://localhost/api/catalog/product-media?productId=${PRODUCT_ID}`, { headers })),
      ).rejects.toMatchObject({ status: 404 })
      expect(mockCanReadSpy).toHaveBeenCalledWith(PRODUCT_ENTITY, PRODUCT_ID, { organizationId: FOREIGN_ORG_ID })
      expect(mockFindWithDecryption).not.toHaveBeenCalled()
    })

    it('product media omits organizationId from the MikroORM where clause for unrestricted non-superadmin all-org callers', async () => {
      mockOrgScope = { selectedId: null, filterIds: null, allowedIds: null, tenantId: TENANT_ID }
      mockFindOneWithDecryption.mockResolvedValueOnce({ id: PRODUCT_ID, organizationId: SECOND_ORG_ID, tenantId: TENANT_ID })
      mockFindWithDecryption.mockResolvedValueOnce([])

      const response = await getProductMedia(
        new Request(`http://localhost/api/catalog/product-media?productId=${PRODUCT_ID}`, {
          headers: { cookie: 'om_selected_org=__all__' },
        }),
      )

      expect(response.status).toBe(200)
      const where = mockFindOneWithDecryption.mock.calls[0][2] as Record<string, unknown>
      expect(where).toEqual({ id: PRODUCT_ID, tenantId: TENANT_ID })
      expect(Object.prototype.hasOwnProperty.call(where, 'organizationId')).toBe(false)
      expect(mockFindOneWithDecryption.mock.calls[0][4]).toEqual({ tenantId: TENANT_ID, organizationId: null })
      expect(mockCanReadSpy).toHaveBeenCalledWith(PRODUCT_ENTITY, PRODUCT_ID, { organizationId: SECOND_ORG_ID })
    })

    it('product media uses the single authorized organizationId in decryptionScope when selectedId is null (never raw home auth.orgId)', async () => {
      mockAuth = { sub: 'user-1', userId: 'user-1', tenantId: TENANT_ID, orgId: ORG_ID }
      mockOrgScope = { selectedId: null, filterIds: [SECOND_ORG_ID], allowedIds: [SECOND_ORG_ID], tenantId: TENANT_ID }
      mockFindOneWithDecryption.mockResolvedValueOnce({ id: PRODUCT_ID, organizationId: SECOND_ORG_ID, tenantId: TENANT_ID })
      mockFindWithDecryption.mockResolvedValueOnce([])

      const response = await getProductMedia(
        new Request(`http://localhost/api/catalog/product-media?productId=${PRODUCT_ID}`),
      )

      expect(response.status).toBe(200)
      expect(mockFindOneWithDecryption).toHaveBeenCalledWith(
        mockEm,
        CatalogProduct,
        { id: PRODUCT_ID, organizationId: SECOND_ORG_ID, tenantId: TENANT_ID },
        { fields: ['id', 'organizationId', 'tenantId'] },
        { tenantId: TENANT_ID, organizationId: SECOND_ORG_ID },
      )
    })

    it('product media returns 403 without clearing cookie when selection is rejected by feature scope', async () => {
      mockFeatureRejectedScope = true
      mockOrgScope = { selectedId: null, filterIds: [], allowedIds: [SECOND_ORG_ID], tenantId: TENANT_ID, selectionRejected: true }

      await expect(
        getProductMedia(
          new Request(`http://localhost/api/catalog/product-media?productId=${PRODUCT_ID}`, {
            headers: { cookie: `om_selected_org=${ORG_ID}` },
          }),
        ),
      ).rejects.toMatchObject({ status: 403 })
      expect(mockFindOneWithDecryption).not.toHaveBeenCalled()
    })

    it('product media intersects filterIds against narrower allowedIds and validates selectedId in decryptionScope', async () => {
      mockAuth = { sub: 'user-1', userId: 'user-1', tenantId: TENANT_ID, orgId: ORG_ID }
      mockOrgScope = {
        selectedId: ORG_ID,
        filterIds: [ORG_ID, SECOND_ORG_ID],
        allowedIds: [SECOND_ORG_ID],
        tenantId: TENANT_ID,
      }
      mockFindOneWithDecryption.mockResolvedValueOnce({ id: PRODUCT_ID, organizationId: SECOND_ORG_ID, tenantId: TENANT_ID })
      mockFindWithDecryption.mockResolvedValueOnce([])

      const response = await getProductMedia(
        new Request(`http://localhost/api/catalog/product-media?productId=${PRODUCT_ID}`),
      )

      expect(response.status).toBe(200)
      expect(mockFindOneWithDecryption).toHaveBeenCalledWith(
        mockEm,
        CatalogProduct,
        { id: PRODUCT_ID, organizationId: SECOND_ORG_ID, tenantId: TENANT_ID },
        { fields: ['id', 'organizationId', 'tenantId'] },
        { tenantId: TENANT_ID, organizationId: SECOND_ORG_ID },
      )
    })

    it('product media fails closed with 404 when filterIds/selectedId are disjoint from allowedIds or blank', async () => {
      for (const deniedScope of [
        { selectedId: ORG_ID, filterIds: [ORG_ID], allowedIds: [SECOND_ORG_ID], tenantId: TENANT_ID },
        { selectedId: ORG_ID, filterIds: null, allowedIds: [SECOND_ORG_ID], tenantId: TENANT_ID },
        { selectedId: '   ', filterIds: ['  '], allowedIds: null, tenantId: TENANT_ID },
      ]) {
        mockOrgScope = deniedScope
        mockFindOneWithDecryption.mockReset()

        await expect(
          getProductMedia(new Request(`http://localhost/api/catalog/product-media?productId=${PRODUCT_ID}`)),
        ).rejects.toMatchObject({ status: 404 })
        expect(mockFindOneWithDecryption).not.toHaveBeenCalled()
      }
    })

    it('product media includes descendant organizations from filterIds when a parent organization is selected', async () => {
      mockOrgScope = { selectedId: ORG_ID, filterIds: [ORG_ID, SECOND_ORG_ID], allowedIds: [ORG_ID, SECOND_ORG_ID], tenantId: TENANT_ID }
      mockFindOneWithDecryption.mockResolvedValueOnce({ id: PRODUCT_ID, organizationId: SECOND_ORG_ID, tenantId: TENANT_ID })
      mockFindWithDecryption.mockResolvedValueOnce([])

      const response = await getProductMedia(
        new Request(`http://localhost/api/catalog/product-media?productId=${PRODUCT_ID}`, {
          headers: { cookie: `om_selected_org=${ORG_ID}` },
        }),
      )

      expect(response.status).toBe(200)
      expect(mockFindOneWithDecryption).toHaveBeenCalledWith(
        mockEm,
        CatalogProduct,
        { id: PRODUCT_ID, organizationId: { $in: [ORG_ID, SECOND_ORG_ID] }, tenantId: TENANT_ID },
        { fields: ['id', 'organizationId', 'tenantId'] },
        { tenantId: TENANT_ID, organizationId: ORG_ID },
      )
      expect(mockCanReadSpy).toHaveBeenCalledWith(PRODUCT_ENTITY, PRODUCT_ID, { organizationId: SECOND_ORG_ID })
    })

    it('product media returns 404 without querying when scope resolves to an empty organization allow-list', async () => {
      mockOrgScope = { selectedId: null, filterIds: [], allowedIds: [], tenantId: TENANT_ID }

      await expect(
        getProductMedia(new Request(`http://localhost/api/catalog/product-media?productId=${PRODUCT_ID}`)),
      ).rejects.toMatchObject({ status: 404 })
      expect(mockFindOneWithDecryption).not.toHaveBeenCalled()
    })

    it('product media returns 404 without querying when effective tenantId is absent', async () => {
      mockAuth = { sub: 'user-1', userId: 'user-1', tenantId: null, orgId: null }
      mockOrgScope = { selectedId: null, filterIds: null, allowedIds: null, tenantId: null }

      await expect(
        getProductMedia(new Request(`http://localhost/api/catalog/product-media?productId=${PRODUCT_ID}`)),
      ).rejects.toMatchObject({ status: 404 })
      expect(mockFindOneWithDecryption).not.toHaveBeenCalled()
    })

    it('product media rejects an unavailable organization selection with 422 and expires the cookie', async () => {
      mockOrgScope = { selectedId: ORG_ID, filterIds: [ORG_ID], allowedIds: [ORG_ID], tenantId: TENANT_ID, selectionRejected: true }

      await expect(
        getProductMedia(
          new Request(`http://localhost/api/catalog/product-media?productId=${PRODUCT_ID}`, {
            headers: { cookie: `om_selected_org=${FOREIGN_ORG_ID}` },
          }),
        ),
      ).rejects.toMatchObject({
        status: 422,
        body: { code: 'organization_selection_invalid' },
        headers: { 'set-cookie': expect.stringContaining('om_selected_org=;') },
      })
      expect(mockFindOneWithDecryption).not.toHaveBeenCalled()
    })

    it('product media honors a selected organization that differs from the user home organization', async () => {
      mockOrgScope = { selectedId: SECOND_ORG_ID, filterIds: [SECOND_ORG_ID], allowedIds: [ORG_ID, SECOND_ORG_ID], tenantId: TENANT_ID }
      mockFindOneWithDecryption.mockResolvedValueOnce({ id: PRODUCT_ID, organizationId: SECOND_ORG_ID, tenantId: TENANT_ID })
      mockFindWithDecryption.mockResolvedValueOnce([])

      const allowedResponse = await getProductMedia(
        new Request(`http://localhost/api/catalog/product-media?productId=${PRODUCT_ID}`, {
          headers: { cookie: `om_selected_org=${SECOND_ORG_ID}` },
        }),
      )
      expect(allowedResponse.status).toBe(200)
      expect(mockFindOneWithDecryption).toHaveBeenCalledWith(
        mockEm,
        CatalogProduct,
        { id: PRODUCT_ID, organizationId: SECOND_ORG_ID, tenantId: TENANT_ID },
        { fields: ['id', 'organizationId', 'tenantId'] },
        { tenantId: TENANT_ID, organizationId: SECOND_ORG_ID },
      )
      expect(mockCanReadSpy).toHaveBeenCalledWith(PRODUCT_ENTITY, PRODUCT_ID, { organizationId: SECOND_ORG_ID })

      mockCanReadSpy.mockReset()
      mockFindWithDecryption.mockReset()
      mockFindOneWithDecryption.mockResolvedValueOnce({ id: PRODUCT_ID, organizationId: ORG_ID, tenantId: TENANT_ID })

      await expect(
        getProductMedia(
          new Request(`http://localhost/api/catalog/product-media?productId=${PRODUCT_ID}`, {
            headers: { cookie: `om_selected_org=${SECOND_ORG_ID}` },
          }),
        ),
      ).rejects.toMatchObject({ status: 404 })
      expect(mockCanReadSpy).toHaveBeenCalledWith(PRODUCT_ENTITY, PRODUCT_ID, { organizationId: ORG_ID })
      expect(mockFindWithDecryption).not.toHaveBeenCalled()
    })

    it.each(multiOrgCases)('omnibus preview returns 200 for an allowed-org product and 404 for a foreign-org product with %s', async (_label, headers) => {
      mockOrgScope = { selectedId: null, filterIds: [ORG_ID, SECOND_ORG_ID], allowedIds: [ORG_ID, SECOND_ORG_ID], tenantId: TENANT_ID }
      mockGuardAllowedOrgIds = [ORG_ID]
      mockFindWithDecryption.mockResolvedValue([])
      mockFindOneWithDecryption.mockImplementation(async (_em: unknown, entity: unknown) => {
        if (entity === CatalogProduct) return { id: PRODUCT_ID, tenantId: TENANT_ID, organizationId: ORG_ID }
        if (entity === CatalogPriceKind) return { id: PRICE_KIND_ID, tenantId: TENANT_ID, organizationId: null, isPromotion: false }
        return null
      })

      const allowedResponse = await getOmnibusPreview(
        new Request(
          `http://localhost/api/catalog/prices/omnibus-preview?productId=${PRODUCT_ID}&priceKindId=${PRICE_KIND_ID}&currencyCode=PLN`,
          { headers },
        ),
      )
      expect(allowedResponse.status).toBe(200)
      expect(mockCanReadSpy).toHaveBeenCalledWith(PRODUCT_ENTITY, PRODUCT_ID, { organizationId: ORG_ID })

      mockCanReadSpy.mockReset()
      mockFindOneWithDecryption.mockImplementation(async (_em: unknown, entity: unknown) => {
        if (entity === CatalogProduct) return { id: PRODUCT_ID, tenantId: TENANT_ID, organizationId: FOREIGN_ORG_ID }
        return null
      })

      const foreignResponse = await getOmnibusPreview(
        new Request(
          `http://localhost/api/catalog/prices/omnibus-preview?productId=${PRODUCT_ID}&priceKindId=${PRICE_KIND_ID}&currencyCode=PLN`,
          { headers },
        ),
      )
      expect(foreignResponse.status).toBe(404)
      expect(mockCanReadSpy).toHaveBeenCalledWith(PRODUCT_ENTITY, PRODUCT_ID, { organizationId: FOREIGN_ORG_ID })
    })

    it.each(multiOrgCases)('price history returns rows for an allowed-org product and empty for a foreign-org product with %s', async (_label, headers) => {
      mockOrgScope = { selectedId: null, filterIds: [ORG_ID, SECOND_ORG_ID], allowedIds: [ORG_ID, SECOND_ORG_ID], tenantId: TENANT_ID }
      mockGuardAllowedOrgIds = [ORG_ID]
      mockFindOneWithDecryption.mockResolvedValueOnce({ id: PRODUCT_ID, organizationId: ORG_ID })
      mockFindWithDecryption.mockResolvedValueOnce([
        {
          id: '10000000-0000-4000-8000-000000000001',
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
          priceId: '10000000-0000-4000-8000-000000000002',
          productId: PRODUCT_ID,
          variantId: null,
          offerId: null,
          channelId: null,
          priceKindId: PRICE_KIND_ID,
          priceKindCode: 'regular',
          currencyCode: 'PLN',
          unitPriceNet: '10.0000',
          unitPriceGross: '12.3000',
          taxRate: '23.0000',
          taxAmount: '2.3000',
          minQuantity: null,
          maxQuantity: null,
          startsAt: null,
          endsAt: null,
          recordedAt: new Date('2026-06-01T00:00:00.000Z'),
          changeType: 'update',
          source: 'api',
          isAnnounced: false,
        },
      ])

      const allowedResponse = await getPriceHistory(
        new Request(`http://localhost/api/catalog/prices/history?productId=${PRODUCT_ID}`, { headers }),
      )
      expect(allowedResponse.status).toBe(200)
      const allowedBody = await allowedResponse.json()
      expect(allowedBody.items).toHaveLength(1)
      expect(mockCanReadSpy).toHaveBeenCalledWith(PRODUCT_ENTITY, PRODUCT_ID, { organizationId: ORG_ID })

      mockCanReadSpy.mockReset()
      mockFindWithDecryption.mockReset()
      mockFindOneWithDecryption.mockResolvedValueOnce({ id: PRODUCT_ID, organizationId: FOREIGN_ORG_ID })

      const foreignResponse = await getPriceHistory(
        new Request(`http://localhost/api/catalog/prices/history?productId=${PRODUCT_ID}`, { headers }),
      )
      expect(foreignResponse.status).toBe(200)
      expect(await foreignResponse.json()).toEqual({ items: [], nextCursor: null })
      expect(mockCanReadSpy).toHaveBeenCalledWith(PRODUCT_ENTITY, PRODUCT_ID, { organizationId: FOREIGN_ORG_ID })
      expect(mockFindWithDecryption).not.toHaveBeenCalled()
    })

    it('price history falls back to history entry organizationId when a product was hard-deleted', async () => {
      mockOrgScope = { selectedId: null, filterIds: [ORG_ID, SECOND_ORG_ID], allowedIds: [ORG_ID, SECOND_ORG_ID], tenantId: TENANT_ID }
      mockFindOneWithDecryption.mockImplementation(async (_em: unknown, entity: unknown) => {
        if (entity === CatalogProduct) return null
        if (entity === CatalogPriceHistoryEntry) return { id: '10000000-0000-4000-8000-000000000001', organizationId: SECOND_ORG_ID }
        return null
      })
      mockFindWithDecryption.mockResolvedValueOnce([
        {
          id: '10000000-0000-4000-8000-000000000001',
          tenantId: TENANT_ID,
          organizationId: SECOND_ORG_ID,
          priceId: '10000000-0000-4000-8000-000000000002',
          productId: PRODUCT_ID,
          variantId: null,
          offerId: null,
          channelId: null,
          priceKindId: PRICE_KIND_ID,
          priceKindCode: 'regular',
          currencyCode: 'PLN',
          unitPriceNet: '10.0000',
          unitPriceGross: '12.3000',
          taxRate: '23.0000',
          taxAmount: '2.3000',
          minQuantity: null,
          maxQuantity: null,
          startsAt: null,
          endsAt: null,
          recordedAt: new Date('2026-06-01T00:00:00.000Z'),
          changeType: 'delete',
          source: 'api',
          isAnnounced: false,
        },
      ])

      const response = await getPriceHistory(
        new Request(`http://localhost/api/catalog/prices/history?productId=${PRODUCT_ID}`, {
          headers: { cookie: 'om_selected_org=__all__' },
        }),
      )
      expect(response.status).toBe(200)
      const body = await response.json()
      expect(body.items).toHaveLength(1)
      expect(body.items[0].changeType).toBe('delete')
      expect(mockCanReadSpy).toHaveBeenCalledWith(PRODUCT_ENTITY, PRODUCT_ID, { organizationId: SECOND_ORG_ID })
    })
  })
})
