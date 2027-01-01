const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const otherOrganizationId = '88888888-8888-4888-8888-888888888888'
const userId = '33333333-3333-4333-8333-333333333333'
const productId = '44444444-4444-4444-8444-444444444444'
const priceKindId = '55555555-5555-4555-8555-555555555555'
const priceId = '66666666-6666-4666-8666-666666666666'
const variantId = '77777777-7777-4777-8777-777777777777'
const otherProductId = '99999999-9999-4999-8999-999999999999'
const channelId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

type Scope = {
  selectedId: string | null
  filterIds: string[] | null
  allowedIds: string[] | null
  tenantId: string | null
  selectionRejected?: boolean
}

let authValue: Record<string, unknown> | null = null
let scopeValue: Scope = { selectedId: null, filterIds: null, allowedIds: null, tenantId: null }
let featureRejectedScope = false
const findOneWithDecryptionMock = jest.fn()
const findWithDecryptionMock = jest.fn()
const presentedEntriesMock = jest.fn()
const resolveOmnibusBlocksMock = jest.fn()
const getOmnibusConfigMock = jest.fn()

const em = { fork: () => em }

const container = {
  resolve: jest.fn((name: string) => {
    if (name === 'em') return em
    if (name === 'catalogOmnibusService') return { resolveOmnibusBlocks: resolveOmnibusBlocksMock, getConfig: getOmnibusConfigMock }
    throw new Error(`Unexpected container resolve: ${name}`)
  }),
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => container),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(async () => authValue),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn(async () => scopeValue),
  isSelectionRejectedByFeatureScope: jest.fn(() => featureRejectedScope),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  })),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => findOneWithDecryptionMock(...args),
  findWithDecryption: (...args: unknown[]) => findWithDecryptionMock(...args),
}))

jest.mock('../../../../lib/omnibusPresentedEntry', () => ({
  resolveOmnibusPresentedEntries: (...args: unknown[]) => presentedEntriesMock(...args),
}))

import { GET, metadata, openApi } from '../route'
import { buildOmnibusBlock } from '../../../../services/catalogOmnibusService'
import {
  CatalogPriceKind,
  CatalogProduct,
  CatalogProductPrice,
  CatalogProductVariant,
} from '../../../../data/entities'

const block = {
  presentedPriceKindId: priceKindId,
  lookbackDays: 30,
  minimizationAxis: 'gross',
  promotionAnchorAt: '2026-06-01T00:00:00.000Z',
  windowStart: '2026-05-02T00:00:00.000Z',
  windowEnd: '2026-06-01T00:00:00.000Z',
  coverageStartAt: null,
  lowestPriceNet: '81.3008',
  lowestPriceGross: '100.0000',
  previousPriceNet: '81.3008',
  previousPriceGross: '100.0000',
  currencyCode: 'PLN',
  applicable: true,
  applicabilityReason: 'announced_promotion',
}

const presentedEntry = {
  priceId,
  changeType: 'update' as const,
  recordedAt: '2026-06-01T00:00:00.000Z',
  startsAt: '2026-06-01T00:00:00.000Z',
}

type Records = {
  product?: Record<string, unknown> | null
  variant?: Record<string, unknown> | null
  priceKind?: Record<string, unknown> | null
}

let records: Records = {}

function previewUrl(params: Record<string, string>): Request {
  const url = new URL('http://localhost/api/catalog/prices/omnibus-preview')
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value)
  return new Request(url.toString())
}

function setupRecords(overrides: Records = {}) {
  records = {
    product: { id: productId, tenantId, organizationId },
    variant: { id: variantId, tenantId, organizationId, product: { id: productId } },
    priceKind: { id: priceKindId, tenantId, organizationId: null, isPromotion: true },
    ...overrides,
  }
  findOneWithDecryptionMock.mockImplementation(async (_em: unknown, entity: unknown, where: Record<string, unknown>) => {
    if (entity === CatalogProduct) return records.product && where.id === records.product.id ? records.product : null
    if (entity === CatalogProductVariant) return records.variant && where.id === records.variant.id ? records.variant : null
    if (entity === CatalogPriceKind) return records.priceKind
    return null
  })
  findWithDecryptionMock.mockImplementation(async (_em: unknown, entity: unknown) => {
    if (entity !== CatalogProductPrice) return []
    return [
      {
        id: priceId,
        tenantId,
        organizationId,
        currencyCode: 'PLN',
        kind: 'promotion',
        minQuantity: 1,
        maxQuantity: null,
        channelId: null,
        startsAt: new Date('2026-06-01T00:00:00.000Z'),
        endsAt: null,
        priceKind: { id: priceKindId, code: 'promo', isPromotion: true },
        product: { id: productId },
        variant: null,
        offer: null,
      },
    ]
  })
}

