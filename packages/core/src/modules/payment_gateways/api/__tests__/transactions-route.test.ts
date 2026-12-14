/** @jest-environment node */
import { GET } from '../transactions/route'
import * as organizationScope from '@open-mercato/core/modules/directory/utils/organizationScope'

const mockResolve = jest.fn()
const mockGetAuth = jest.fn()

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({ resolve: mockResolve })),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => mockGetAuth(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (key: string, fallback?: string) => key === 'api.errors.unauthorized' ? 'Nieautoryzowany' : fallback ?? key,
  })),
}))

type RawWhere = { sql: string; params: unknown[] }

function makeQueryBuilder(rawWheres: RawWhere[]) {
  const qb = {
    where: jest.fn(() => qb),
    andWhere: jest.fn((condition: unknown, params?: unknown[]) => {
      if (typeof condition === 'string') rawWheres.push({ sql: condition, params: params ?? [] })
      return qb
    }),
    clone: jest.fn(() => qb),
    orderBy: jest.fn(() => qb),
    limit: jest.fn(() => qb),
    offset: jest.fn(() => qb),
    getResultList: jest.fn(async () => []),
    getCount: jest.fn(async () => 0),
  }
  return qb
}

function listRequest(query: string): Request {
  return {
    method: 'GET',
    url: `http://localhost/api/payment_gateways/transactions?${query}`,
    headers: new Headers(),
  } as unknown as Request
}

describe('payment_gateways transactions list route', () => {
  let rawWheres: RawWhere[]
  let qb: ReturnType<typeof makeQueryBuilder>

  beforeEach(() => {
    jest.clearAllMocks()
    rawWheres = []
    qb = makeQueryBuilder(rawWheres)
    mockResolve.mockImplementation((key: string) => {
      if (key === 'em') return { createQueryBuilder: jest.fn(() => qb) }
      throw new Error(`[internal] unexpected resolve(${key})`)
    })
    mockGetAuth.mockResolvedValue({
      sub: '33333333-3333-4333-8333-333333333333',
      tenantId: 'tenant-1',
      orgId: 'org-1',
    })
  })

  it('attaches the escape clause to every ilike predicate of the search filter', async () => {
    const response = await GET(listRequest('page=1&pageSize=5&search=mock_pi'))

    expect(response.status).toBe(200)
    expect(rawWheres).toHaveLength(1)
    const { sql } = rawWheres[0]
    const ilikeCount = sql.match(/\bilike\s+\?/gi)?.length ?? 0
    const escapedIlikeCount = sql.match(/\bilike\s+\?\s+escape\s+'\\'/gi)?.length ?? 0
    expect(ilikeCount).toBe(6)
    expect(escapedIlikeCount).toBe(ilikeCount)
    expect(sql).not.toMatch(/\)\s*escape\b/i)
  })

  it('binds the escaped search term once per searched column', async () => {
    await GET(listRequest('search=50%25_x'))

    expect(rawWheres).toHaveLength(1)
    expect(rawWheres[0].params).toEqual(Array(6).fill('%50\\%\\_x%'))
  })

  it('adds no raw search filter when search is absent', async () => {
    const response = await GET(listRequest('page=1&pageSize=5'))

    expect(response.status).toBe(200)
    expect(rawWheres).toHaveLength(0)
  })

  it('localizes a missing authorized organization without accessing transaction data', async () => {
    const resolveOrganization = jest.spyOn(organizationScope, 'resolveAuthorizedOrganizationIdForRequest')
      .mockResolvedValueOnce(null)

    try {
      const response = await GET(listRequest('page=1&pageSize=5'))

      expect(response.status).toBe(401)
      expect(await response.json()).toEqual({ error: 'Nieautoryzowany' })
      expect(qb.where).not.toHaveBeenCalled()
      expect(qb.getResultList).not.toHaveBeenCalled()
    } finally {
      resolveOrganization.mockRestore()
    }
  })

  it('breaks createdAt ties by id so offset pages stay stable', async () => {
    const response = await GET(listRequest('page=2&pageSize=5'))

    expect(response.status).toBe(200)
    expect(qb.orderBy).toHaveBeenCalledTimes(1)
    expect(qb.orderBy).toHaveBeenCalledWith({ createdAt: 'desc', id: 'desc' })
  })

  it.each(['createdAt', 'updatedAt', 'unifiedStatus', 'amount', 'providerKey'])(
    'sorts %s in either direction without changing scope or filters', async (sortField) => {
      for (const sortDir of ['asc', 'desc']) {
        const response = await GET(listRequest(`sortField=${sortField}&sortDir=${sortDir}&providerKey=mock&status=captured&page=2&pageSize=5`))

        expect(response.status).toBe(200)
        expect(qb.orderBy).toHaveBeenLastCalledWith({ [sortField]: sortDir, id: sortDir })
        expect(qb.where).toHaveBeenLastCalledWith({ tenantId: 'tenant-1', organizationId: 'org-1', deletedAt: null })
        expect(qb.andWhere).toHaveBeenCalledWith({ providerKey: 'mock' })
        expect(qb.andWhere).toHaveBeenCalledWith({ unifiedStatus: 'captured' })
        expect(qb.limit).toHaveBeenLastCalledWith(5)
        expect(qb.offset).toHaveBeenLastCalledWith(5)
      }
    },
  )

  it.each(['sortField=clientSecret', 'sortField=amount%20desc', 'sortDir=sideways', 'sortField='])(
    'rejects unsupported ordering before database access: %s', async (query) => {
      const response = await GET(listRequest(query))

      expect(response.status).toBe(400)
      expect(mockResolve).not.toHaveBeenCalled()
    },
  )
})

