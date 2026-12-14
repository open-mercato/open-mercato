import type { EntityManager } from '@mikro-orm/postgresql'
import type { CrudCtx } from '@open-mercato/shared/lib/crud/factory'
import { withExactAmounts } from '@open-mercato/shared/lib/decimal'
import { buildCustomFieldFiltersFromQuery } from '@open-mercato/shared/lib/crud/custom-fields'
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
    const mockBuildCfFilters = buildCustomFieldFiltersFromQuery as jest.Mock
    const fakeEm = {} as unknown as EntityManager

    beforeEach(() => {
      mockBuildCfFilters.mockReset()
      mockBuildCfFilters.mockResolvedValue({})
    })

    it('accepts search in the OpenAPI list query schema', () => {
      const querySchema = openApi.methods?.GET?.query
      expect(querySchema).toBeDefined()
      const parsed = querySchema!.parse({ search: 'sale' })
      expect(parsed).toMatchObject({ search: 'sale', page: 1, pageSize: 50 })
    })

    it.each(['   ', ' %_% '])('omits predicates for a blank or wildcard-only search (%s)', (search) => {
      expect(buildPriceSearchFilter(search)).toBeNull()
    })

    it('matches direct and related fields with the literal backslash escaped', () => {
      const match = { $ilike: '%jacket\\\\%' }
      expect(buildPriceSearchFilter('  jacket\\_% ')).toEqual([
        { kind: match },
        { currency_code: match },
        ...['title', 'sku', 'handle'].map((field) => ({
          'price_product.deleted_at': null,
          [`price_product.${field}`]: match,
        })),
        ...['name', 'sku', 'barcode'].map((field) => ({
          'price_variant.deleted_at': null,
          [`price_variant.${field}`]: match,
        })),
        ...['title', 'sku', 'handle'].map((field) => ({
          'price_variant_product.deleted_at': null,
          'price_variant.deleted_at': null,
          [`price_variant_product.${field}`]: match,
        })),
        ...['code', 'title'].map((field) => ({
          'price_kind.deleted_at': null,
          [`price_kind.${field}`]: match,
        })),
      ])
    })

    it('honors an explicit soft-delete option for related records without coercing "false" to true or stripping string tokens for makeCrudRoute', async () => {
      const match = { $ilike: '%sale%' }
      expect(buildPriceSearchFilter('sale', true)).toContainEqual({ 'price_product.title': match })
      const querySchema = openApi.methods?.GET?.query
      const parsedFalse = querySchema?.parse({ search: 'sale', withDeleted: 'false' })
      expect(parsedFalse).toMatchObject({ withDeleted: 'false' })
      const parsedTrue = querySchema?.parse({ search: 'sale', withDeleted: 'true' })
      expect(parsedTrue).toMatchObject({ withDeleted: 'true' })
      const ctx = {
        auth: { tenantId: 'tenant-1', orgId: 'org-1' } as unknown as CrudCtx['auth'],
        selectedOrganizationId: 'org-1',
        container: { resolve: () => fakeEm } as unknown as CrudCtx['container'],
      }
      const falseFilters = await buildPriceListFilters(parsedFalse as any, ctx)
      expect(falseFilters.$or).toContainEqual({ 'price_product.deleted_at': null, 'price_product.title': match })
      const trueFilters = await buildPriceListFilters(parsedTrue as any, ctx)
      expect(trueFilters.$or).toContainEqual({ 'price_product.title': match })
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
          container: { resolve: () => fakeEm } as unknown as CrudCtx['container'],
        },
      )

      expect(filters).toEqual({
        channel_id: { $eq: 'chan-1' },
        $and: [
          { $or: [{ 'cf:tier': { $eq: 'gold' } }, { 'cf:tier': { $eq: 'vip' } }] },
          {
            $or: buildPriceSearchFilter('sale'),
          },
        ],
      })
    })
  })
})
