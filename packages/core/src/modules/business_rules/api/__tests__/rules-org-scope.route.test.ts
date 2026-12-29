/** @jest-environment node */

import { describe, it, expect, beforeEach, jest } from '@jest/globals'
import { createMockCache, createMockContainer, createMockEntityManager } from './test-helpers'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_A = '22222222-2222-4222-8222-222222222222'
const ORG_B = '33333333-3333-4333-8333-333333333333'
const RULE_A_ID = '44444444-4444-4444-8444-444444444444'
const RULE_B_ID = '55555555-5555-4555-8555-555555555555'

const mockGetAuthFromRequest = jest.fn<(...args: unknown[]) => Promise<unknown>>()
const mockEm = createMockEntityManager()
const mockCache = createMockCache()
const mockLoadAcl = jest.fn<(...args: unknown[]) => Promise<unknown>>()
const mockUserHasAllFeatures = jest.fn<(...args: unknown[]) => Promise<boolean>>()

const mockContainer = createMockContainer(mockEm, mockCache, {
  loadAcl: mockLoadAcl,
  userHasAllFeatures: mockUserHasAllFeatures,
})

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => mockGetAuthFromRequest(...args),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => mockContainer),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    locale: 'en',
    dict: {},
    t: (_key: string, fallback?: string) => fallback ?? _key,
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  })),
}))

import { GET, PUT, DELETE } from '../rules/route'

