import { hasAllFeatures } from '@open-mercato/shared/security/features'

const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const selectedOrganizationId = '55555555-5555-4555-8555-555555555555'
const secondOrganizationId = '66666666-6666-4666-8666-666666666666'
const unauthorizedOrganizationId = '77777777-7777-4777-8777-777777777777'
const orderId = '44444444-4444-4444-8444-444444444444'
const userId = '33333333-3333-4333-8333-333333333333'

type MockScope = {
  selectedId: string | null
  filterIds: string[] | null
  allowedIds: string[] | null
  tenantId: string | null
  selectionRejected?: boolean
}

let auth: { tenantId?: string; orgId?: string | null; sub?: string; isSuperAdmin?: boolean } | null
let featureContext: { organizationId: string | null; scope: MockScope; allowedOrganizationIds: string[] | null }
let featuresByOrg: Record<string, string[]> | null
let features: string[]
let orderRow: { organization_id: string } | undefined
let orderLookupError: unknown
let orderLookupWheres: Array<[string, string, unknown]>
let featureScopedOrgIds: ((required: string[]) => string[] | null) | null

const count = jest.fn()
const find = jest.fn()
const findOne = jest.fn()
const emFind = jest.fn(async () => [])
const emFindOne = jest.fn(async () => null)

const userHasAllFeatures = jest.fn(
  async (_userId: string, required: string[], scope?: { organizationId?: string | null }) => {
    const granted = (featuresByOrg && scope?.organizationId ? featuresByOrg[scope.organizationId] : undefined) ?? features
    return hasAllFeatures(granted, required)
  },
)

const resolveFeatureOrganizationAccess = jest.fn(async (_subject: string, required: string[]) => {
  const scoped = featureScopedOrgIds ? featureScopedOrgIds(required) : null
  if (scoped === null) return { unrestricted: true, filterOrganizationIds: () => [] }
  const allowed = new Set(scoped)
  return {
    unrestricted: false,
    filterOrganizationIds: (candidates: Array<{ id: string }>) => candidates.map((c) => c.id).filter((id) => allowed.has(id)),
  }
})

const resolveFeatureCheckContext = jest.fn(async () => featureContext)
const resolveFeatureScopedOrganizationIds = jest.fn(
  async (input: { requiredFeatures: string[]; organizationIds: readonly string[] | null }) => {
    if (featureScopedOrgIds) return featureScopedOrgIds(input.requiredFeatures)
    if (featuresByOrg) {
      return Object.entries(featuresByOrg)
        .filter(([orgId, granted]) => (
          (input.organizationIds === null || input.organizationIds.includes(orgId))
          && hasAllFeatures(granted, input.requiredFeatures)
        ))
        .map(([orgId]) => orgId)
    }
    return hasAllFeatures(features, input.requiredFeatures) ? null : []
  },
)

function createMockKysely() {
  const builder = {
    selectFrom: jest.fn(() => builder),
    select: jest.fn(() => builder),
    where: jest.fn((column: string, op: string, value: unknown) => {
      orderLookupWheres.push([column, op, value])
      return builder
    }),
    executeTakeFirst: jest.fn(async () => {
      if (orderLookupError) throw orderLookupError
      if (!orderRow) return undefined
      const orgFilter = orderLookupWheres.find(([col, op]) => col === 'organization_id' && op === 'in')
      if (orgFilter && Array.isArray(orgFilter[2]) && !orgFilter[2].includes(orderRow.organization_id)) {
        return undefined
      }
      return orderRow
    }),
  }
  return builder
}

const getKysely = jest.fn(() => createMockKysely())

const container = {
  resolve: (name: string) => {
    if (name === 'em') return { count, find: emFind, findOne: emFindOne, getKysely }
    if (name === 'rbacService') return { userHasAllFeatures, resolveFeatureOrganizationAccess }
    throw new Error(`[internal] Unexpected service ${name}`)
  },
}

