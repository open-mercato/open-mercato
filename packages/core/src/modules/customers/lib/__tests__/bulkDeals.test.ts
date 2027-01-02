const mockInvalidateCrudCache = jest.fn().mockResolvedValue(undefined)

jest.mock('@open-mercato/shared/lib/crud/cache', () => ({
  invalidateCrudCache: mockInvalidateCrudCache,
}))

jest.mock('@open-mercato/queue', () => ({
  createModuleQueue: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/redis/connection', () => ({
  getRedisUrl: jest.fn(),
}))

import type { AwilixContainer } from 'awilix'
import { getCurrentCacheTenant } from '@open-mercato/cache'
import {
  CommandBus,
  commandRegistry,
  type CommandHandler,
  type CommandRuntimeContext,
} from '@open-mercato/shared/lib/commands'
import { registerCommandInterceptors } from '@open-mercato/shared/lib/commands/command-interceptor-store'
import { normalizeAuthorUserId } from '@open-mercato/shared/lib/commands/helpers'
import { ensureOrganizationScope, ensureTenantScope } from '@open-mercato/shared/lib/commands/scope'
import {
  bulkUpdateDealOwnerWithProgress,
  bulkUpdateDealStageWithProgress,
} from '../bulkDeals'

describe('customers deal bulk update helpers', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('updates stages through the command bus and invalidates updated deal caches in tenant scope', async () => {
    const execute = jest.fn().mockResolvedValue({ result: { dealId: 'deal-1' } })
    const startJob = jest.fn().mockResolvedValue(undefined)
    const updateProgress = jest.fn().mockResolvedValue(undefined)
    const completeJob = jest.fn().mockResolvedValue(undefined)
    const stageExecute = jest.fn().mockResolvedValue([{ id: 'stage-1' }])

    const container = {
      resolve: jest.fn((name: string) => {
        if (name === 'commandBus') return { execute }
        if (name === 'progressService') return { startJob, updateProgress, completeJob }
        if (name === 'em') return { getConnection: () => ({ execute: stageExecute }) }
        if (name === 'rbacService') return { userHasAllFeatures: jest.fn().mockResolvedValue(true) }
        return undefined
      }),
    } as unknown as AwilixContainer

    const observedTenants: Array<string | null> = []
    mockInvalidateCrudCache.mockImplementation(async () => {
      observedTenants.push(getCurrentCacheTenant())
    })

    const summary = await bulkUpdateDealStageWithProgress({
      container,
      progressJobId: 'job-1',
      ids: ['deal-1', 'deal-2'],
      pipelineStageId: 'stage-1',
      scope: {
        organizationId: 'org-1',
        tenantId: 'tenant-1',
        userId: 'user-1',
      },
    })

    expect(summary).toEqual({ affectedCount: 2, failedCount: 0, failedItems: [] })
    expect(execute).toHaveBeenNthCalledWith(1, 'customers.deals.update', {
      input: { id: 'deal-1', pipelineStageId: 'stage-1' },
      ctx: expect.objectContaining({
        auth: {
          sub: 'user-1',
          tenantId: 'tenant-1',
          orgId: 'org-1',
          isSuperAdmin: false,
        },
        tenantId: 'tenant-1',
        selectedOrganizationId: 'org-1',
        organizationIds: ['org-1'],
      }),
      skipCacheInvalidation: true,
    })
    expect(execute).toHaveBeenNthCalledWith(2, 'customers.deals.update', {
      input: { id: 'deal-2', pipelineStageId: 'stage-1' },
      ctx: expect.objectContaining({
        auth: {
          sub: 'user-1',
          tenantId: 'tenant-1',
          orgId: 'org-1',
          isSuperAdmin: false,
        },
        tenantId: 'tenant-1',
        selectedOrganizationId: 'org-1',
        organizationIds: ['org-1'],
      }),
      skipCacheInvalidation: true,
    })
    expect(mockInvalidateCrudCache).toHaveBeenCalledTimes(2)
    expect(observedTenants).toEqual(['tenant-1', 'tenant-1'])
    expect(completeJob).toHaveBeenCalledWith(
      'job-1',
      { resultSummary: { affectedCount: 2, failedCount: 0, failedItems: [] } },
      { tenantId: 'tenant-1', organizationId: 'org-1', userId: 'user-1' },
    )
  })

  it('records per-row failures and only invalidates successfully updated owner changes', async () => {
    const execute = jest
      .fn()
      .mockResolvedValueOnce({ result: { dealId: 'deal-1' } })
      .mockRejectedValueOnce(new Error('locked'))
    const startJob = jest.fn().mockResolvedValue(undefined)
    const updateProgress = jest.fn().mockResolvedValue(undefined)
    const completeJob = jest.fn().mockResolvedValue(undefined)
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined)

    const container = {
      resolve: jest.fn((name: string) => {
        if (name === 'commandBus') return { execute }
        if (name === 'progressService') return { startJob, updateProgress, completeJob }
        if (name === 'rbacService') return { userHasAllFeatures: jest.fn().mockResolvedValue(true) }
        return undefined
      }),
    } as unknown as AwilixContainer

    try {
      const summary = await bulkUpdateDealOwnerWithProgress({
        container,
        progressJobId: 'job-2',
        ids: ['deal-1', 'deal-2'],
        ownerUserId: null,
        scope: {
          organizationId: 'org-1',
          tenantId: 'tenant-1',
          userId: 'user-1',
        },
      })

      expect(summary).toEqual({
        affectedCount: 1,
        failedCount: 1,
        failedItems: [{ id: 'deal-2', message: 'locked' }],
      })
      expect(mockInvalidateCrudCache).toHaveBeenCalledTimes(1)
      expect(mockInvalidateCrudCache).toHaveBeenCalledWith(
        container,
        'customers.deal',
        { id: 'deal-1', organizationId: 'org-1', tenantId: 'tenant-1' },
        'tenant-1',
        'bulk-update-owner:customers.deals',
        ['customers.deals'],
      )
      expect(completeJob).toHaveBeenCalledWith(
        'job-2',
        {
          resultSummary: {
            affectedCount: 1,
            failedCount: 1,
            failedItems: [{ id: 'deal-2', message: 'locked' }],
          },
        },
        { tenantId: 'tenant-1', organizationId: 'org-1', userId: 'user-1' },
      )
    } finally {
      warn.mockRestore()
    }
  })

  it('rejects bulk stage update when the target stage is not found in tenant scope', async () => {
    const execute = jest.fn()
    const startJob = jest.fn().mockResolvedValue(undefined)
    const updateProgress = jest.fn().mockResolvedValue(undefined)
    const completeJob = jest.fn().mockResolvedValue(undefined)
    const stageExecute = jest.fn().mockResolvedValue([])

    const container = {
      resolve: jest.fn((name: string) => {
        if (name === 'commandBus') return { execute }
        if (name === 'progressService') return { startJob, updateProgress, completeJob }
        if (name === 'em') return { getConnection: () => ({ execute: stageExecute }) }
        if (name === 'rbacService') return { userHasAllFeatures: jest.fn().mockResolvedValue(true) }
        return undefined
      }),
    } as unknown as AwilixContainer

    await expect(
      bulkUpdateDealStageWithProgress({
        container,
        progressJobId: 'job-3',
        ids: ['deal-1'],
        pipelineStageId: 'stage-missing',
        scope: { organizationId: 'org-1', tenantId: 'tenant-1', userId: 'user-1' },
      }),
    ).rejects.toThrow(/Pipeline stage stage-missing does not exist/)

    expect(execute).not.toHaveBeenCalled()
    expect(startJob).not.toHaveBeenCalled()
    expect(completeJob).not.toHaveBeenCalled()
  })

  it('pre-flights stage existence against customer_pipeline_stages (regression: must not query customer_dictionary_entries)', async () => {
    const execute = jest.fn().mockResolvedValue({ result: { dealId: 'deal-1' } })
    const startJob = jest.fn().mockResolvedValue(undefined)
    const updateProgress = jest.fn().mockResolvedValue(undefined)
    const completeJob = jest.fn().mockResolvedValue(undefined)
    const stageExecute = jest.fn().mockResolvedValue([{ id: 'stage-1' }])

    const container = {
      resolve: jest.fn((name: string) => {
        if (name === 'commandBus') return { execute }
        if (name === 'progressService') return { startJob, updateProgress, completeJob }
        if (name === 'em') return { getConnection: () => ({ execute: stageExecute }) }
        if (name === 'rbacService') return { userHasAllFeatures: jest.fn().mockResolvedValue(true) }
        return undefined
      }),
    } as unknown as AwilixContainer

    await bulkUpdateDealStageWithProgress({
      container,
      progressJobId: 'job-table-check',
      ids: ['deal-1'],
      pipelineStageId: 'stage-1',
      scope: { organizationId: 'org-1', tenantId: 'tenant-1', userId: 'user-1' },
    })

    expect(stageExecute).toHaveBeenCalledTimes(1)
    const sql = String(stageExecute.mock.calls[0][0])
    expect(sql).toContain('customer_pipeline_stages')
    expect(sql).not.toContain('customer_dictionary_entries')
    expect(stageExecute.mock.calls[0][1]).toEqual(['stage-1', 'tenant-1', 'org-1'])
  })

  it('captures per-failure messages in failedItems for stage updates', async () => {
    const execute = jest
      .fn()
      .mockResolvedValueOnce({ result: { dealId: 'deal-1' } })
      .mockRejectedValueOnce(new Error('not found'))
    const startJob = jest.fn().mockResolvedValue(undefined)
    const updateProgress = jest.fn().mockResolvedValue(undefined)
    const completeJob = jest.fn().mockResolvedValue(undefined)
    const stageExecute = jest.fn().mockResolvedValue([{ id: 'stage-1' }])
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined)

    const container = {
      resolve: jest.fn((name: string) => {
        if (name === 'commandBus') return { execute }
        if (name === 'progressService') return { startJob, updateProgress, completeJob }
        if (name === 'em') return { getConnection: () => ({ execute: stageExecute }) }
        if (name === 'rbacService') return { userHasAllFeatures: jest.fn().mockResolvedValue(true) }
        return undefined
      }),
    } as unknown as AwilixContainer

    try {
      const summary = await bulkUpdateDealStageWithProgress({
        container,
        progressJobId: 'job-4',
        ids: ['deal-1', 'deal-2'],
        pipelineStageId: 'stage-1',
        scope: { organizationId: 'org-1', tenantId: 'tenant-1', userId: 'user-1' },
      })

      expect(summary).toEqual({
        affectedCount: 1,
        failedCount: 1,
        failedItems: [{ id: 'deal-2', message: 'not found' }],
      })
    } finally {
      warn.mockRestore()
    }
  })

  it('propagates API-key auth metadata and enforces tenant/org scope on the command context', async () => {
    const execute = jest.fn().mockResolvedValue({ result: { dealId: 'deal-1' } })
    const startJob = jest.fn().mockResolvedValue(undefined)
    const updateProgress = jest.fn().mockResolvedValue(undefined)
    const completeJob = jest.fn().mockResolvedValue(undefined)
    const keyUuid = '11111111-1111-4111-8111-111111111111'

    const container = {
      resolve: jest.fn((name: string) => {
        if (name === 'commandBus') return { execute }
        if (name === 'progressService') return { startJob, updateProgress, completeJob }
        if (name === 'rbacService') return { userHasAllFeatures: jest.fn().mockResolvedValue(true) }
        return undefined
      }),
    } as unknown as AwilixContainer

    await bulkUpdateDealOwnerWithProgress({
      container,
      progressJobId: 'job-api-key',
      ids: ['deal-1'],
      ownerUserId: null,
      scope: {
        organizationId: 'org-1',
        tenantId: 'tenant-1',
        userId: `api_key:${keyUuid}`,
      },
    })

    const ctx = execute.mock.calls[0][1].ctx as CommandRuntimeContext
    expect(ctx.auth).toEqual({
      sub: `api_key:${keyUuid}`,
      tenantId: 'tenant-1',
      orgId: 'org-1',
      isSuperAdmin: false,
      isApiKey: true,
      keyId: keyUuid,
    })
    expect(ctx.tenantId).toBe('tenant-1')
    expect(normalizeAuthorUserId(null, ctx.auth)).toBeNull()
    expect(completeJob).toHaveBeenCalledWith(
      'job-api-key',
      { resultSummary: { affectedCount: 1, failedCount: 0, failedItems: [] } },
      { tenantId: 'tenant-1', organizationId: 'org-1', userId: null },
    )
    expect(() => ensureTenantScope(ctx, 'tenant-1')).not.toThrow()
    expect(() => ensureOrganizationScope(ctx, 'org-1')).not.toThrow()
    expect(() => ensureTenantScope(ctx, 'tenant-2')).toThrow(expect.objectContaining({ status: 404 }))
    expect(() => ensureOrganizationScope(ctx, 'org-2')).toThrow(expect.objectContaining({ status: 403 }))
  })

  it('fails closed when rbacService is absent from the container', async () => {
    const execute = jest.fn()
    const startJob = jest.fn()
    const container = {
      resolve: jest.fn((name: string) => {
        if (name === 'commandBus') return { execute }
        if (name === 'progressService') return { startJob }
        return undefined
      }),
    } as unknown as AwilixContainer

    await expect(
      bulkUpdateDealOwnerWithProgress({
        container,
        progressJobId: 'job-no-rbac',
        ids: ['deal-1'],
        ownerUserId: null,
        scope: { organizationId: 'org-1', tenantId: 'tenant-1', userId: 'user-1' },
      }),
    ).rejects.toMatchObject({ status: 403 })

    expect(startJob).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()
  })

  it('bypasses RBAC cache via userHasAllFeaturesWithEntityManager and rejects soft-deleted or unconfirmed users', async () => {
    const execute = jest.fn().mockResolvedValue({ result: { dealId: 'deal-1' } })
    const startJob = jest.fn().mockResolvedValue(undefined)
    const updateProgress = jest.fn().mockResolvedValue(undefined)
    const completeJob = jest.fn().mockResolvedValue(undefined)
    const findOne = jest.fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: 'user-live' })
    const freshEm = { findOne }
    const em = { fork: jest.fn(() => freshEm) }
    const userHasAllFeaturesWithEntityManager = jest.fn().mockResolvedValue(true)

    const container = {
      resolve: jest.fn((name: string) => {
        if (name === 'commandBus') return { execute }
        if (name === 'progressService') return { startJob, updateProgress, completeJob }
        if (name === 'em') return em
        if (name === 'rbacService') return { userHasAllFeaturesWithEntityManager }
        return undefined
      }),
    } as unknown as AwilixContainer

    await expect(
      bulkUpdateDealOwnerWithProgress({
        container,
        progressJobId: 'job-deleted-user',
        ids: ['deal-1'],
        ownerUserId: null,
        scope: { organizationId: 'org-1', tenantId: 'tenant-1', userId: 'user-deleted' },
      }),
    ).rejects.toMatchObject({ status: 403 })

    expect(userHasAllFeaturesWithEntityManager).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()

    await expect(
      bulkUpdateDealOwnerWithProgress({
        container,
        progressJobId: 'job-live-user',
        ids: ['deal-1'],
        ownerUserId: null,
        scope: { organizationId: 'org-1', tenantId: 'tenant-1', userId: 'user-live' },
      }),
    ).resolves.toEqual({ affectedCount: 1, failedCount: 0, failedItems: [] })

    expect(findOne).toHaveBeenCalledWith(
      expect.anything(),
      { id: 'user-live', deletedAt: null, isConfirmed: true },
      { fields: ['id'], disableIdentityMap: true },
    )
    expect(userHasAllFeaturesWithEntityManager).toHaveBeenCalledWith(
      freshEm,
      'user-live',
      ['customers.deals.manage'],
      { tenantId: 'tenant-1', organizationId: 'org-1' },
    )
  })

  it('rejects expired or deleted-owner API-key jobs when live EntityManager authorization runs', async () => {
    const execute = jest.fn()
    const startJob = jest.fn()
    const keyId = '11111111-1111-4111-8111-111111111111'
    const findOne = jest.fn()
      // 1st attempt: expired API key
      .mockResolvedValueOnce({
        id: keyId,
        tenantId: 'tenant-1',
        expiresAt: new Date(Date.now() - 60_000),
      })
      // 2nd attempt: regular API key whose createdBy user was soft-deleted
      .mockResolvedValueOnce({
        id: keyId,
        tenantId: 'tenant-1',
        expiresAt: null,
        createdBy: 'deleted-creator-id',
      })
      .mockResolvedValueOnce(null)
    const freshEm = { findOne }
    const em = { fork: jest.fn(() => freshEm) }
    const userHasAllFeaturesWithEntityManager = jest.fn().mockResolvedValue(true)

    const container = {
      resolve: jest.fn((name: string) => {
        if (name === 'commandBus') return { execute }
        if (name === 'progressService') return { startJob }
        if (name === 'em') return em
        if (name === 'rbacService') return { userHasAllFeaturesWithEntityManager }
        return undefined
      }),
    } as unknown as AwilixContainer

    await expect(
      bulkUpdateDealOwnerWithProgress({
        container,
        progressJobId: 'job-expired-key',
        ids: ['deal-1'],
        ownerUserId: null,
        scope: { organizationId: 'org-1', tenantId: 'tenant-1', userId: `api_key:${keyId}` },
      }),
    ).rejects.toMatchObject({ status: 403 })

    await expect(
      bulkUpdateDealOwnerWithProgress({
        container,
        progressJobId: 'job-deleted-key-creator',
        ids: ['deal-1'],
        ownerUserId: null,
        scope: { organizationId: 'org-1', tenantId: 'tenant-1', userId: `api_key:${keyId}` },
      }),
    ).rejects.toMatchObject({ status: 403 })

    expect(userHasAllFeaturesWithEntityManager).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()
  })

  it.each([
    ['missing user', { organizationId: 'org-1', tenantId: 'tenant-1', userId: null }],
    ['blank user', { organizationId: 'org-1', tenantId: 'tenant-1', userId: '   ' }],
    ['missing tenant', { organizationId: 'org-1', tenantId: '', userId: 'user-1' }],
    ['missing organization', { organizationId: '  ', tenantId: 'tenant-1', userId: 'user-1' }],
  ])('fails closed before starting a job when %s scope is missing', async (_label, scope) => {
    const execute = jest.fn()
    const startJob = jest.fn()
    const stageExecute = jest.fn().mockResolvedValue([{ id: 'stage-1' }])
    const container = {
      resolve: jest.fn((name: string) => {
        if (name === 'commandBus') return { execute }
        if (name === 'progressService') return { startJob }
        if (name === 'em') return { getConnection: () => ({ execute: stageExecute }) }
        return undefined
      }),
    } as unknown as AwilixContainer

    await expect(
      bulkUpdateDealOwnerWithProgress({
        container,
        progressJobId: 'job-missing-scope',
        ids: ['deal-1'],
        ownerUserId: null,
        scope,
      }),
    ).rejects.toThrow('[internal] Customers bulk deal update requires tenant, organization and user scope')

    await expect(
      bulkUpdateDealStageWithProgress({
        container,
        progressJobId: 'job-missing-scope-stage',
        ids: ['deal-1'],
        pipelineStageId: 'stage-1',
        scope,
      }),
    ).rejects.toThrow('[internal] Customers bulk deal update requires tenant, organization and user scope')

    expect(execute).not.toHaveBeenCalled()
    expect(startJob).not.toHaveBeenCalled()
    expect(stageExecute).not.toHaveBeenCalled()
  })

  it.each(['api_key:', 'api_key:foo:bar', 'api_key:bad key'])(
    'rejects malformed API key subject %s before starting a job',
    async (badSubject) => {
      const execute = jest.fn()
      const startJob = jest.fn()
      const container = {
        resolve: jest.fn((name: string) => {
          if (name === 'commandBus') return { execute }
          if (name === 'progressService') return { startJob }
          return undefined
        }),
      } as unknown as AwilixContainer

      await expect(
        bulkUpdateDealOwnerWithProgress({
          container,
          progressJobId: 'job-bad-key',
          ids: ['deal-1'],
          ownerUserId: null,
          scope: { organizationId: 'org-1', tenantId: 'tenant-1', userId: badSubject },
        }),
      ).rejects.toThrow('[internal] Customers bulk deal update received invalid API key subject')

      expect(execute).not.toHaveBeenCalled()
      expect(startJob).not.toHaveBeenCalled()
    },
  )

  it('re-verifies live RBAC permissions before probing stages or executing bulk deal updates', async () => {
    const execute = jest.fn()
    const startJob = jest.fn()
    const stageExecute = jest.fn().mockResolvedValue([{ id: 'stage-1' }])
    const userHasAllFeatures = jest.fn().mockResolvedValue(false)
    const container = {
      resolve: jest.fn((name: string) => {
        if (name === 'commandBus') return { execute }
        if (name === 'progressService') return { startJob }
        if (name === 'em') return { getConnection: () => ({ execute: stageExecute }) }
        if (name === 'rbacService') return { userHasAllFeatures }
        return undefined
      }),
    } as unknown as AwilixContainer

    await expect(
      bulkUpdateDealStageWithProgress({
        container,
        progressJobId: 'job-revoked-stage',
        ids: ['deal-1'],
        pipelineStageId: 'stage-1',
        scope: { organizationId: 'org-1', tenantId: 'tenant-1', userId: 'user-revoked' },
      }),
    ).rejects.toMatchObject({ status: 403 })

    expect(userHasAllFeatures).toHaveBeenCalledWith(
      'user-revoked',
      ['customers.deals.manage'],
      { tenantId: 'tenant-1', organizationId: 'org-1' },
    )
    expect(stageExecute).not.toHaveBeenCalled()
    expect(startJob).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()
  })

  it('passes requester auth to CommandBus interceptors, stage transition authors, and action logs', async () => {
    const actorUserId = '33333333-3333-4333-8333-333333333333'
    const tenantId = '11111111-1111-4111-8111-111111111111'
    const organizationId = '22222222-2222-4222-8222-222222222222'
    const previousHandler = commandRegistry.get('customers.deals.update')
    const loggedEntries: Array<Record<string, unknown>> = []
    const observedTransitionAuthors: Array<string | null> = []
    const observedInterceptorContexts: Array<{
      id: unknown
      auth: CommandRuntimeContext['auth']
    }> = []

    const testHandler: CommandHandler<Record<string, unknown>, { dealId: string }> = {
      id: 'customers.deals.update',
      execute(input, ctx) {
        observedTransitionAuthors.push(normalizeAuthorUserId(null, ctx.auth))
        return { dealId: String(input.id) }
      },
      buildLog({ result }) {
        return {
          actionLabel: 'Update deal',
          resourceKind: 'customers.deal',
          resourceId: result.dealId,
          tenantId,
          organizationId,
        }
      },
    }

    const commandBus = new CommandBus()
    const userHasAllFeatures = jest.fn().mockResolvedValue(true)
    const getGrantedFeatures = jest.fn().mockResolvedValue(['customers.deals.manage'])
    const actionLogService = {
      log: jest.fn(async (entry: Record<string, unknown>) => {
        loggedEntries.push(entry)
        return { id: `log-${loggedEntries.length}`, ...entry }
      }),
    }
    const startJob = jest.fn().mockResolvedValue(undefined)
    const updateProgress = jest.fn().mockResolvedValue(undefined)
    const completeJob = jest.fn().mockResolvedValue(undefined)
    const stageExecute = jest.fn().mockResolvedValue([{ id: 'stage-1' }])
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined)

    const services: Record<string, unknown> = {
      commandBus,
      progressService: { startJob, updateProgress, completeJob },
      em: { getConnection: () => ({ execute: stageExecute }) },
      rbacService: { userHasAllFeatures, getGrantedFeatures },
      actionLogService,
    }
    const container = {
      hasRegistration: jest.fn((name: string) => name in services),
      resolve: jest.fn((name: string) => services[name]),
    } as unknown as AwilixContainer

    try {
      commandRegistry.unregister('customers.deals.update')
      commandRegistry.register(testHandler)
      registerCommandInterceptors([{
        moduleId: 'test',
        interceptors: [{
          id: 'test.deals.bulk-actor-guard',
          targetCommand: 'customers.deals.update',
          features: ['customers.deals.manage'],
          async beforeExecute(input, context) {
            const dealId = (input as { id?: unknown }).id
            observedInterceptorContexts.push({ id: dealId, auth: context.auth })
            if (dealId === 'deal-blocked' && context.auth?.sub === actorUserId) {
              return { ok: false, statusCode: 403, message: 'blocked by actor rule' }
            }
            return { ok: true }
          },
        }],
      }])

      const summary = await bulkUpdateDealStageWithProgress({
        container,
        progressJobId: 'job-bus-actor',
        ids: ['deal-allowed', 'deal-blocked'],
        pipelineStageId: 'stage-1',
        scope: { organizationId, tenantId, userId: actorUserId },
      })

      expect(summary).toEqual({
        affectedCount: 1,
        failedCount: 1,
        failedItems: [{ id: 'deal-blocked', message: 'blocked by actor rule' }],
      })
      expect(getGrantedFeatures).toHaveBeenCalledWith(actorUserId, { tenantId, organizationId })
      expect(observedInterceptorContexts).toEqual([
        {
          id: 'deal-allowed',
          auth: { sub: actorUserId, tenantId, orgId: organizationId, isSuperAdmin: false },
        },
        {
          id: 'deal-blocked',
          auth: { sub: actorUserId, tenantId, orgId: organizationId, isSuperAdmin: false },
        },
      ])
      expect(observedTransitionAuthors).toEqual([actorUserId])
      expect(loggedEntries).toHaveLength(1)
      expect(loggedEntries[0]).toEqual(expect.objectContaining({
        commandId: 'customers.deals.update',
        actorUserId,
        tenantId,
        organizationId,
        resourceId: 'deal-allowed',
      }))
    } finally {
      registerCommandInterceptors([])
      commandRegistry.unregister('customers.deals.update')
      if (previousHandler) {
        commandRegistry.register(previousHandler)
      }
      warn.mockRestore()
    }
  })
})