describe('Business Rules API org isolation (#13899: home org A, limited role on org B)', () => {
  const ruleA = {
    id: RULE_A_ID,
    ruleId: 'BR_ORG_A',
    ruleName: 'Org A Rule',
    ruleType: 'GUARD',
    entityType: 'Order',
    conditionExpression: { field: 'status', operator: '=', value: 'NEW' },
    tenantId: TENANT_ID,
    organizationId: ORG_A,
    enabled: true,
    priority: 100,
    version: 1,
    deletedAt: null,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    updatedAt: new Date('2026-01-01T00:00:00Z'),
  }
  const ruleB = {
    ...ruleA,
    id: RULE_B_ID,
    ruleId: 'BR_ORG_B',
    ruleName: 'Org B Rule',
    organizationId: ORG_B,
  }

  beforeEach(() => {
    jest.clearAllMocks()
    mockCache.clearAll()
    mockUserHasAllFeatures.mockResolvedValue(true)
    // User's home org in JWT is ORG_A, but their role is strictly scoped to ORG_B.
    mockGetAuthFromRequest.mockResolvedValue({
      sub: 'user-a-limited-to-b',
      tenantId: TENANT_ID,
      orgId: ORG_A,
      roles: ['org-b-manager'],
      isSuperAdmin: false,
    })
    mockLoadAcl.mockResolvedValue({
      isSuperAdmin: false,
      features: ['business_rules.view', 'business_rules.manage'],
      organizations: [ORG_B],
    })
    mockEm.find.mockImplementation(async (Entity: { name?: string }) => {
      if (Entity?.name === 'Organization') {
        return [
          { id: ORG_A, isActive: true, descendantIds: [] },
          { id: ORG_B, isActive: true, descendantIds: [] },
        ]
      }
      return []
    })
  })

  it.each([
    ['with org B selected', { Cookie: `om_selected_org=${ORG_B}` }],
    ['with no organization cookie selected', {}],
  ])('lists only org B rules (%s) and never falls back to home org A', async (_label, headers) => {
    mockEm.findAndCount.mockResolvedValue([[ruleB], 1])

    const res = await GET(new Request('http://localhost/api/business_rules/rules', { headers }))

    expect(res.status).toBe(200)
    expect(mockEm.findAndCount).toHaveBeenCalledTimes(1)
    const where = mockEm.findAndCount.mock.calls[0]?.[1] as Record<string, unknown>
    expect(where.tenantId).toBe(TENANT_ID)
    expect(where.organizationId).toBe(ORG_B)
    const body = (await res.json()) as { items: Array<{ id: string }> }
    expect(body.items.map((item) => item.id)).toEqual([RULE_B_ID])
  })

  it('rejects selecting home org A with 422 and expires the cookie on GET', async () => {
    const res = await GET(
      new Request('http://localhost/api/business_rules/rules', {
        headers: { Cookie: `om_selected_org=${ORG_A}` },
      }),
    )

    expect(res.status).toBe(422)
    expect(await res.json()).toMatchObject({ code: 'organization_selection_invalid' })
    expect(res.headers.get('set-cookie')).toContain('om_selected_org=;')
    expect(mockEm.findAndCount).not.toHaveBeenCalled()
  })

  it('rejects explicitly empty organization scope with 403 on GET', async () => {
    mockLoadAcl.mockResolvedValueOnce({
      isSuperAdmin: false,
      features: ['business_rules.view'],
      organizations: [],
    })

    const res = await GET(new Request('http://localhost/api/business_rules/rules'))

    expect(res.status).toBe(403)
    expect(mockEm.findAndCount).not.toHaveBeenCalled()
  })

  it('allows superadmin all-organizations view on GET without forcing a single org filter', async () => {
    mockGetAuthFromRequest.mockResolvedValueOnce({
      sub: 'superadmin-1',
      tenantId: TENANT_ID,
      orgId: null,
      roles: ['superadmin'],
      isSuperAdmin: true,
    })
    mockLoadAcl.mockResolvedValueOnce({
      isSuperAdmin: true,
      features: ['*'],
      organizations: null,
    })
    mockEm.findAndCount.mockResolvedValueOnce([[ruleA, ruleB], 2])

    const res = await GET(new Request('http://localhost/api/business_rules/rules'))

    expect(res.status).toBe(200)
    const where = mockEm.findAndCount.mock.calls[0]?.[1] as Record<string, unknown>
    expect(where.tenantId).toBe(TENANT_ID)
    expect(where.organizationId).toBeUndefined()
  })

  it('returns 404 when attempting to update org A rule while authorized only for org B', async () => {
    mockEm.findOne.mockImplementation(async (_entity: unknown, where: Record<string, unknown>) => {
      if (where.id === RULE_A_ID && where.organizationId === ORG_A) return ruleA
      return null
    })

    const res = await PUT(
      new Request('http://localhost/api/business_rules/rules', {
        method: 'PUT',
        headers: {
          'content-type': 'application/json',
          Cookie: `om_selected_org=${ORG_B}`,
        },
        body: JSON.stringify({ id: RULE_A_ID, ruleName: 'Hijacked A' }),
      }),
    )

    expect(res.status).toBe(404)
    expect(mockEm.findOne).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ id: RULE_A_ID, tenantId: TENANT_ID, organizationId: ORG_B }),
      undefined,
    )
    expect(mockEm.flush).not.toHaveBeenCalled()
  })

  it('returns 404 when attempting to delete org A rule while authorized only for org B', async () => {
    mockEm.findOne.mockImplementation(async (_entity: unknown, where: Record<string, unknown>) => {
      if (where.id === RULE_A_ID && where.organizationId === ORG_A) return ruleA
      return null
    })

    const res = await DELETE(
      new Request(`http://localhost/api/business_rules/rules?id=${RULE_A_ID}`, {
        method: 'DELETE',
        headers: { Cookie: `om_selected_org=${ORG_B}` },
      }),
    )

    expect(res.status).toBe(404)
    expect(mockEm.findOne).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ id: RULE_A_ID, tenantId: TENANT_ID, organizationId: ORG_B }),
      undefined,
    )
    expect(mockEm.flush).not.toHaveBeenCalled()
  })

  it('allows deleting org B rule when authorized for org B', async () => {
    const ownedB = { ...ruleB }
    mockEm.findOne.mockImplementation(async (_entity: unknown, where: Record<string, unknown>) => {
      if (where.id === RULE_B_ID && where.organizationId === ORG_B) return ownedB
      return null
    })

    const res = await DELETE(
      new Request(`http://localhost/api/business_rules/rules?id=${RULE_B_ID}`, {
        method: 'DELETE',
        headers: { Cookie: `om_selected_org=${ORG_B}` },
      }),
    )

    expect(res.status).toBe(200)
    expect(ownedB.deletedAt).toBeInstanceOf(Date)
    expect(mockEm.flush).toHaveBeenCalledTimes(1)
  })
})
