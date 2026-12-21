/** @jest-environment node */

import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'

const tenantId = '11111111-1111-4111-8111-111111111111'
const orgId = '22222222-2222-4222-8222-222222222222'
const otherOrgId = '33333333-3333-4333-8333-333333333333'

const em = {
  findAndCount: jest.fn(),
} as { findAndCount: jest.Mock }

const resolveForRequestMock = jest.fn()
const resolveAuthorizedOrganizationIdForRequestMock = jest.fn(async () => orgId as string | null)

const organizationScopeService: {
  resolveForRequest: jest.Mock
  resolveAuthorizedOrganizationIdForRequest?: jest.Mock
} = {
  resolveForRequest: resolveForRequestMock,
  resolveAuthorizedOrganizationIdForRequest: resolveAuthorizedOrganizationIdForRequestMock,
}

const getAuthFromRequestMock = jest.fn(async () => ({
  sub: 'user-1',
  tenantId,
  orgId: orgId as string | null,
  isSuperAdmin: false,
}))

const container = {
  resolve: jest.fn((name: string) => {
    if (name === 'em') return em
    if (name === 'organizationScopeService') return organizationScopeService
    throw new Error(`Unexpected container resolve: ${name}`)
  }),
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => container),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => getAuthFromRequestMock(...args),
}))

import { GET } from '../route'

const makeRow = (i: number) => ({
  id: `00000000-0000-4000-8000-${i.toString().padStart(12, '0')}`,
  organizationId: orgId,
  tenantId,
  code: `C${i.toString().padStart(2, '0')}`,
  name: `Currency ${i}`,
  symbol: null,
  decimalPlaces: 2,
  thousandsSeparator: null,
  decimalSeparator: null,
  isBase: false,
  isActive: true,
  createdAt: new Date('2026-01-01T00:00:00.000Z'),
  updatedAt: new Date('2026-01-02T00:00:00.000Z'),
})

