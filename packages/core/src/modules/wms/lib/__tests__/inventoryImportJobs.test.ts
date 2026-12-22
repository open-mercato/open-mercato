import { setTimeout as wait } from 'node:timers/promises'
import { asValue, createContainer } from 'awilix'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import type { InventoryImportApplyInput } from '../../data/validators'
import { enqueueInventoryImport, type InventoryImportJobPayload } from '../inventoryImportJobs'

const mockEnqueue = jest.fn(async (_payload: InventoryImportJobPayload) => 'queued')

jest.mock('@open-mercato/queue', () => ({
  createModuleQueue: () => ({ enqueue: mockEnqueue }),
}))
jest.mock('node:timers/promises', () => ({ setTimeout: jest.fn() }))
jest.mock('@open-mercato/shared/lib/db/advisoryLock', () => ({
  withAdvisoryXactLock: (em: unknown, _key: string, work: (em: unknown) => Promise<unknown>) => work(em),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string, fallback?: string) => fallback ?? key }),
}))
jest.mock('@open-mercato/shared/lib/logger', () => ({ createLogger: () => ({ error: jest.fn() }) }))

const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const userId = '33333333-3333-4333-8333-333333333333'
const jobId = '44444444-4444-4444-8444-444444444444'
const input: InventoryImportApplyInput = {
  tenantId,
  organizationId,
  performedBy: userId,
  importBatchId: '55555555-5555-4555-8555-555555555555',
  continueOnError: true,
  mode: 'additive',
  rows: [{
    rowNumber: 1,
    warehouseId: '66666666-6666-4666-8666-666666666666',
    locationId: '77777777-7777-4777-8777-777777777777',
    catalogVariantId: '88888888-8888-4888-8888-888888888888',
    quantity: 1,
    delta: 1,
  }],
}

function createContext(status: 'failed' | 'running') {
  const failJob = jest.fn(async () => ({ status }))
  const container = createContainer().register({
    em: asValue({}),
    progressService: asValue({
      getActiveJobs: async () => [],
      getRecentlyCompletedJobs: async () => [],
      createJob: async () => ({ id: jobId }),
      failJob,
    }),
  })
  const ctx: CommandRuntimeContext = {
    container,
    auth: { sub: userId, tenantId, orgId: organizationId },
    organizationScope: null,
    selectedOrganizationId: organizationId,
    organizationIds: [organizationId],
  }
  return { ctx, failJob }
}

describe('inventory import queue publication', () => {
  beforeEach(() => {
    jest.mocked(wait).mockReset()
    mockEnqueue.mockReset()
  })

  it('clears the deadline after the queue acknowledges the job', async () => {
    const { ctx, failJob } = createContext('failed')
    mockEnqueue.mockResolvedValue('queued')
    jest.mocked(wait).mockImplementation(() => new Promise(() => {}))

    await expect(enqueueInventoryImport(ctx, input)).resolves.toBe(jobId)

    expect(mockEnqueue).toHaveBeenCalledWith({ progressJobId: jobId, input })
    expect(jest.mocked(wait).mock.calls[0]?.[2]?.signal?.aborted).toBe(true)
    expect(failJob).not.toHaveBeenCalled()
  })

  it('fences a pending import when queue publication times out', async () => {
    const { ctx, failJob } = createContext('failed')
    mockEnqueue.mockImplementation(() => new Promise(() => {}))
    jest.mocked(wait).mockResolvedValue(undefined)

    await expect(enqueueInventoryImport(ctx, input)).rejects.toMatchObject({ status: 503 })

    expect(failJob).toHaveBeenCalledWith(jobId, {
      errorMessage: 'Import failed.',
      nonRestartable: true,
      onlyFromPending: true,
    }, { tenantId, organizationId, userId })
  })

  it('returns the original id if the worker has already started after a delayed acknowledgement', async () => {
    const { ctx, failJob } = createContext('running')
    mockEnqueue.mockImplementation(() => new Promise(() => {}))
    jest.mocked(wait).mockResolvedValue(undefined)

    await expect(enqueueInventoryImport(ctx, input)).resolves.toBe(jobId)
    expect(failJob).toHaveBeenCalledTimes(1)
  })
})
