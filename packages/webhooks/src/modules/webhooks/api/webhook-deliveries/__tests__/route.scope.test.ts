/** @jest-environment node */

jest.mock('@open-mercato/cache', () => ({
  runWithCacheTenant: async (_tenantId: string | null, fn: () => Promise<unknown>) => fn(),
}), { virtual: true })

const resolveContainerValue = jest.fn()
const resolveTranslations = jest.fn(async () => ({
  translate: (_key: string, fallback: string) => fallback,
}))
const findWithDecryptionMock = jest.fn()
const resolveOrganizationScopeMock = jest.fn()
const tenantId = '11111111-1111-4111-8111-111111111111'
const homeOrgId = '22222222-2222-4222-8222-222222222222'
const selectedOrgId = '33333333-3333-4333-8333-333333333333'

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({ resolve: resolveContainerValue }),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: async () => ({
    sub: 'user-1',
    tenantId,
    orgId: homeOrgId,
    roles: ['admin'],
  }),
  getAuthFromCookies: async () => null,
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: (...args: unknown[]) => resolveOrganizationScopeMock(...args),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => findWithDecryptionMock(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: () => resolveTranslations(),
}))

import { GET } from '../route'

function makeQueryBuilder(items: unknown[] = []) {
  const qb = {
    where: jest.fn(() => qb),
    andWhere: jest.fn(() => qb),
    select: jest.fn(),
    orderBy: jest.fn(() => qb),
    limit: jest.fn(() => qb),
    offset: jest.fn(() => qb),
    getResultAndCount: jest.fn(async () => [items, items.length]),
  }
  return qb
}

describe('webhook delivery list organization scope', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    resolveOrganizationScopeMock.mockResolvedValue({
      tenantId,
      selectedId: homeOrgId,
      filterIds: [],
      allowedIds: [],
    })
  })

  it('returns an empty page before beforeList, cache, or entity-manager access', async () => {
    const response = await GET(new Request('http://localhost/api/webhook-deliveries?page=2&pageSize=25'))

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({
      items: [],
      total: 0,
      page: 2,
      pageSize: 25,
      totalPages: 0,
    })
    expect(resolveTranslations).not.toHaveBeenCalled()
    expect(resolveContainerValue).not.toHaveBeenCalled()
  })

  it('filters deliveries and webhook lookups by selected organization when selectedId != homeOrg (WHK-01)', async () => {
    const now = new Date('2026-06-01T10:00:00.000Z')
    const delivery = {
      id: '44444444-4444-4444-8444-444444444444',
      webhookId: '55555555-5555-4555-8555-555555555555',
      eventType: 'sales.order.created',
      messageId: 'msg-1',
      status: 'delivered',
      responseStatus: 200,
      errorMessage: null,
      attemptNumber: 1,
      maxAttempts: 5,
      targetUrl: 'https://example.com/hook',
      durationMs: 42,
      enqueuedAt: now,
      lastAttemptAt: now,
      deliveredAt: now,
      createdAt: now,
      tenantId,
      organizationId: selectedOrgId,
    }
    const qb = makeQueryBuilder([delivery])
    resolveOrganizationScopeMock.mockResolvedValue({
      tenantId,
      selectedId: selectedOrgId,
      filterIds: [selectedOrgId],
      allowedIds: [homeOrgId, selectedOrgId],
    })
    findWithDecryptionMock.mockResolvedValue([
      { id: delivery.webhookId, name: 'Selected Org Hook' },
    ])
    resolveContainerValue.mockImplementation((key: string) => {
      if (key === 'em') return { createQueryBuilder: () => qb }
      if (key === 'rbacService') return { userHasAllFeatures: jest.fn(async () => false) }
      return null
    })

    const response = await GET(new Request('http://localhost/api/webhook-deliveries?page=1&pageSize=20'))

    expect(response.status).toBe(200)
    expect(qb.andWhere).toHaveBeenCalledWith({ organizationId: { $in: [selectedOrgId] } })
    expect(qb.andWhere).not.toHaveBeenCalledWith({ organizationId: { $in: [homeOrgId, selectedOrgId] } })
    expect(findWithDecryptionMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({
        id: { $in: [delivery.webhookId] },
        tenantId,
        organizationId: { $in: [selectedOrgId] },
        deletedAt: null,
      }),
      { fields: ['id', 'name'] },
      { tenantId, organizationId: selectedOrgId },
    )
  })

  it('honors feature-bound filterIds subset in all-orgs view and passes null organizationId to findWithDecryption (WHK-01)', async () => {
    const now = new Date('2026-06-01T10:00:00.000Z')
    const delivery = {
      id: '44444444-4444-4444-8444-444444444445',
      webhookId: '55555555-5555-4555-8555-555555555556',
      eventType: 'sales.order.created',
      messageId: 'msg-2',
      status: 'delivered',
      responseStatus: 200,
      errorMessage: null,
      attemptNumber: 1,
      maxAttempts: 5,
      targetUrl: 'https://example.com/hook',
      durationMs: 25,
      enqueuedAt: now,
      lastAttemptAt: now,
      deliveredAt: now,
      createdAt: now,
      tenantId,
      organizationId: selectedOrgId,
    }
    const qb = makeQueryBuilder([delivery])
    resolveOrganizationScopeMock.mockResolvedValue({
      tenantId,
      selectedId: null,
      filterIds: [selectedOrgId],
      allowedIds: [homeOrgId, selectedOrgId],
    })
    findWithDecryptionMock.mockResolvedValue([
      { id: delivery.webhookId, name: 'Org B Hook' },
    ])
    resolveContainerValue.mockImplementation((key: string) => {
      if (key === 'em') return { createQueryBuilder: () => qb }
      if (key === 'rbacService') return { userHasAllFeatures: jest.fn(async () => false) }
      return null
    })

    const response = await GET(new Request('http://localhost/api/webhook-deliveries?page=1&pageSize=20'))

    expect(response.status).toBe(200)
    expect(qb.andWhere).toHaveBeenCalledWith({ organizationId: { $in: [selectedOrgId] } })
    expect(findWithDecryptionMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ organizationId: { $in: [selectedOrgId] } }),
      { fields: ['id', 'name'] },
      { tenantId, organizationId: null },
    )
  })

  it('fails closed returning empty page without querying DB when organizationScope is null', async () => {
    const createQueryBuilder = jest.fn()
    resolveOrganizationScopeMock.mockResolvedValue(null)
    resolveContainerValue.mockImplementation((key: string) => {
      if (key === 'em') return { createQueryBuilder }
      return null
    })

    const response = await GET(new Request('http://localhost/api/webhook-deliveries?page=1&pageSize=20'))

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({
      items: [],
      total: 0,
      page: 1,
      pageSize: 20,
      totalPages: 0,
    })
    expect(createQueryBuilder).not.toHaveBeenCalled()
    expect(findWithDecryptionMock).not.toHaveBeenCalled()
  })

  it('returns 422 and clears cookie when selectionRejected is true', async () => {
    resolveOrganizationScopeMock.mockResolvedValue({
      tenantId,
      selectedId: homeOrgId,
      filterIds: [homeOrgId],
      allowedIds: null,
      selectionRejected: true,
    })

    const response = await GET(new Request('http://localhost/api/webhook-deliveries?page=1&pageSize=20'))

    expect(response.status).toBe(422)
    expect(response.headers.get('set-cookie')).toContain('om_selected_org=;')
    expect(response.headers.get('set-cookie')).toContain('Max-Age=0')
    expect(resolveContainerValue).not.toHaveBeenCalled()
  })
})
