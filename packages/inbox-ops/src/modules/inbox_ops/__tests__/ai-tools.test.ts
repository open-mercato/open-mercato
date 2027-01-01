/** @jest-environment node */

const mockFindOneWithDecryption = jest.fn()
const mockExecuteAction = jest.fn()
const mockResolveOptionalEventBus = jest.fn()
const mockRunWithCacheTenant = jest.fn(async (_tenantId: string, fn: () => Promise<unknown>) => fn())
const mockResolveCache = jest.fn()
const mockInvalidateCountsCache = jest.fn()

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOneWithDecryption(...args),
  findWithDecryption: jest.fn(),
}))

jest.mock('@open-mercato/inbox-ops/modules/inbox_ops/lib/executionEngine', () => ({
  executeAction: (...args: unknown[]) => mockExecuteAction(...args),
}))

jest.mock('@open-mercato/inbox-ops/modules/inbox_ops/lib/eventBus', () => ({
  resolveOptionalEventBus: (...args: unknown[]) => mockResolveOptionalEventBus(...args),
}))

jest.mock('@open-mercato/cache', () => ({
  runWithCacheTenant: (...args: unknown[]) => mockRunWithCacheTenant(...args),
}))

jest.mock('@open-mercato/inbox-ops/modules/inbox_ops/lib/cache', () => ({
  resolveCache: (...args: unknown[]) => mockResolveCache(...args),
  invalidateCountsCache: (...args: unknown[]) => mockInvalidateCountsCache(...args),
}))

import aiTools from '../ai-tools'