describe('GET /api/currencies/currencies pagination', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    organizationScopeService.resolveAuthorizedOrganizationIdForRequest = resolveAuthorizedOrganizationIdForRequestMock
    resolveAuthorizedOrganizationIdForRequestMock.mockResolvedValue(orgId)
    getAuthFromRequestMock.mockResolvedValue({
      sub: 'user-1',
      tenantId,
      orgId,
      isSuperAdmin: false,
    })
  })

  it('pushes limit and offset to findAndCount instead of slicing in memory', async () => {
    em.findAndCount.mockResolvedValue([[makeRow(1)], 137])
    const res = await GET(
      new Request('http://localhost/api/currencies/currencies?page=3&pageSize=25'),
    )
    expect(em.findAndCount).toHaveBeenCalledTimes(1)
    const [entity, where, options] = em.findAndCount.mock.calls[0]
    expect(entity).toBeDefined()
    expect(where).toEqual(
      expect.objectContaining({ tenantId, organizationId: orgId, deletedAt: null }),
    )
    expect(options).toEqual(
      expect.objectContaining({
        orderBy: { code: 'ASC' },
        limit: 25,
        offset: 50,
      }),
    )
    expect(res.status).toBe(200)
    const body = (await res.json()) as { items: unknown[]; total: number; page: number; pageSize: number; totalPages: number }
    expect(body.items).toHaveLength(1)
    expect(body.total).toBe(137)
    expect(body.page).toBe(3)
    expect(body.pageSize).toBe(25)
    expect(body.totalPages).toBe(Math.ceil(137 / 25))
  })

  it('respects sortField + sortDir when passed', async () => {
    em.findAndCount.mockResolvedValue([[], 0])
    await GET(
      new Request('http://localhost/api/currencies/currencies?page=1&pageSize=50&sortField=name&sortDir=desc'),
    )
    const options = em.findAndCount.mock.calls[0][2]
    expect(options.orderBy).toEqual({ name: 'DESC' })
    expect(options.limit).toBe(50)
    expect(options.offset).toBe(0)
  })

  it('returns the rows that findAndCount produced without applying any JS slice', async () => {
    const rows = [makeRow(1), makeRow(2), makeRow(3)]
    em.findAndCount.mockResolvedValue([rows, 3])
    const res = await GET(
      new Request('http://localhost/api/currencies/currencies?page=1&pageSize=50'),
    )
    const body = (await res.json()) as { items: { id: string }[] }
    expect(body.items.map((it) => it.id)).toEqual(rows.map((r) => r.id))
  })

  it('uses the authorized organization returned by organizationScopeService', async () => {
    resolveAuthorizedOrganizationIdForRequestMock.mockResolvedValue(otherOrgId)
    em.findAndCount.mockResolvedValue([[], 0])
    const res = await GET(
      new Request('http://localhost/api/currencies/currencies?page=1&pageSize=50'),
    )
    expect(res.status).toBe(200)
    expect(resolveAuthorizedOrganizationIdForRequestMock).toHaveBeenCalledWith(
      expect.objectContaining({
        auth: expect.objectContaining({ tenantId, orgId }),
        request: expect.any(Request),
        allowAllOrganizations: true,
      }),
    )
    expect(em.findAndCount).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ tenantId, organizationId: otherOrgId, deletedAt: null }),
      expect.anything(),
    )
  })

  it('surfaces CrudHttpError status, body, and headers from organizationScopeService', async () => {
    resolveAuthorizedOrganizationIdForRequestMock.mockRejectedValue(
      new CrudHttpError(
        422,
        { error: 'Invalid organization selection', code: 'organization_selection_invalid' },
        { headers: { 'set-cookie': 'om_selected_org=; Path=/; Max-Age=0; SameSite=Lax' } },
      ),
    )
    const res = await GET(
      new Request('http://localhost/api/currencies/currencies?page=1&pageSize=50'),
    )
    expect(res.status).toBe(422)
    expect(res.headers.get('set-cookie')).toContain('om_selected_org=')
    await expect(res.json()).resolves.toEqual({
      error: 'Invalid organization selection',
      code: 'organization_selection_invalid',
    })
    expect(em.findAndCount).not.toHaveBeenCalled()
  })

  it('falls back to resolveForRequest when resolveAuthorizedOrganizationIdForRequest is absent', async () => {
    organizationScopeService.resolveAuthorizedOrganizationIdForRequest = undefined
    resolveForRequestMock.mockResolvedValue({
      selectedId: otherOrgId,
      filterIds: [otherOrgId],
      allowedIds: [orgId, otherOrgId],
      tenantId,
    })
    em.findAndCount.mockResolvedValue([[], 0])

    const res = await GET(
      new Request('http://localhost/api/currencies/currencies?page=1&pageSize=50'),
    )
    expect(res.status).toBe(200)
    expect(resolveForRequestMock).toHaveBeenCalledWith(
      expect.objectContaining({
        auth: expect.objectContaining({ tenantId, orgId }),
        request: expect.any(Request),
      }),
    )
    expect(em.findAndCount).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ tenantId, organizationId: otherOrgId, deletedAt: null }),
      expect.anything(),
    )
  })

  it('returns 403 on empty scope and 422 with cookie clear on rejected selection in the fallback path', async () => {
    organizationScopeService.resolveAuthorizedOrganizationIdForRequest = undefined
    resolveForRequestMock.mockResolvedValueOnce({
      selectedId: null,
      filterIds: [],
      allowedIds: [],
      tenantId,
    })

    const forbiddenRes = await GET(
      new Request('http://localhost/api/currencies/currencies?page=1&pageSize=50'),
    )
    expect(forbiddenRes.status).toBe(403)
    expect(em.findAndCount).not.toHaveBeenCalled()

    resolveForRequestMock.mockResolvedValueOnce({
      selectedId: null,
      filterIds: [orgId],
      allowedIds: [orgId],
      tenantId,
      selectionRejected: true,
    })

    const invalidRes = await GET(
      new Request('http://localhost/api/currencies/currencies?page=1&pageSize=50'),
    )
    expect(invalidRes.status).toBe(422)
    expect(invalidRes.headers.get('set-cookie')).toContain('om_selected_org=;')
    await expect(invalidRes.json()).resolves.toEqual(
      expect.objectContaining({ code: 'organization_selection_invalid' }),
    )
    expect(em.findAndCount).not.toHaveBeenCalled()
  })

  it('allows tenant-wide superadmin reads in the fallback path when orgId is null', async () => {
    organizationScopeService.resolveAuthorizedOrganizationIdForRequest = undefined
    getAuthFromRequestMock.mockResolvedValue({
      sub: 'superadmin-1',
      tenantId,
      orgId: null,
      isSuperAdmin: true,
    })
    em.findAndCount.mockResolvedValue([[], 0])

    const res = await GET(
      new Request('http://localhost/api/currencies/currencies?page=1&pageSize=50'),
    )
    expect(res.status).toBe(200)
    expect(resolveForRequestMock).not.toHaveBeenCalled()
    expect(em.findAndCount).toHaveBeenCalledWith(
      expect.anything(),
      { tenantId, deletedAt: null },
      expect.anything(),
    )
  })
})
