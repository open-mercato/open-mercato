const mockFilterIds = jest.fn()
const mockCreateRecordReadGuard = jest.fn()

jest.mock('@open-mercato/shared/lib/crud/cache', () => ({
  invalidateCrudCache: jest.fn().mockResolvedValue(undefined),
}))

jest.mock('@open-mercato/queue', () => ({
  createModuleQueue: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/redis/connection', () => ({
  getRedisUrl: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/access/route', () => ({
  createRecordReadGuard: (...args: unknown[]) => mockCreateRecordReadGuard(...args),
}))

import type { AwilixContainer } from 'awilix'
import { systemAccessSubject } from '@open-mercato/shared/lib/access/subject'
import type { AccessSubject } from '@open-mercato/shared/lib/access/types'
import {
  BULK_DEALS_ACCESS_DENIED_MESSAGE,
  bulkUpdateDealOwnerWithProgress,
  bulkUpdateDealStageWithProgress,
  resolveBulkDealsAccessSubject,
} from '../bulkDeals'

const scope = { organizationId: 'org-1', tenantId: 'tenant-1', userId: 'user-1' }

function buildContainer(execute: jest.Mock): AwilixContainer {
  return {
    resolve: jest.fn((name: string) => {
      if (name === 'commandBus') return { execute }
      if (name === 'progressService') {
        return {
          startJob: jest.fn().mockResolvedValue(undefined),
          updateProgress: jest.fn().mockResolvedValue(undefined),
          completeJob: jest.fn().mockResolvedValue(undefined),
        }
      }
      return undefined
    }),
  } as unknown as AwilixContainer
}

describe('bulk deal access subject', () => {
  let observedSubject: AccessSubject | null = null

  beforeEach(() => {
    jest.clearAllMocks()
    observedSubject = null
    mockCreateRecordReadGuard.mockImplementation((_container: unknown, resolveSubject: () => AccessSubject) => {
      observedSubject = resolveSubject()
      return { filterIds: mockFilterIds }
    })
  })

  test('falls back to the job owner as principal', () => {
    expect(resolveBulkDealsAccessSubject(scope)).toEqual({
      kind: 'principal',
      userId: 'user-1',
      tenantId: 'tenant-1',
      apiKeyId: null,
      requiredFeatures: ['customers.deals.manage'],
      effectiveOrganizationId: 'org-1',
    })
    expect(resolveBulkDealsAccessSubject({ ...scope, userId: null })).toEqual(
      systemAccessSubject('tenant-1', 'customers-deals-bulk-update'),
    )
  })

  test('updates only deals the carried subject can read', async () => {
    const execute = jest.fn().mockResolvedValue({ result: { dealId: 'deal-1' } })
    mockFilterIds.mockResolvedValue(['deal-1'])
    const carried = systemAccessSubject('tenant-1', 'carried')

    const summary = await bulkUpdateDealOwnerWithProgress({
      container: buildContainer(execute),
      progressJobId: 'job-1',
      ids: ['deal-1', 'deal-2'],
      ownerUserId: 'owner-1',
      scope,
      accessSubject: carried,
    })

    expect(observedSubject).toBe(carried)
    expect(mockFilterIds).toHaveBeenCalledWith('customers:customer_deal', ['deal-1', 'deal-2'])
    expect(execute).toHaveBeenCalledTimes(1)
    expect(summary).toEqual({
      affectedCount: 1,
      failedCount: 1,
      failedItems: [{ id: 'deal-2', message: BULK_DEALS_ACCESS_DENIED_MESSAGE }],
    })
  })

  test('passes the carried principal as command ctx.auth so write, restriction, owner and field rules run', async () => {
    const execute = jest.fn().mockResolvedValue({ result: { dealId: 'deal-1' } })
    const stageExecute = jest.fn().mockResolvedValue([{ id: 'stage-1' }])
    mockFilterIds.mockResolvedValue(['deal-1'])
    const container = {
      resolve: jest.fn((name: string) => {
        if (name === 'commandBus') return { execute }
        if (name === 'em') return { getConnection: () => ({ execute: stageExecute }) }
        if (name === 'progressService') {
          return {
            startJob: jest.fn().mockResolvedValue(undefined),
            updateProgress: jest.fn().mockResolvedValue(undefined),
            completeJob: jest.fn().mockResolvedValue(undefined),
          }
        }
        return undefined
      }),
    } as unknown as AwilixContainer

    const carriedPrincipal: AccessSubject = {
      kind: 'principal',
      userId: 'user-1',
      tenantId: 'tenant-1',
      apiKeyId: 'key-1',
      requiredFeatures: ['customers.deals.manage'],
      effectiveOrganizationId: 'org-1',
    }

    await bulkUpdateDealStageWithProgress({
      container,
      progressJobId: 'job-stage',
      ids: ['deal-1'],
      pipelineStageId: 'stage-1',
      scope,
      accessSubject: carriedPrincipal,
    })

    expect(execute).toHaveBeenCalledWith('customers.deals.update', expect.objectContaining({
      ctx: expect.objectContaining({
        auth: {
          sub: 'api_key:key-1',
          tenantId: 'tenant-1',
          orgId: 'org-1',
          userId: 'user-1',
          isApiKey: true,
          keyId: 'key-1',
        },
      }),
    }))

    execute.mockClear()
    await bulkUpdateDealOwnerWithProgress({
      container,
      progressJobId: 'job-owner',
      ids: ['deal-1'],
      ownerUserId: 'user-2',
      scope,
    })

    expect(execute).toHaveBeenCalledWith('customers.deals.update', expect.objectContaining({
      ctx: expect.objectContaining({
        auth: {
          sub: 'user-1',
          tenantId: 'tenant-1',
          orgId: 'org-1',
          userId: 'user-1',
        },
      }),
    }))
  })
})
