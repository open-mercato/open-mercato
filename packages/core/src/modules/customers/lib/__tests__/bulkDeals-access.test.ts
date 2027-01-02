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
  resolveBulkDealsAccessSubject,
} from '../bulkDeals'

const scope = { organizationId: 'org-1', tenantId: 'tenant-1', userId: 'user-1' }

function buildContainer(execute: jest.Mock): AwilixContainer {
  return {
    resolve: jest.fn((name: string) => {
      if (name === 'commandBus') return { execute }
      if (name === 'rbacService') return { userHasAllFeatures: jest.fn().mockResolvedValue(true) }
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
    expect(resolveBulkDealsAccessSubject({
      ...scope,
      userId: 'api_key:11111111-1111-4111-8111-111111111111',
    })).toEqual({
      kind: 'principal',
      userId: 'api_key:11111111-1111-4111-8111-111111111111',
      tenantId: 'tenant-1',
      apiKeyId: '11111111-1111-4111-8111-111111111111',
      requiredFeatures: ['customers.deals.manage'],
      effectiveOrganizationId: 'org-1',
    })
    expect(resolveBulkDealsAccessSubject({ ...scope, userId: null })).toEqual(
      systemAccessSubject('tenant-1', 'customers-deals-bulk-update'),
    )
  })

  test('updates only deals the matching carried principal subject can read', async () => {
    const execute = jest.fn().mockResolvedValue({ result: { dealId: 'deal-1' } })
    mockFilterIds.mockResolvedValue(['deal-1'])
    const carried: AccessSubject = {
      kind: 'principal',
      userId: 'user-1',
      tenantId: 'tenant-1',
      apiKeyId: null,
      requiredFeatures: ['customers.deals.manage'],
      effectiveOrganizationId: 'org-1',
    }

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

  test('ignores a forged or mismatched carried subject and derives the principal from scope', async () => {
    const execute = jest.fn().mockResolvedValue({ result: { dealId: 'deal-1' } })
    mockFilterIds.mockResolvedValue(['deal-1'])

    await bulkUpdateDealOwnerWithProgress({
      container: buildContainer(execute),
      progressJobId: 'job-forged-system',
      ids: ['deal-1'],
      ownerUserId: 'owner-1',
      scope,
      accessSubject: systemAccessSubject('tenant-1', 'forged-system'),
    })

    expect(observedSubject).toEqual({
      kind: 'principal',
      userId: 'user-1',
      tenantId: 'tenant-1',
      apiKeyId: null,
      requiredFeatures: ['customers.deals.manage'],
      effectiveOrganizationId: 'org-1',
    })

    await bulkUpdateDealOwnerWithProgress({
      container: buildContainer(execute),
      progressJobId: 'job-mismatched-user',
      ids: ['deal-1'],
      ownerUserId: 'owner-1',
      scope,
      accessSubject: {
        kind: 'principal',
        userId: 'other-user',
        tenantId: 'tenant-1',
        apiKeyId: null,
        requiredFeatures: ['customers.deals.manage'],
        effectiveOrganizationId: 'org-1',
      },
    })

    expect(observedSubject).toEqual({
      kind: 'principal',
      userId: 'user-1',
      tenantId: 'tenant-1',
      apiKeyId: null,
      requiredFeatures: ['customers.deals.manage'],
      effectiveOrganizationId: 'org-1',
    })
  })

  test('rejects a forged userId inside an API-key carried subject', async () => {
    const execute = jest.fn().mockResolvedValue({ result: { dealId: 'deal-1' } })
    mockFilterIds.mockResolvedValue(['deal-1'])
    const keyId = '11111111-1111-4111-8111-111111111111'
    const apiKeyScope = { organizationId: 'org-1', tenantId: 'tenant-1', userId: `api_key:${keyId}` }

    await bulkUpdateDealOwnerWithProgress({
      container: buildContainer(execute),
      progressJobId: 'job-forged-api-key-user',
      ids: ['deal-1'],
      ownerUserId: 'owner-1',
      scope: apiKeyScope,
      accessSubject: {
        kind: 'principal',
        userId: 'forged-admin-user-id',
        tenantId: 'tenant-1',
        apiKeyId: keyId,
        requiredFeatures: ['customers.deals.manage'],
        effectiveOrganizationId: 'org-1',
      },
    })

    expect(observedSubject).toEqual({
      kind: 'principal',
      userId: `api_key:${keyId}`,
      tenantId: 'tenant-1',
      apiKeyId: keyId,
      requiredFeatures: ['customers.deals.manage'],
      effectiveOrganizationId: 'org-1',
    })
  })
})