describe('payment_gateways transactions list route organization scope (#12014)', () => {
  const HOME_ORG_ID = '00000000-0000-4000-8000-0000000000a1'
  const ORG_B_ID = '00000000-0000-4000-8000-0000000000b2'

  let qb: ReturnType<typeof makeQueryBuilder>

  function useScopedContainer(accessibleOrganizationIds: string[]) {
    const em = {
      createQueryBuilder: jest.fn(() => qb),
      find: jest.fn(async (_entity: unknown, where: { id?: { $in?: string[] } }) =>
        (where.id?.$in ?? []).map((id) => ({ id, descendantIds: [] }))),
    }
    const rbacService = {
      loadAcl: jest.fn(async () => ({
        isSuperAdmin: false,
        features: ['payment_gateways.view'],
        organizations: accessibleOrganizationIds,
      })),
    }
    mockResolve.mockImplementation((key: string) => {
      if (key === 'em') return em
      if (key === 'rbacService') return rbacService
      throw new Error(`[internal] unexpected resolve(${key})`)
    })
  }

  function scopedListRequest(selectedOrganizationId?: string): Request {
    return {
      method: 'GET',
      url: 'http://localhost/api/payment_gateways/transactions?page=1&pageSize=5',
      headers: new Headers(selectedOrganizationId ? { cookie: `om_selected_org=${selectedOrganizationId}` } : {}),
    } as unknown as Request
  }

  beforeEach(() => {
    jest.clearAllMocks()
    qb = makeQueryBuilder([])
    mockGetAuth.mockResolvedValue({
      sub: '33333333-3333-4333-8333-333333333333',
      tenantId: 'tenant-1',
      orgId: HOME_ORG_ID,
    })
  })

  it('lists the selected organization, not the home organization', async () => {
    useScopedContainer([HOME_ORG_ID, ORG_B_ID])

    const response = await GET(scopedListRequest(ORG_B_ID))

    expect(response.status).toBe(200)
    expect(qb.where).toHaveBeenCalledWith({ tenantId: 'tenant-1', organizationId: ORG_B_ID, deletedAt: null })
    expect(qb.where).not.toHaveBeenCalledWith(expect.objectContaining({ organizationId: HOME_ORG_ID }))
  })

  it('lists the only allowed organization when the home organization is not accessible', async () => {
    useScopedContainer([ORG_B_ID])

    const response = await GET(scopedListRequest())

    expect(response.status).toBe(200)
    expect(qb.where).toHaveBeenCalledWith({ tenantId: 'tenant-1', organizationId: ORG_B_ID, deletedAt: null })
  })

  it('refuses with 422 before querying when the selected organization is not accessible', async () => {
    useScopedContainer([ORG_B_ID])

    await expect(GET(scopedListRequest(HOME_ORG_ID))).rejects.toMatchObject({ status: 422, body: { code: 'organization_selection_invalid' } })
    expect(qb.where).not.toHaveBeenCalled()
  })
})
