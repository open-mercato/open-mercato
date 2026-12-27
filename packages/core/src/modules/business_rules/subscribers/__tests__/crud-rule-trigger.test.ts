import handler, { metadata } from '../crud-rule-trigger'

jest.mock('../../lib/rule-engine', () => ({
  executeRules: jest.fn(async () => ({
    allowed: true,
    executedRules: [],
    totalExecutionTime: 0,
    errors: [],
  })),
  resolveBusinessRuleDiscoveryCache: jest.fn(() => null),
  resolveBusinessRuleRbacService: jest.fn(() => undefined),
}))

import { executeRules, resolveBusinessRuleDiscoveryCache, resolveBusinessRuleRbacService } from '../../lib/rule-engine'
const executeRulesMock = executeRules as jest.MockedFunction<typeof executeRules>
const resolveBusinessRuleDiscoveryCacheMock = resolveBusinessRuleDiscoveryCache as jest.MockedFunction<typeof resolveBusinessRuleDiscoveryCache>
const resolveBusinessRuleRbacServiceMock = resolveBusinessRuleRbacService as jest.MockedFunction<typeof resolveBusinessRuleRbacService>

describe('business_rules crud-rule-trigger subscriber', () => {
  const mockEm = {} as any

  function makeCtx(
    eventName?: string,
    scope: { tenantId?: string | null; organizationId?: string | null } = {
      tenantId: 't1',
      organizationId: 'o1',
    },
  ) {
    return {
      resolve: jest.fn((name: string) => {
        if (name === 'em') return mockEm
        return null
      }),
      eventName,
      ...scope,
    }
  }

  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('has wildcard event subscription with persistent flag', () => {
    expect(metadata.event).toBe('*')
    expect(metadata.persistent).toBe(true)
    expect(metadata.id).toBe('business_rules:crud-rule-trigger')
  })

  it('calls executeRules for a CRUD event with trusted subscriber context scope', async () => {
    await handler(
      { id: 'person-1' },
      makeCtx('customers.person.created'),
    )
    expect(executeRulesMock).toHaveBeenCalledWith(mockEm, {
      entityType: 'customers.person',
      eventType: 'created',
      entityId: 'person-1',
      data: { id: 'person-1' },
      tenantId: 't1',
      organizationId: 'o1',
    }, { cache: null })
    expect(resolveBusinessRuleDiscoveryCacheMock).toHaveBeenCalled()
  })

  it('prefers trimmed payload.id and falls back to payload.entityId', async () => {
    await handler(
      { id: '  record-1  ', entityId: 'entity-1' },
      makeCtx('customers.person.updated'),
    )
    expect(executeRulesMock).toHaveBeenLastCalledWith(mockEm, expect.objectContaining({
      entityId: 'record-1',
    }), { cache: null })

    await handler(
      { id: '   ', entityId: '  entity-2  ' },
      makeCtx('customers.person.updated'),
    )
    expect(executeRulesMock).toHaveBeenLastCalledWith(mockEm, expect.objectContaining({
      entityId: 'entity-2',
    }), { cache: null })
  })

  it('omits entityId when payload id and entityId are absent, non-string, blank, or exceed 255 chars', async () => {
    await handler({ id: '', entityId: 123 }, makeCtx('customers.company.updated'))
    expect(executeRulesMock).toHaveBeenLastCalledWith(mockEm, {
      entityType: 'customers.company',
      eventType: 'updated',
      data: { id: '', entityId: 123 },
      tenantId: 't1',
      organizationId: 'o1',
    }, { cache: null })

    const overlong = 'x'.repeat(256)
    await handler({ id: overlong, entityId: 'fallback-ok' }, makeCtx('customers.company.updated'))
    expect(executeRulesMock).toHaveBeenLastCalledWith(mockEm, expect.objectContaining({
      entityId: 'fallback-ok',
    }), { cache: null })
  })

  it('passes the subscriber container rbacService to executeRules', async () => {
    const rbacService = { loadAcl: jest.fn() } as any
    resolveBusinessRuleRbacServiceMock.mockReturnValueOnce(rbacService)
    const ctx = makeCtx('customers.person.created')
    await handler({ id: 'person-1' }, ctx)
    expect(resolveBusinessRuleRbacServiceMock).toHaveBeenCalledWith(ctx.resolve)
    expect(executeRulesMock).toHaveBeenCalledWith(mockEm, expect.anything(), { cache: null, rbacService })
  })

  it('does not trust payload tenant scope over subscriber context scope', async () => {
    await handler(
      { tenantId: 'spoofed-tenant', organizationId: 'spoofed-org', id: 'person-1' },
      makeCtx('customers.person.created', { tenantId: 'trusted-tenant', organizationId: 'trusted-org' }),
    )
    expect(executeRulesMock).toHaveBeenCalledWith(mockEm, expect.objectContaining({
      data: { tenantId: 'spoofed-tenant', organizationId: 'spoofed-org', id: 'person-1' },
      tenantId: 'trusted-tenant',
      organizationId: 'trusted-org',
    }), { cache: null })
  })

  it('skips excluded internal events', async () => {
    for (const event of ['query_index.updated', 'search.reindex', 'cache.invalidated', 'business_rules.rule.created', 'workflows.instance.completed']) {
      await handler({}, makeCtx(event))
    }
    expect(executeRulesMock).not.toHaveBeenCalled()
  })

  it('skips events without trusted tenantId or organizationId context', async () => {
    await handler({ tenantId: 't1', organizationId: 'o1' }, makeCtx('customers.person.created', { tenantId: 't1' }))
    await handler({ tenantId: 't1', organizationId: 'o1' }, makeCtx('customers.person.created', { organizationId: 'o1' }))
    await handler({ tenantId: 't1', organizationId: 'o1' }, makeCtx('customers.person.created', {}))
    expect(executeRulesMock).not.toHaveBeenCalled()
  })

  it('skips when eventName is missing', async () => {
    await handler({ tenantId: 't1', organizationId: 'o1' }, makeCtx(undefined))
    expect(executeRulesMock).not.toHaveBeenCalled()
  })

  it('skips events with fewer than 3 dot-separated parts', async () => {
    await handler({ tenantId: 't1', organizationId: 'o1' }, makeCtx('system.ping'))
    expect(executeRulesMock).not.toHaveBeenCalled()
  })

  it('does not throw when executeRules fails', async () => {
    executeRulesMock.mockRejectedValueOnce(new Error('DB down'))
    await expect(
      handler({ tenantId: 't1', organizationId: 'o1' }, makeCtx('sales.order.created')),
    ).resolves.toBeUndefined()
  })
})
