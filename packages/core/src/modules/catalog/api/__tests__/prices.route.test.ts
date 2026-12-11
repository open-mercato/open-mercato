import type { EntityManager } from '@mikro-orm/postgresql'
import type { CrudCtx } from '@open-mercato/shared/lib/crud/factory'
import { withExactAmounts } from '@open-mercato/shared/lib/decimal'
import { buildCustomFieldFiltersFromQuery } from '@open-mercato/shared/lib/crud/custom-fields'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  CatalogPriceKind,
  CatalogProduct,
  CatalogProductVariant,
} from '../../data/entities'
import { priceCreateSchema } from '../../data/validators'
import {
  buildPriceFilters,
  buildPriceListFilters,
  buildPriceSearchFilter,
  openApi,
} from '../prices/route'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn().mockResolvedValue({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

jest.mock('@open-mercato/shared/lib/crud/custom-fields', () => ({
  buildCustomFieldFiltersFromQuery: jest.fn().mockResolvedValue({}),
  extractAllCustomFieldEntries: jest.fn().mockReturnValue({}),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn().mockResolvedValue([]),
  findOneWithDecryption: jest.fn().mockResolvedValue(null),
}))

describe('catalog prices route helpers', () => {
  it('builds filters for all supported fields', async () => {
    const filters = await buildPriceFilters({
      productId: 'prod',
      variantId: 'variant',
      offerId: 'offer',
      channelId: 'channel',
      currencyCode: ' usd ',
      priceKindId: 'pk1',
      kind: 'sale',
      userId: 'user',
      userGroupId: 'user-group',
      customerId: 'customer',
      customerGroupId: 'customer-group',
    } as any)

    expect(filters).toEqual({
      product_id: { $eq: 'prod' },
      variant_id: { $eq: 'variant' },
      offer_id: { $eq: 'offer' },
      channel_id: { $eq: 'channel' },
      currency_code: { $eq: 'USD' },
      price_kind_id: { $eq: 'pk1' },
      kind: { $eq: 'sale' },
      user_id: { $eq: 'user' },
      user_group_id: { $eq: 'user-group' },
      customer_id: { $eq: 'customer' },
      customer_group_id: { $eq: 'customer-group' },
    })
  })

  it('keeps every digit from the route parse through the command parse', () => {
    const raw = {
      organizationId: '00000000-0000-4000-8000-000000000003',
      tenantId: '00000000-0000-4000-8000-000000000004',
      productId: '00000000-0000-4000-8000-000000000001',
      priceKindId: '00000000-0000-4000-8000-000000000002',
      currencyCode: 'ETH',
      unitPriceNet: '12345678901234.123456789012345678',
      unitPriceGross: 5,
    }
    const fields = ['unitPriceNet', 'unitPriceGross'] as const
    const routeInput = withExactAmounts(priceCreateSchema.parse(raw), raw, fields)
    expect(routeInput.unitPriceNet).toBe(12345678901234.123)

    const commandInput = withExactAmounts(priceCreateSchema.parse(routeInput), routeInput, fields)
    expect(commandInput.unitPriceNetExact).toBe('12345678901234.123456789012345678')
    expect(commandInput.unitPriceGrossExact).toBe('5')
  })

  describe('search filtering', () => {
    const mockFindWithDecryption = findWithDecryption as jest.Mock
    const mockBuildCfFilters = buildCustomFieldFiltersFromQuery as jest.Mock
    const fakeEm = {} as unknown as EntityManager

    beforeEach(() => {
      mockFindWithDecryption.mockReset()
      mockFindWithDecryption.mockResolvedValue([])
      mockBuildCfFilters.mockReset()
      mockBuildCfFilters.mockResolvedValue({})
    })

    it('accepts search in the OpenAPI list query schema', () => {
      const querySchema = openApi.methods?.GET?.query
      expect(querySchema).toBeDefined()
      const parsed = querySchema!.parse({ search: 'sale' })
      expect(parsed).toMatchObject({ search: 'sale', page: 1, pageSize: 50 })
    })

    it('returns null when search is blank or only wildcards', async () => {
      expect(
        await buildPriceSearchFilter({
          search: '   ',
          em: fakeEm,
          tenantId: 'tenant-1',
          organizationId: 'org-1',
        }),
      ).toBeNull()
      expect(
        await buildPriceSearchFilter({
          search: ' %_% ',
          em: fakeEm,
          tenantId: 'tenant-1',
          organizationId: 'org-1',
        }),
      ).toBeNull()
      expect(mockFindWithDecryption).not.toHaveBeenCalled()
    })

    it('narrows by direct fields and matched product, variant, and price kind IDs within tenant/org scope', async () => {
      mockFindWithDecryption.mockImplementation(async (_em: unknown, entity: unknown) => {
        if (entity === CatalogProduct) return [{ id: 'prod-1' }]
        if (entity === CatalogProductVariant) return [{ id: 'var-1' }, { id: 'var-2' }]
        if (entity === CatalogPriceKind) return [{ id: 'pk-1' }]
        return []
      })

      const clauses = await buildPriceSearchFilter({
        search: '  jacket\\_% ',
        em: fakeEm,
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        organizationIds: ['org-1'],
      })

      expect(clauses).toEqual([
        { kind: { $ilike: '%jacket\\\\%' } },
        { currency_code: { $ilike: '%jacket\\\\%' } },
        { product_id: { $in: ['prod-1'] } },
        { variant_id: { $in: ['var-1', 'var-2'] } },
        { price_kind_id: { $in: ['pk-1'] } },
      ])

      expect(mockFindWithDecryption).toHaveBeenNthCalledWith(
        1,
        fakeEm,
        CatalogProduct,
        {
          organizationId: 'org-1',
          tenantId: 'tenant-1',
          deletedAt: null,
          $or: [
            { title: { $ilike: '%jacket\\\\%' } },
            { sku: { $ilike: '%jacket\\\\%' } },
            { handle: { $ilike: '%jacket\\\\%' } },
          ],
        },
        { fields: ['id'], limit: 500 },
        { tenantId: 'tenant-1', organizationId: 'org-1' },
      )
      expect(mockFindWithDecryption).toHaveBeenNthCalledWith(
        2,
        fakeEm,
        CatalogProductVariant,
        {
          organizationId: 'org-1',
          tenantId: 'tenant-1',
          deletedAt: null,
          $or: [
            { name: { $ilike: '%jacket\\\\%' } },
            { sku: { $ilike: '%jacket\\\\%' } },
            { barcode: { $ilike: '%jacket\\\\%' } },
            { product: { $in: ['prod-1'] } },
          ],
        },
        { fields: ['id'], limit: 500 },
        { tenantId: 'tenant-1', organizationId: 'org-1' },
      )
      expect(mockFindWithDecryption).toHaveBeenNthCalledWith(
        3,
        fakeEm,
        CatalogPriceKind,
        {
          tenantId: 'tenant-1',
          deletedAt: null,
          $or: [
            { code: { $ilike: '%jacket\\\\%' } },
            { title: { $ilike: '%jacket\\\\%' } },
          ],
        },
        { fields: ['id'], limit: 500 },
        { tenantId: 'tenant-1', organizationId: 'org-1' },
      )
    })

    it('still emits non-empty direct-column $or clauses when no related records match', async () => {
      const clauses = await buildPriceSearchFilter({
        search: 'zzzznothing',
        em: fakeEm,
        tenantId: 'tenant-1',
        organizationId: 'org-1',
      })

      expect(clauses).toEqual([
        { kind: { $ilike: '%zzzznothing%' } },
        { currency_code: { $ilike: '%zzzznothing%' } },
      ])
    })

    it('skips related entity lookups when tenantId is absent', async () => {
      const clauses = await buildPriceSearchFilter({
        search: 'sale',
        em: fakeEm,
        tenantId: null,
        organizationId: null,
      })

      expect(clauses).toEqual([
        { kind: { $ilike: '%sale%' } },
        { currency_code: { $ilike: '%sale%' } },
      ])
      expect(mockFindWithDecryption).not.toHaveBeenCalled()
    })

    it('fails closed on empty organizationIds and omits org filter only when organizationIds is null', async () => {
      await buildPriceSearchFilter({
        search: 'sale',
        em: fakeEm,
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        organizationIds: [],
      })
      expect(mockFindWithDecryption).toHaveBeenNthCalledWith(
        1,
        fakeEm,
        CatalogProduct,
        expect.objectContaining({
          organizationId: { $in: [] },
          tenantId: 'tenant-1',
          deletedAt: null,
        }),
        { fields: ['id'], limit: 500 },
        { tenantId: 'tenant-1', organizationId: 'org-1' },
      )

      mockFindWithDecryption.mockClear()
      await buildPriceSearchFilter({
        search: 'sale',
        em: fakeEm,
        tenantId: 'tenant-1',
        organizationId: null,
        organizationIds: null,
      })
      const productWhere = mockFindWithDecryption.mock.calls[0][2]
      expect(productWhere).not.toHaveProperty('organizationId')
      expect(productWhere).toMatchObject({ tenantId: 'tenant-1', deletedAt: null })
    })

    it('omits deletedAt filter on related lookups when withDeleted is true', async () => {
      await buildPriceSearchFilter({
        search: 'archived',
        em: fakeEm,
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        withDeleted: true,
      })

      expect(mockFindWithDecryption).toHaveBeenCalledTimes(3)
      for (const call of mockFindWithDecryption.mock.calls) {
        expect(call[2]).not.toHaveProperty('deletedAt')
      }
    })

    it('preserves existing $or clauses from custom field filters when attaching search in buildPriceListFilters', async () => {
      mockBuildCfFilters.mockResolvedValueOnce({
        $or: [{ 'cf:tier': { $eq: 'gold' } }, { 'cf:tier': { $eq: 'vip' } }],
      })

      const filters = await buildPriceListFilters(
        {
          page: 1,
          pageSize: 50,
          channelId: 'chan-1',
          search: 'sale',
        },
        {
          auth: { tenantId: 'tenant-1', orgId: 'org-1' } as unknown as CrudCtx['auth'],
          selectedOrganizationId: 'org-1',
          organizationIds: ['org-1'],
          container: { resolve: () => fakeEm } as unknown as CrudCtx['container'],
        },
      )

      expect(filters).toEqual({
        channel_id: { $eq: 'chan-1' },
        $and: [
          { $or: [{ 'cf:tier': { $eq: 'gold' } }, { 'cf:tier': { $eq: 'vip' } }] },
          {
            $or: [
              { kind: { $ilike: '%sale%' } },
              { currency_code: { $ilike: '%sale%' } },
            ],
          },
        ],
      })
    })
  })
})
