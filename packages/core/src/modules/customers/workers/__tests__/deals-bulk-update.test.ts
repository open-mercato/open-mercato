/** @jest-environment node */

import type { JobContext, QueuedJob } from '@open-mercato/queue'
import { forbidden } from '@open-mercato/shared/lib/crud/errors'
import type {
  CustomersDealsBulkUpdateOwnerJobPayload,
  CustomersDealsBulkUpdateStageJobPayload,
} from '../../lib/bulkDeals'

const createRequestContainerMock = jest.fn()
const bulkUpdateDealOwnerWithProgressMock = jest.fn()
const bulkUpdateDealStageWithProgressMock = jest.fn()
const reportErrorMock = jest.fn()

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: (...args: unknown[]) => createRequestContainerMock(...args),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError: reportErrorMock }),
}))

jest.mock('../../lib/bulkDeals', () => {
  const actual = jest.requireActual('../../lib/bulkDeals')
  return {
    ...actual,
    bulkUpdateDealOwnerWithProgress: (...args: unknown[]) => bulkUpdateDealOwnerWithProgressMock(...args),
    bulkUpdateDealStageWithProgress: (...args: unknown[]) => bulkUpdateDealStageWithProgressMock(...args),
  }
})

import handleOwner from '../deals-bulk-update-owner'
import handleStage from '../deals-bulk-update-stage'

const jobCtx = {} as JobContext

describe('customers bulk deal update workers', () => {
  const failJobMock = jest.fn()
  const container = {
    resolve: jest.fn((name: string) => {
      if (name === 'progressService') return { failJob: failJobMock }
      return undefined
    }),
  }

  beforeEach(() => {
    jest.clearAllMocks()
    createRequestContainerMock.mockResolvedValue(container)
    failJobMock.mockResolvedValue(undefined)
    bulkUpdateDealOwnerWithProgressMock.mockResolvedValue({ affectedCount: 1, failedCount: 0, failedItems: [] })
    bulkUpdateDealStageWithProgressMock.mockResolvedValue({ affectedCount: 1, failedCount: 0, failedItems: [] })
  })

  it('redacts [internal] error messages and uses null userId for API-key jobs when failing progress', async () => {
    const internalErr = new Error('[internal] Customers bulk deal update received invalid API key subject')
    bulkUpdateDealOwnerWithProgressMock.mockRejectedValueOnce(internalErr)

    await expect(handleOwner({
      id: 'q-1',
      payload: {
        progressJobId: 'job-1',
        ids: ['deal-1'],
        ownerUserId: null,
        scope: {
          tenantId: 'tenant-1',
          organizationId: 'org-1',
          userId: 'api_key:key-1',
        },
      },
      createdAt: new Date().toISOString(),
    } as QueuedJob<CustomersDealsBulkUpdateOwnerJobPayload>, jobCtx)).rejects.toBe(internalErr)

    expect(failJobMock).toHaveBeenCalledWith(
      'job-1',
      { errorMessage: 'Bulk deal owner update failed' },
      { tenantId: 'tenant-1', organizationId: 'org-1', userId: null },
    )
  })

  it('skips progressService.failJob when scope tenant or organization is missing', async () => {
    const scopeErr = new Error('[internal] Customers bulk deal update requires tenant, organization and user scope')
    bulkUpdateDealStageWithProgressMock.mockRejectedValueOnce(scopeErr)

    await expect(handleStage({
      id: 'q-2',
      payload: {
        progressJobId: 'job-2',
        ids: ['deal-1'],
        pipelineStageId: 'stage-1',
        scope: {
          tenantId: '',
          organizationId: 'org-1',
          userId: 'user-1',
        },
      },
      createdAt: new Date().toISOString(),
    } as QueuedJob<CustomersDealsBulkUpdateStageJobPayload>, jobCtx)).rejects.toBe(scopeErr)

    expect(failJobMock).not.toHaveBeenCalled()
  })

  it('preserves and rethrows the original error while reporting telemetry when failJob itself throws', async () => {
    const originalErr = forbidden('Access denied')
    const failErr = new Error('db connection dropped')
    bulkUpdateDealStageWithProgressMock.mockRejectedValueOnce(originalErr)
    failJobMock.mockRejectedValueOnce(failErr)

    await expect(handleStage({
      id: 'q-3',
      payload: {
        progressJobId: 'job-3',
        ids: ['deal-1'],
        pipelineStageId: 'stage-1',
        scope: {
          tenantId: 'tenant-1',
          organizationId: 'org-1',
          userId: 'user-1',
        },
      },
      createdAt: new Date().toISOString(),
    } as QueuedJob<CustomersDealsBulkUpdateStageJobPayload>, jobCtx)).rejects.toBe(originalErr)

    expect(failJobMock).toHaveBeenCalledWith(
      'job-3',
      { errorMessage: 'Access denied' },
      { tenantId: 'tenant-1', organizationId: 'org-1', userId: 'user-1' },
    )
    expect(reportErrorMock).toHaveBeenCalledWith(failErr, {
      module: 'customers',
      code: 'customers.bulk_deal_stage_fail_job_failed',
      attributes: { progressJobId: 'job-3' },
    })
  })

  it('redacts raw non-CRUD runtime/SQL errors before writing progress_jobs.error_message', async () => {
    const rawDbErr = new Error('invalid input syntax for type uuid: "bad-id" in table customer_deals')
    bulkUpdateDealStageWithProgressMock.mockRejectedValueOnce(rawDbErr)

    await expect(handleStage({
      id: 'q-4',
      payload: {
        progressJobId: 'job-4',
        ids: ['deal-1'],
        pipelineStageId: 'stage-1',
        scope: {
          tenantId: 'tenant-1',
          organizationId: 'org-1',
          userId: 'user-1',
        },
      },
      createdAt: new Date().toISOString(),
    } as QueuedJob<CustomersDealsBulkUpdateStageJobPayload>, jobCtx)).rejects.toBe(rawDbErr)

    expect(failJobMock).toHaveBeenCalledWith(
      'job-4',
      { errorMessage: 'Bulk deal stage update failed' },
      { tenantId: 'tenant-1', organizationId: 'org-1', userId: 'user-1' },
    )
  })
})