jest.mock('@open-mercato/shared/lib/auth/server', () => ({ getAuthFromRequest: jest.fn(async () => auth) }))
jest.mock('@open-mercato/shared/lib/di/container', () => ({ createRequestContainer: jest.fn(async () => container) }))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveAuthorizedOrganizationIdForRequest: jest.fn(async () => featureContext.organizationId),
  resolveFeatureCheckContext: (...args: unknown[]) => resolveFeatureCheckContext(...args),
  resolveFeatureScopedOrganizationIds: (...args: unknown[]) => resolveFeatureScopedOrganizationIds(...args),
}))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => find(...args),
  findOneWithDecryption: (...args: unknown[]) => findOne(...args),
}))

import { GET } from '../route'

function request(query = `orderId=${orderId}`) {
  return new Request(`http://localhost/api/shipping-carriers/shipments?${query}`)
}

describe('carrier shipment summaries', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    auth = { tenantId, orgId: organizationId, sub: userId }
    featureContext = {
      organizationId,
      scope: { selectedId: organizationId, filterIds: [organizationId], allowedIds: [organizationId], tenantId },
      allowedOrganizationIds: [organizationId],
    }
    featuresByOrg = null
    features = ['shipping_carriers.view']
    orderRow = undefined
    orderLookupError = null
    orderLookupWheres = []
    featureScopedOrgIds = null
    count.mockResolvedValue(0)
    find.mockResolvedValue([])
    findOne.mockResolvedValue(null)
    emFindOne.mockResolvedValue(null)
  })

  it.each([null, {}, { tenantId }])('requires tenant and user scope: %s', async (value) => {
    auth = value
    expect((await GET(request())).status).toBe(401)
    expect(count).not.toHaveBeenCalled()
  })

  it('returns 401 when no concrete authorized organization resolves', async () => {
    auth = { tenantId, orgId: null, sub: userId }
    featureContext = {
      organizationId: null,
      scope: { selectedId: null, filterIds: null, allowedIds: null, tenantId },
      allowedOrganizationIds: null,
    }
    expect((await GET(request())).status).toBe(401)
    expect(count).not.toHaveBeenCalled()
  })

  it('returns 403 for an explicitly empty organization scope', async () => {
    featureContext = {
      organizationId: null,
      scope: { selectedId: null, filterIds: [], allowedIds: [], tenantId },
      allowedOrganizationIds: [],
    }
    expect((await GET(request())).status).toBe(403)
    expect(count).not.toHaveBeenCalled()
  })

  it('returns 422 and clears the cookie when selected organization is rejected', async () => {
    featureContext = {
      organizationId: null,
      scope: { selectedId: null, filterIds: [], allowedIds: [organizationId], tenantId, selectionRejected: true },
      allowedOrganizationIds: [organizationId],
    }
    const response = await GET(request())
    expect(response.status).toBe(422)
    expect(response.headers.get('set-cookie')).toContain('om_selected_org=')
    expect(count).not.toHaveBeenCalled()
  })

  it('uses the dispatcher-authorized organization instead of raw home auth.orgId', async () => {
    featureContext = {
      organizationId: selectedOrganizationId,
      scope: {
        selectedId: selectedOrganizationId,
        filterIds: [selectedOrganizationId],
        allowedIds: [organizationId, selectedOrganizationId],
        tenantId,
      },
      allowedOrganizationIds: [organizationId, selectedOrganizationId],
    }
    const response = await GET(request())
    expect(response.status).toBe(200)
    expect(userHasAllFeatures).toHaveBeenCalledWith(userId, expect.any(Array), {
      tenantId,
      organizationId: selectedOrganizationId,
    })
    expect(count).toHaveBeenCalledWith(expect.any(Function), {
      tenantId,
      organizationId: selectedOrganizationId,
      orderId,
      deletedAt: null,
    })
  })

  it('resolves the order organization under All organizations instead of falling back to home org', async () => {
    featureContext = {
      organizationId,
      scope: { selectedId: null, filterIds: null, allowedIds: null, tenantId },
      allowedOrganizationIds: null,
    }
    orderRow = { organization_id: secondOrganizationId }
    count.mockResolvedValue(1)
    find.mockResolvedValue([{
      id: orderId, orderId, providerKey: 'mock_carrier', carrierShipmentId: 'ship-org2', trackingNumber: 'TRK-ORG2',
      unifiedStatus: 'label_created', createdAt: new Date('2026-11-01T10:00:00Z'), updatedAt: new Date('2026-11-01T11:00:00Z'),
    }])

    const response = await GET(request())
    expect(response.status).toBe(200)
    expect(userHasAllFeatures).toHaveBeenCalledWith(userId, expect.any(Array), {
      tenantId,
      organizationId: secondOrganizationId,
    })
    expect(count).toHaveBeenCalledWith(expect.any(Function), {
      tenantId,
      organizationId: secondOrganizationId,
      orderId,
      deletedAt: null,
    })
    expect(find).toHaveBeenCalledWith(
      expect.any(Object),
      expect.any(Function),
      { tenantId, organizationId: secondOrganizationId, orderId, deletedAt: null },
      expect.any(Object),
      { tenantId, organizationId: secondOrganizationId },
    )
    expect((await response.json()).total).toBe(1)
  })

  it('authorizes shipment access in the resolved order organization and returns 403 when denied there', async () => {
    featureContext = {
      organizationId,
      scope: { selectedId: null, filterIds: [organizationId, secondOrganizationId], allowedIds: [organizationId, secondOrganizationId], tenantId },
      allowedOrganizationIds: [organizationId, secondOrganizationId],
    }
    featuresByOrg = {
      [organizationId]: ['shipping_carriers.view'],
      [secondOrganizationId]: ['sales.orders.view'],
    }
    orderRow = { organization_id: secondOrganizationId }

    const response = await GET(request())
    expect(response.status).toBe(403)
    expect(userHasAllFeatures).toHaveBeenCalledWith(userId, ['shipping_carriers.view'], {
      tenantId,
      organizationId: secondOrganizationId,
    })
    expect(count).not.toHaveBeenCalled()
    expect(find).not.toHaveBeenCalled()
  })

  it('does not leak shipments for an order outside the caller allowed organization set', async () => {
    featureContext = {
      organizationId,
      scope: { selectedId: null, filterIds: [organizationId, secondOrganizationId], allowedIds: [organizationId, secondOrganizationId], tenantId },
      allowedOrganizationIds: [organizationId, secondOrganizationId],
    }
    orderRow = { organization_id: unauthorizedOrganizationId }

    const response = await GET(request())
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ items: [], total: 0, page: 1, pageSize: 20, totalPages: 0 })
    expect(count).not.toHaveBeenCalled()
    expect(find).not.toHaveBeenCalled()
  })

  it('denies All-organizations callers with no shipment feature anywhere before probing order existence', async () => {
    featureContext = {
      organizationId,
      scope: { selectedId: null, filterIds: null, allowedIds: null, tenantId },
      allowedOrganizationIds: null,
    }
    features = ['sales.orders.view']
    orderRow = { organization_id: secondOrganizationId }

    const response = await GET(request())
    expect(response.status).toBe(403)
    expect(getKysely).not.toHaveBeenCalled()
    expect(count).not.toHaveBeenCalled()
  })

  it('falls back to scoped shipment organization via findOneWithDecryption when sales_orders table is absent', async () => {
    featureContext = {
      organizationId,
      scope: { selectedId: null, filterIds: [organizationId, secondOrganizationId], allowedIds: [organizationId, secondOrganizationId], tenantId },
      allowedOrganizationIds: [organizationId, secondOrganizationId],
    }
    orderLookupError = Object.assign(new Error('relation "sales_orders" does not exist'), { code: '42P01' })
    findOne.mockResolvedValue({ organizationId: secondOrganizationId })
    count.mockResolvedValue(1)

    const response = await GET(request())
    expect(response.status).toBe(200)
    expect(emFindOne).not.toHaveBeenCalled()
    expect(findOne).toHaveBeenCalledWith(
      expect.any(Object),
      expect.any(Function),
      {
        tenantId,
        orderId,
        deletedAt: null,
        organizationId: { $in: [organizationId, secondOrganizationId] },
      },
      {
        fields: ['organizationId'],
        orderBy: { createdAt: 'DESC', id: 'DESC' },
      },
      {
        tenantId,
        organizationId: null,
      },
    )
    expect(count).toHaveBeenCalledWith(expect.any(Function), {
      tenantId,
      organizationId: secondOrganizationId,
      orderId,
      deletedAt: null,
    })
  })

  it.each([['shipping_carriers.view'], ['shipping_carriers.manage'], ['shipping_carriers.*'], ['*']])('accepts read or management grants: %s', async (...grants) => {
    features = grants
    expect((await GET(request())).status).toBe(200)
    expect(userHasAllFeatures).toHaveBeenCalledWith(userId, expect.any(Array), { tenantId, organizationId })
  })

  it('denies unrelated permissions without reading records', async () => {
    features = ['sales.orders.view']
    expect((await GET(request())).status).toBe(403)
    expect(count).not.toHaveBeenCalled()
    expect(find).not.toHaveBeenCalled()
  })

  it.each(['', 'orderId=invalid', `orderId=${orderId}&page=0`, `orderId=${orderId}&pageSize=101`, `orderId=${orderId}&page=1&page=2`, `orderId=${orderId}&orderId=${orderId}`])('rejects invalid or ambiguous queries: %s', async (query) => {
    expect((await GET(request(query))).status).toBe(400)
    expect(find).not.toHaveBeenCalled()
  })

  it('uses trusted scope, excludes deleted rows and preserves stable pagination', async () => {
    count.mockResolvedValue(23)
    const response = await GET(request(`orderId=${orderId}&page=2&pageSize=10&tenantId=foreign&organizationId=foreign`))
    expect(response.status).toBe(200)
    const filter = { tenantId, organizationId, orderId, deletedAt: null }
    expect(count).toHaveBeenCalledWith(expect.any(Function), filter)
    expect(find).toHaveBeenCalledWith(
      expect.any(Object), expect.any(Function), filter,
      expect.objectContaining({ limit: 10, offset: 10, orderBy: { createdAt: 'DESC', id: 'DESC' } }),
      { tenantId, organizationId },
    )
    expect(await response.json()).toEqual({ items: [], total: 23, page: 2, pageSize: 10, totalPages: 3 })
  })

  it('returns only summary fields and record versions, including cancelled history', async () => {
    count.mockResolvedValue(1)
    find.mockResolvedValue([{
      id: orderId, orderId, providerKey: 'mock_carrier', carrierShipmentId: 'provider-reference', trackingNumber: 'TRACK-123',
      unifiedStatus: 'cancelled', createdAt: new Date('2026-11-01T10:00:00Z'), updatedAt: new Date('2026-11-01T11:00:00Z'),
      labelData: 'private-label-bytes', labelUrl: 'https://private.example/label', trackingEvents: [{ location: 'private' }],
    }])
    const response = await GET(request())
    expect(await response.json()).toEqual({
      items: [{
        id: orderId, orderId, providerKey: 'mock_carrier', carrierShipmentId: 'provider-reference', trackingNumber: 'TRACK-123',
        status: 'cancelled', createdAt: '2026-11-01T10:00:00.000Z', updatedAt: '2026-11-01T11:00:00.000Z',
      }],
      total: 1, page: 1, pageSize: 20, totalPages: 1,
    })
  })
})
