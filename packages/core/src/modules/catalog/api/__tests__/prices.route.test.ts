import type { EntityManager } from '@mikro-orm/postgresql'
import type { CrudCtx } from '@open-mercato/shared/lib/crud/factory'
import { withExactAmounts } from '@open-mercato/shared/lib/decimal'
import { buildCustomFieldFiltersFromQuery } from '@open-mercato/shared/lib/crud/custom-fields'
import { priceCreateSchema } from '../../data/validators'
import {
  buildPriceFilters,
  buildPriceListFilters,
  buildPriceSearchFilter,
  GET,
  metadata,
  openApi,
} from '../prices/route'

const mockReportTelemetryError = jest.fn()
const mockCrudGet = jest.fn()
const mockIsAclFeatureRemoved = jest.fn().mockReturnValue(false)

jest.mock('@open-mercato/shared/lib/crud/factory', () => ({
  makeCrudRoute: jest.fn(() => ({ GET: (...args: unknown[]) => mockCrudGet(...args) })),
}))

jest.mock('@open-mercato/shared/security/featurePolicy', () => ({
  ...jest.requireActual('@open-mercato/shared/security/featurePolicy'),
  isAclFeatureRemoved: (...args: unknown[]) => mockIsAclFeatureRemoved(...args),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  reportTelemetryError: (...args: unknown[]) => mockReportTelemetryError(...args),
}))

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
  it('rejects removed pricing-view features before a bridged caller can read prices', async () => {
    mockCrudGet.mockClear()
    mockIsAclFeatureRemoved.mockReturnValueOnce(true)
    const response = await GET(new Request('http://localhost/api/catalog/prices'))
    expect(response.status).toBe(403)
    expect(mockCrudGet).not.toHaveBeenCalled()
  })

  it('preserves the authorized CRUD handler when pricing-view is active', async () => {
    const response = Response.json({ items: [] })
    const request = new Request('http://localhost/api/catalog/prices')
    mockCrudGet.mockResolvedValueOnce(response)
    await expect(GET(request)).resolves.toBe(response)
    expect(mockCrudGet).toHaveBeenLastCalledWith(request)
  })

  it('guards GET with catalog.pricing.view and keeps the deprecated catalog.pricing.manage bridge', () => {
    expect(metadata.GET).toEqual({
      requireAuth: true,
      requireFeatures: ['catalog.pricing.view'],
      legacyRequireFeatures: [['catalog.pricing.manage']],
    })
    expect(metadata.POST).toEqual({ requireAuth: true, requireFeatures: ['catalog.pricing.manage'] })
    expect(metadata.PUT).toEqual({ requireAuth: true, requireFeatures: ['catalog.pricing.manage'] })
    expect(metadata.DELETE).toEqual({ requireAuth: true, requireFeatures: ['catalog.pricing.manage'] })
  })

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
      mockReportTelemetryError.mockReset()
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

    it('matches direct and related fields with the literal backslash escaped and omits price_kind by default', () => {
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
      ])
    })

    it('includes price_kind code and title predicates only when includePriceKind is true', () => {
      const match = { $ilike: '%wholesale%' }
      const withoutKind = buildPriceSearchFilter('wholesale') ?? []
      expect(withoutKind.some((clause) => 'price_kind.code' in clause || 'price_kind.title' in clause)).toBe(false)

      const withKind = buildPriceSearchFilter('wholesale', false, { includePriceKind: true }) ?? []
      expect(withKind).toContainEqual({ 'price_kind.deleted_at': null, 'price_kind.code': match })
      expect(withKind).toContainEqual({ 'price_kind.deleted_at': null, 'price_kind.title': match })
    })

    it('gates price_kind search predicates on catalog.settings.manage in buildPriceListFilters', async () => {
      const userHasAllFeatures = jest.fn()
      const makeCtx = (hasRbac = true) => ({
        auth: { sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1' } as unknown as CrudCtx['auth'],
        selectedOrganizationId: 'org-1',
        container: {
          resolve: (name: string) => {
            if (name === 'em') return fakeEm
            if (name === 'rbacService' && hasRbac) return { userHasAllFeatures }
            throw new Error(`Missing ${name}`)
          },
        } as unknown as CrudCtx['container'],
      })

      userHasAllFeatures.mockResolvedValueOnce(false)
      const deniedFilters = await buildPriceListFilters({ page: 1, pageSize: 50, search: 'vip' }, makeCtx())
      expect(userHasAllFeatures).toHaveBeenLastCalledWith('user-1', ['catalog.settings.manage'], {
        tenantId: 'tenant-1',
        organizationId: 'org-1',
      })
      expect(deniedFilters.$or).toEqual(buildPriceSearchFilter('vip', false, { includePriceKind: false }))

      userHasAllFeatures.mockResolvedValueOnce(true)
      const allowedFilters = await buildPriceListFilters({ page: 1, pageSize: 50, search: 'vip' }, makeCtx())
      expect(allowedFilters.$or).toEqual(buildPriceSearchFilter('vip', false, { includePriceKind: true }))

      const missingRbacFilters = await buildPriceListFilters({ page: 1, pageSize: 50, search: 'vip' }, makeCtx(false))
      expect(missingRbacFilters.$or).toEqual(buildPriceSearchFilter('vip', false, { includePriceKind: false }))
      expect(mockReportTelemetryError).toHaveBeenCalledWith(
        expect.any(Error),
        expect.objectContaining({
          module: 'catalog',
          code: 'catalog.prices_search_rbac_failed',
        }),
      )

      mockReportTelemetryError.mockReset()
      const rbacFailure = new Error('rbac unavailable')
      userHasAllFeatures.mockRejectedValueOnce(rbacFailure)
      const failedRbacFilters = await buildPriceListFilters({ page: 1, pageSize: 50, search: 'vip' }, makeCtx(true))
      expect(failedRbacFilters.$or).toEqual(buildPriceSearchFilter('vip', false, { includePriceKind: false }))
      expect(mockReportTelemetryError).toHaveBeenCalledWith(
        rbacFailure,
        expect.objectContaining({
          module: 'catalog',
          code: 'catalog.prices_search_rbac_failed',
        }),
      )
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