describe('inbox_ops aiTools', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockExecuteAction.mockResolvedValue({
      success: true,
      createdEntityId: 'entity-1',
      createdEntityType: 'catalog_product',
    })
    mockResolveOptionalEventBus.mockReturnValue(null)
    mockInvalidateCountsCache.mockResolvedValue(undefined)
  })

  it('invalidates counts cache inside tenant cache context after accepting an action', async () => {
    const em = {
      fork: jest.fn(),
    }
    em.fork.mockReturnValue(em)

    const cache = {
      deleteByTags: jest.fn(),
    }

    const container = {
      resolve: jest.fn((token: string) => {
        if (token === 'em') return em
        throw new Error(`Unknown token: ${token}`)
      }),
    }

    mockFindOneWithDecryption.mockResolvedValueOnce({
      id: 'action-1',
      proposalId: 'proposal-1',
      status: 'pending',
      requiredFeature: null,
      payload: {},
    })
    mockResolveCache.mockReturnValue(cache)

    const tool = aiTools.find((candidate) => candidate.name === 'inbox_ops_accept_action')
    if (!tool) {
      throw new Error('Accept action tool not found')
    }

    const result = await tool.handler(
      { proposalId: 'proposal-1', actionId: 'action-1' } as never,
      {
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        userId: 'user-1',
        container: container as never,
        userFeatures: ['inbox_ops.proposals.manage'],
        isSuperAdmin: false,
      },
    )

    expect(result).toEqual({
      ok: true,
      createdEntityId: 'entity-1',
      createdEntityType: 'catalog_product',
    })
    expect(mockRunWithCacheTenant).toHaveBeenCalledWith('tenant-1', expect.any(Function))
    expect(mockInvalidateCountsCache).toHaveBeenCalledWith(cache, 'tenant-1')
  })

  it.each(['pending', 'processing'])('reports a conflict when a %s action loses its claim', async (status) => {
    const em = { fork: jest.fn() }
    em.fork.mockReturnValue(em)
    const container = { resolve: jest.fn((name: string) => name === 'em' ? em : null) }
    mockFindOneWithDecryption.mockResolvedValueOnce({
      id: 'action-1', actionType: 'create_order', proposalId: 'proposal-1', status, payload: {},
    })
    mockExecuteAction.mockResolvedValueOnce({ success: false, statusCode: 409 })
    const tool = aiTools.find((candidate) => candidate.name === 'inbox_ops_accept_action')
    if (!tool) throw new Error('Accept action tool not found')
    const result = await tool.handler(
      { proposalId: 'proposal-1', actionId: 'action-1' } as never,
      {
        tenantId: 'tenant-1', organizationId: 'org-1', userId: 'user-1', container: container as never,
        userFeatures: ['inbox_ops.proposals.manage'], isSuperAdmin: false,
      },
    )
    expect(result).toMatchObject({ status: 'conflict' })
    expect(mockInvalidateCountsCache).not.toHaveBeenCalled()
  })

  it('accepts action-required features granted via wildcard ACL', async () => {
    const em = {
      fork: jest.fn(),
    }
    em.fork.mockReturnValue(em)

    const container = {
      resolve: jest.fn((token: string) => {
        if (token === 'em') return em
        throw new Error(`Unknown token: ${token}`)
      }),
    }

    mockFindOneWithDecryption.mockResolvedValueOnce({
      id: 'action-1',
      proposalId: 'proposal-1',
      status: 'pending',
      requiredFeature: 'catalog.products.manage',
      payload: {},
    })

    const tool = aiTools.find((candidate) => candidate.name === 'inbox_ops_accept_action')
    if (!tool) {
      throw new Error('Accept action tool not found')
    }

    const result = await tool.handler(
      { proposalId: 'proposal-1', actionId: 'action-1' } as never,
      {
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        userId: 'user-1',
        container: container as never,
        userFeatures: ['catalog.*'],
        isSuperAdmin: false,
      },
    )

    expect(result).toEqual({
      ok: true,
      createdEntityId: 'entity-1',
      createdEntityType: 'catalog_product',
    })
  })

  it('loadBeforeRecord previews pending/failed actions and returns null when already executed or unauthorized', async () => {
    const PROPOSAL_ID = '11111111-1111-4111-8111-111111111111'
    const ACTION_ID = '22222222-2222-4222-8222-222222222222'
    const em = { fork: jest.fn() }
    em.fork.mockReturnValue(em)
    const container = {
      resolve: jest.fn((token: string) => {
        if (token === 'em') return em
        throw new Error(`Unknown token: ${token}`)
      }),
    }
    const tool = aiTools.find((candidate) => candidate.name === 'inbox_ops_accept_action')
    if (!tool) throw new Error('Accept action tool not found')
    const updatedAt = new Date('2026-06-03T10:00:00.000Z')
    const baseCtx = {
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      userId: 'user-1',
      container: container as never,
      userFeatures: ['inbox_ops.proposals.manage', 'catalog.*'],
      isSuperAdmin: false,
    }

    mockFindOneWithDecryption.mockResolvedValueOnce({
      id: ACTION_ID,
      proposalId: PROPOSAL_ID,
      actionType: 'create_product',
      description: 'Create widget',
      status: 'pending',
      requiredFeature: 'catalog.products.manage',
      updatedAt,
    })
    const preview = await tool.loadBeforeRecord!(
      { proposalId: PROPOSAL_ID, actionId: ACTION_ID } as never,
      baseCtx,
    )
    expect(preview).toMatchObject({
      recordId: ACTION_ID,
      entityType: 'inbox_ops.proposal_action',
      recordVersion: updatedAt.toISOString(),
      operation: 'accept',
      before: { status: 'pending' },
      after: {
        status: 'executed',
        actionType: 'create_product',
        description: 'Create widget',
        proposalId: PROPOSAL_ID,
        requiredFeature: 'catalog.products.manage',
      },
    })

    // Already executed -> null
    mockFindOneWithDecryption.mockResolvedValueOnce({
      id: ACTION_ID,
      proposalId: PROPOSAL_ID,
      actionType: 'create_product',
      status: 'executed',
      requiredFeature: null,
      updatedAt,
    })
    await expect(
      tool.loadBeforeRecord!({ proposalId: PROPOSAL_ID, actionId: ACTION_ID } as never, baseCtx),
    ).resolves.toBeNull()

    // Missing required feature -> null
    mockFindOneWithDecryption.mockResolvedValueOnce({
      id: ACTION_ID,
      proposalId: PROPOSAL_ID,
      actionType: 'create_order',
      status: 'pending',
      requiredFeature: 'sales.orders.manage',
      updatedAt,
    })
    await expect(
      tool.loadBeforeRecord!({ proposalId: PROPOSAL_ID, actionId: ACTION_ID } as never, baseCtx),
    ).resolves.toBeNull()
  })
})
