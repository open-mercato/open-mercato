/** @jest-environment node */

import type { AwilixContainer } from 'awilix'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'

const tenantId = '11111111-1111-4111-8111-111111111111'
const orgId = '22222222-2222-4222-8222-222222222222'
const otherOrgId = '33333333-3333-4333-8333-333333333333'

const em = {
  findAndCount: jest.fn(),
  find: jest.fn(),
} as { findAndCount: jest.Mock; find: jest.Mock }

const rbac = {
  loadAcl: jest.fn(),
}

const organizationScopeService = {
  resolveForRequest: jest.fn((input: Omit<Parameters<typeof resolveOrganizationScopeForRequest>[0], 'container'>) =>
    resolveOrganizationScopeForRequest({ ...input, container: container as unknown as AwilixContainer })),
}

const container = {
  resolve: jest.fn((name: string) => {
    if (name === 'em') return em
    if (name === 'rbacService') return rbac
    if (name === 'organizationScopeService') return organizationScopeService
    throw new Error(`Unexpected container resolve: ${name}`)
  }),
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => container),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(async () => ({
    sub: 'user-1',
    tenantId,
    orgId,
  })),
}))

import { GET, openApi } from '../route'

const makeRate = (i: number) => ({
  id: `00000000-0000-4000-8000-${i.toString().padStart(12, '0')}`,
  organizationId: orgId,
  tenantId,
  fromCurrencyCode: 'USD',
  toCurrencyCode: 'EUR',
  rate: (1 + i / 100).toFixed(6),
  date: new Date(`2026-01-${(i % 28 + 1).toString().padStart(2, '0')}T00:00:00.000Z`),
  source: 'TEST',
  type: i === 1 ? 'average' : null,
  externalReference: i === 1 ? '163/A/NBP/2026' : null,
  isActive: true,
  createdAt: new Date('2026-01-01T00:00:00.000Z'),
  updatedAt: new Date('2026-01-02T00:00:00.000Z'),
})

describe('GET /api/currencies/exchange-rates pagination', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    em.find.mockImplementation(async (_entity: unknown, filter: { id?: { $in?: string[] } }) => {
      const ids = Array.isArray(filter?.id?.$in) ? filter.id.$in : []
      return ids.map((id) => ({ id, descendantIds: [] }))
    })
    rbac.loadAcl.mockResolvedValue({ isSuperAdmin: false, organizations: [orgId, otherOrgId] })
  })

  it('retains arbitrary legacy rate types in responses and their documented schema', async () => {
    em.findAndCount.mockResolvedValue([[{ ...makeRate(1), type: 'legacy-custom-type' }], 1])
    const response = await GET(new Request('http://localhost/api/currencies/exchange-rates'))
    const body = await response.json() as { items: Array<{ type: string | null }> }
    expect(body.items[0].type).toBe('legacy-custom-type')
    const schema = openApi.methods?.GET?.responses?.find((item) => item.status === 200)?.schema
    expect(schema?.safeParse(body).success).toBe(true)
  })

  it('pushes limit and offset to findAndCount instead of slicing in memory', async () => {
    em.findAndCount.mockResolvedValue([[makeRate(1)], 5_000])
    const res = await GET(
      new Request('http://localhost/api/currencies/exchange-rates?page=10&pageSize=20'),
    )
    expect(em.findAndCount).toHaveBeenCalledTimes(1)
    const [entity, where, options] = em.findAndCount.mock.calls[0]
    expect(entity).toBeDefined()
    expect(where).toEqual(
      expect.objectContaining({ tenantId, organizationId: orgId, deletedAt: null }),
    )
    expect(options).toEqual(
      expect.objectContaining({
        orderBy: { date: 'DESC' },
        limit: 20,
        offset: 180,
      }),
    )
    expect(res.status).toBe(200)
    const body = (await res.json()) as { items: unknown[]; total: number; page: number; pageSize: number; totalPages: number }
    expect(body.total).toBe(5_000)
    expect(body.page).toBe(10)
    expect(body.pageSize).toBe(20)
    expect(body.totalPages).toBe(250)
  })

  it('respects sortField when passed', async () => {
    em.findAndCount.mockResolvedValue([[], 0])
    await GET(
      new Request('http://localhost/api/currencies/exchange-rates?page=1&pageSize=50&sortField=fromCurrencyCode&sortDir=asc'),
    )
    const options = em.findAndCount.mock.calls[0][2]
    expect(options.orderBy).toEqual({ fromCurrencyCode: 'ASC' })
    expect(options.limit).toBe(50)
    expect(options.offset).toBe(0)
  })

  it('returns the rows that findAndCount produced without applying any JS slice', async () => {
    const rates = [makeRate(1), makeRate(2)]
    em.findAndCount.mockResolvedValue([rates, 2])
    const res = await GET(
      new Request('http://localhost/api/currencies/exchange-rates?page=1&pageSize=50'),
    )
    const body = (await res.json()) as { items: { id: string }[] }
    expect(body.items.map((it) => it.id)).toEqual(rates.map((r) => r.id))
  })

  it('scopes the read to the organization selected through the om_selected_org cookie', async () => {
    em.findAndCount.mockResolvedValue([[], 0])
    await GET(
      new Request('http://localhost/api/currencies/exchange-rates?page=1&pageSize=50', {
        headers: { cookie: `om_selected_org=${otherOrgId}` },
      }),
    )
    expect(em.findAndCount.mock.calls[0][1]).toEqual(
      expect.objectContaining({ organizationId: otherOrgId }),
    )
    expect(organizationScopeService.resolveForRequest).toHaveBeenCalledWith(
      expect.objectContaining({ auth: expect.objectContaining({ tenantId, orgId }), request: expect.any(Request) }),
    )
  })

  it('filters and serializes average-rate provenance', async () => {
    em.findAndCount.mockResolvedValue([[makeRate(1)], 1])
    const res = await GET(new Request('http://localhost/api/currencies/exchange-rates?type=average'))

    expect(em.findAndCount.mock.calls[0][1]).toEqual(expect.objectContaining({ type: 'average' }))
    const body = (await res.json()) as { items: Array<{ type: string | null; externalReference: string | null }> }
    expect(body.items[0]).toEqual(expect.objectContaining({
      type: 'average',
      externalReference: '163/A/NBP/2026',
    }))
  })
})