describe('GET /api/catalog/prices/omnibus-preview', () => {
  beforeEach(() => {
    authValue = { sub: userId, tenantId, orgId: organizationId }
    scopeValue = { selectedId: organizationId, filterIds: [organizationId], allowedIds: [organizationId], tenantId }
    featureRejectedScope = false
    findOneWithDecryptionMock.mockReset()
    findWithDecryptionMock.mockReset()
    presentedEntriesMock.mockReset()
    resolveOmnibusBlocksMock.mockReset()
    getOmnibusConfigMock.mockReset().mockResolvedValue(null)
    presentedEntriesMock.mockImplementation(async () => new Map([[priceId, presentedEntry]]))
    resolveOmnibusBlocksMock.mockResolvedValue([block])
    setupRecords()
  })

  it('requires catalog.price_history.view and documents the route', () => {
    expect(metadata.GET).toEqual({ requireAuth: true, requireFeatures: ['catalog.price_history.view'] })
    expect(openApi.methods.GET).toBeDefined()
  })

  it('serializes exact reference rows as fixed4 on the preview response only', async () => {
    const row = {
      id: 'history', priceId, changeType: 'update' as const,
      recordedAt: '2026-05-01T00:00:00.000Z',
      unitPriceNet: '100000000000000.1234567890123456789',
      unitPriceGross: '123.1234567890123456789',
    }
    const exact = buildOmnibusBlock({
      reason: null, presentedPriceKindId: priceKindId, lowestRow: row,
      previousRow: { ...row, unitPriceNet: '99.9999999999999999999', unitPriceGross: null },
      insufficientHistory: false, promotionAnchorAt: block.promotionAnchorAt,
      coverageStartAt: null, windowStart: block.windowStart, windowEnd: block.windowEnd,
      lookbackDays: 30, minimizationAxis: 'gross',
    }, { tenantId, organizationId, currencyCode: 'PLN' }, presentedEntry, true, true)
    resolveOmnibusBlocksMock.mockResolvedValue([exact])
    const response = await GET(previewUrl({ priceKindId, currencyCode: 'PLN', productId }))
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      ...exact, lowestPriceNet: '100000000000000.1234', lowestPriceGross: '123.1234',
      previousPriceNet: '99.9999', previousPriceGross: null,
    })
    expect(exact.lowestPriceNet).toBe(row.unitPriceNet)
    expect(exact.lowestPriceGross).toBe(row.unitPriceGross)
  })

  it('returns 401 when unauthenticated', async () => {
    authValue = null
    const response = await GET(previewUrl({ priceKindId, currencyCode: 'PLN', productId }))
    expect(response.status).toBe(401)
  })

  it.each([
    ['missing priceKindId', { currencyCode: 'PLN', productId }],
    ['missing currencyCode', { priceKindId, productId }],
    ['no scope identifier', { priceKindId, currencyCode: 'PLN' }],
    ['invalid currency', { priceKindId, currencyCode: 'PL1', productId }],
    ['non-uuid product', { priceKindId, currencyCode: 'PLN', productId: 'nope' }],
    ['unknown parameter', { priceKindId, currencyCode: 'PLN', productId, extra: '1' }],
  ])('returns 400 for %s', async (_label, params) => {
    const response = await GET(previewUrl(params as Record<string, string>))
    expect(response.status).toBe(400)
    const body = await response.json()
    expect(body.error).toBe('Invalid query')
    expect(resolveOmnibusBlocksMock).not.toHaveBeenCalled()
  })

  it('resolves the block with the presented entry and the product organization scope', async () => {
    const response = await GET(previewUrl({ priceKindId, currencyCode: 'pln', productId, channelId }))

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual(block)
    const productWhere = findOneWithDecryptionMock.mock.calls.find(([, entity]) => entity === CatalogProduct)?.[2]
    expect(productWhere).toEqual({
      id: productId,
      tenantId,
      deletedAt: null,
      organizationId: { $in: [organizationId] },
    })
    const priceWhere = findWithDecryptionMock.mock.calls[0][2]
    expect(priceWhere).toMatchObject({ tenantId, organizationId, priceKind: priceKindId, currencyCode: 'PLN' })
    expect(presentedEntriesMock).toHaveBeenCalledWith(em, [expect.objectContaining({ id: priceId })])
    expect(resolveOmnibusBlocksMock).toHaveBeenCalledWith(
      em,
      [{ context: {
        tenantId, organizationId, productId, variantId: null, offerId: null,
        channelId, priceKindId, currencyCode: 'PLN', isStorefront: false,
      }, presentedEntry, priceKindIsPromotion: true }],
      { scope: { tenantId, organizationId }, value: null },
    )
  })

  it('overrides only the preview config while preserving the stored channel settings', async () => {
    const config = { enabled: true, defaultPresentedPriceKindId: otherProductId,
      channels: { [channelId]: { presentedPriceKindId: otherProductId, countryCode: 'PL', lookbackDays: 7 } } }
    getOmnibusConfigMock.mockResolvedValue(config)
    const before = JSON.stringify(config)
    const response = await GET(previewUrl({ priceKindId, currencyCode: 'PLN', productId, channelId }))
    expect(response.status).toBe(200)
    expect(resolveOmnibusBlocksMock.mock.calls[0][2]).toEqual({
      scope: { tenantId, organizationId },
      value: { enabled: true, defaultPresentedPriceKindId: priceKindId,
        channels: { [channelId]: { presentedPriceKindId: priceKindId, countryCode: 'PL', lookbackDays: 7 } } },
    })
    expect(JSON.stringify(config)).toBe(before)
  })

  it('returns null when omnibus is disabled', async () => {
    resolveOmnibusBlocksMock.mockResolvedValue([null])
    const response = await GET(previewUrl({ priceKindId, currencyCode: 'PLN', productId }))
    expect(response.status).toBe(200)
    expect(await response.json()).toBeNull()
  })

  it('passes a null presented entry when no active price of the kind exists', async () => {
    findWithDecryptionMock.mockResolvedValue([])
    const response = await GET(previewUrl({ priceKindId, currencyCode: 'PLN', productId }))
    expect(response.status).toBe(200)
    expect(presentedEntriesMock).not.toHaveBeenCalled()
    expect(resolveOmnibusBlocksMock.mock.calls[0][1][0].presentedEntry).toBeNull()
  })

  it('excludes variant-only prices when previewing a product-level promotion', async () => {
    findWithDecryptionMock.mockResolvedValue([{
      id: priceId, product: productId, variant: variantId, currencyCode: 'PLN', priceKind: priceKindId,
    }])
    const response = await GET(previewUrl({ priceKindId, currencyCode: 'PLN', productId }))
    expect(response.status).toBe(200)
    expect(presentedEntriesMock).not.toHaveBeenCalled()
    expect(resolveOmnibusBlocksMock.mock.calls[0][1][0].presentedEntry).toBeNull()
  })

  it('excludes bulk and individualized prices when previewing the public Omnibus price (#6418)', async () => {
    const publicPrice = {
      id: priceId,
      tenantId,
      organizationId,
      currencyCode: 'PLN',
      kind: 'regular',
      minQuantity: 1,
      maxQuantity: null,
      channelId: null,
      startsAt: new Date('2026-06-01T00:00:00.000Z'),
      endsAt: null,
      priceKind: { id: priceKindId, code: 'regular', isPromotion: false },
      product: { id: productId },
      variant: { id: variantId },
      offer: null,
    }
    findWithDecryptionMock.mockResolvedValue([
      { ...publicPrice, id: 'bulk-id', minQuantity: 10, startsAt: null },
      { ...publicPrice, id: 'customer-id', customerId: 'cust-1', startsAt: null },
      { ...publicPrice, id: 'group-id', customerGroupId: 'cg-1', startsAt: null },
      { ...publicPrice, id: 'user-id', userId: 'u-1', startsAt: null },
      { ...publicPrice, id: 'user-group-id', userGroupId: 'ug-1', startsAt: null },
      publicPrice,
    ])
    const response = await GET(previewUrl({ priceKindId, currencyCode: 'PLN', variantId }))
    expect(response.status).toBe(200)
    expect(presentedEntriesMock).toHaveBeenCalledWith(em, [publicPrice])
    expect(resolveOmnibusBlocksMock.mock.calls[0][1][0].presentedEntry).toEqual(presentedEntry)
  })

  it('derives the product from a variant', async () => {
    const response = await GET(previewUrl({ priceKindId, currencyCode: 'PLN', variantId }))
    expect(response.status).toBe(200)
    expect(resolveOmnibusBlocksMock.mock.calls[0][1][0].context).toMatchObject({ productId, variantId })
  })

  it('returns 404 when the variant belongs to a different product', async () => {
    const response = await GET(previewUrl({ priceKindId, currencyCode: 'PLN', variantId, productId: otherProductId }))
    expect(response.status).toBe(404)
    expect(resolveOmnibusBlocksMock).not.toHaveBeenCalled()
  })

  it('returns 404 when the product is outside the caller scope', async () => {
    setupRecords({ product: null })
    const response = await GET(previewUrl({ priceKindId, currencyCode: 'PLN', productId }))
    expect(response.status).toBe(404)
    expect(resolveOmnibusBlocksMock).not.toHaveBeenCalled()
  })

  it('returns 404 when the price kind is not visible to the tenant', async () => {
    setupRecords({ priceKind: null })
    const response = await GET(previewUrl({ priceKindId, currencyCode: 'PLN', productId }))
    expect(response.status).toBe(404)
  })

  it('returns 404 without querying when the caller has no organization access', async () => {
    authValue = { sub: userId, tenantId, orgId: null }
    scopeValue = { selectedId: null, filterIds: [], allowedIds: [], tenantId }
    const response = await GET(previewUrl({ priceKindId, currencyCode: 'PLN', productId }))
    expect(response.status).toBe(404)
    expect(findOneWithDecryptionMock).not.toHaveBeenCalled()
  })

  it('fails closed with 404 without falling back to home auth.orgId when filterIds or allowedIds is explicitly empty', async () => {
    authValue = { sub: userId, tenantId, orgId: organizationId }
    for (const emptyScope of [
      { selectedId: null, filterIds: [], allowedIds: [], tenantId },
      { selectedId: null, filterIds: [], allowedIds: [otherOrganizationId], tenantId },
      { selectedId: null, filterIds: null, allowedIds: [], tenantId },
    ] as Scope[]) {
      scopeValue = emptyScope
      findOneWithDecryptionMock.mockClear()
      const response = await GET(previewUrl({ priceKindId, currencyCode: 'PLN', productId }))
      expect(response.status).toBe(404)
      expect(findOneWithDecryptionMock).not.toHaveBeenCalled()
      expect(resolveOmnibusBlocksMock).not.toHaveBeenCalled()
    }
  })

  it('scopes a cross-org caller (home Org A, role limited to Org B) strictly to Org B and never leaks home Org A', async () => {
    authValue = { sub: userId, tenantId, orgId: organizationId }
    scopeValue = {
      selectedId: null,
      filterIds: [otherOrganizationId],
      allowedIds: [otherOrganizationId],
      tenantId,
    }
    setupRecords({ product: { id: productId, tenantId, organizationId } })

    const deniedHome = await GET(previewUrl({ priceKindId, currencyCode: 'PLN', productId }))
    expect(deniedHome.status).toBe(404)
    const deniedProductCall = findOneWithDecryptionMock.mock.calls.find(([, entity]) => entity === CatalogProduct)
    expect(deniedProductCall?.[2]).toMatchObject({ organizationId: { $in: [otherOrganizationId] } })
    expect(deniedProductCall?.[4]).toEqual({ tenantId, organizationId: otherOrganizationId })
    expect(resolveOmnibusBlocksMock).not.toHaveBeenCalled()

    findOneWithDecryptionMock.mockClear()
    setupRecords({ product: { id: productId, tenantId, organizationId: otherOrganizationId } })
    const allowedOrgB = await GET(previewUrl({ priceKindId, currencyCode: 'PLN', productId }))
    expect(allowedOrgB.status).toBe(200)
    const allowedProductCall = findOneWithDecryptionMock.mock.calls.find(([, entity]) => entity === CatalogProduct)
    expect(allowedProductCall?.[4]).toEqual({ tenantId, organizationId: otherOrganizationId })
  })

  it('uses null organizationId in decryptionScope under multi-org and unrestricted all-org scopes rather than auth.orgId', async () => {
    authValue = { sub: userId, tenantId, orgId: organizationId }
    for (const wideScope of [
      { selectedId: null, filterIds: [organizationId, otherOrganizationId], allowedIds: [organizationId, otherOrganizationId], tenantId },
      { selectedId: null, filterIds: null, allowedIds: null, tenantId },
    ] as Scope[]) {
      scopeValue = wideScope
      findOneWithDecryptionMock.mockClear()
      const response = await GET(previewUrl({ priceKindId, currencyCode: 'PLN', productId }))
      expect(response.status).toBe(200)
      const productCall = findOneWithDecryptionMock.mock.calls.find(([, entity]) => entity === CatalogProduct)
      expect(productCall?.[4]).toEqual({ tenantId, organizationId: null })
    }
  })

  it('returns 422 and clears om_selected_org when selectionRejected is true', async () => {
    scopeValue = {
      selectedId: null,
      filterIds: [organizationId],
      allowedIds: [organizationId],
      tenantId,
      selectionRejected: true,
    }
    const response = await GET(previewUrl({ priceKindId, currencyCode: 'PLN', productId }))
    expect(response.status).toBe(422)
    expect(await response.json()).toMatchObject({ code: 'organization_selection_invalid' })
    expect(response.headers.get('set-cookie')).toContain('om_selected_org=;')
    expect(findOneWithDecryptionMock).not.toHaveBeenCalled()
    expect(resolveOmnibusBlocksMock).not.toHaveBeenCalled()
  })

  it('returns 403 without clearing om_selected_org when selection is rejected by feature scope', async () => {
    featureRejectedScope = true
    scopeValue = {
      selectedId: null,
      filterIds: [],
      allowedIds: [otherOrganizationId],
      tenantId,
      selectionRejected: true,
    }
    const response = await GET(previewUrl({ priceKindId, currencyCode: 'PLN', productId }))
    expect(response.status).toBe(403)
    expect(await response.json()).toEqual({ error: 'Forbidden' })
    expect(response.headers.get('set-cookie')).toBeNull()
    expect(findOneWithDecryptionMock).not.toHaveBeenCalled()
    expect(resolveOmnibusBlocksMock).not.toHaveBeenCalled()
  })

  it('scopes reads to every organization in a multi-organization scope', async () => {
    scopeValue = {
      selectedId: null,
      filterIds: [organizationId, otherOrganizationId],
      allowedIds: [organizationId, otherOrganizationId],
      tenantId,
    }
    const response = await GET(previewUrl({ priceKindId, currencyCode: 'PLN', productId }))
    expect(response.status).toBe(200)
    const productWhere = findOneWithDecryptionMock.mock.calls.find(([, entity]) => entity === CatalogProduct)?.[2]
    expect(productWhere.organizationId).toEqual({ $in: [organizationId, otherOrganizationId] })
    expect(resolveOmnibusBlocksMock.mock.calls[0][1][0].context.organizationId).toBe(organizationId)
  })

  it('returns 404 when the resolved product organization is outside the caller allowed organization scope', async () => {
    const foreignOrganizationId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    scopeValue = {
      selectedId: null,
      filterIds: [organizationId],
      allowedIds: [organizationId],
      tenantId,
    }
    setupRecords({ product: { id: productId, tenantId, organizationId: foreignOrganizationId } })
    const response = await GET(previewUrl({ priceKindId, currencyCode: 'PLN', productId }))
    expect(response.status).toBe(404)
    expect(resolveOmnibusBlocksMock).not.toHaveBeenCalled()
  })

  it('returns 500 when resolution throws', async () => {
    resolveOmnibusBlocksMock.mockRejectedValue(new Error('boom'))
    const response = await GET(previewUrl({ priceKindId, currencyCode: 'PLN', productId }))
    expect(response.status).toBe(500)
  })
})
