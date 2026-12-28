import type { EntityManager } from '@mikro-orm/postgresql'
import type { QueuedJob } from '@open-mercato/queue'
import {
  RETENTION_PRUNE_QUEUE,
  type RetentionPrunePayload,
} from '@open-mercato/shared/lib/retention/prune'

const mockPruneInboxOpsOperationalData = jest.fn()
const mockReportTelemetryError = jest.fn()

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  reportTelemetryError: (...args: unknown[]) => mockReportTelemetryError(...args),
}))

jest.mock('../../lib/retention', () => {
  const actual = jest.requireActual('../../lib/retention')
  return {
    ...actual,
    pruneInboxOpsOperationalData: (...args: unknown[]) => mockPruneInboxOpsOperationalData(...args),
  }
})

import handle, {
  handleInboxOpsRetentionPruneJob,
  metadata,
} from '../retention-prune'
import {
  INBOX_OPS_MODULE_ID,
  INBOX_OPS_RETENTION_WORKER_ID,
} from '../../lib/retention'

function makeJob(payload: unknown): QueuedJob<RetentionPrunePayload> {
  return {
    id: 'job-inbox-ops-1',
    payload,
    createdAt: '2026-12-14T03:00:00.000Z',
  } as QueuedJob<RetentionPrunePayload>
}

describe('inbox_ops retention-prune worker', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('declares shared retention-prune queue metadata with concurrency 1', () => {
    expect(metadata).toEqual({
      queue: RETENTION_PRUNE_QUEUE,
      id: INBOX_OPS_RETENTION_WORKER_ID,
      concurrency: 1,
    })
  })

  it('returns immediately without resolving em for jobs targeting another module or invalid payloads', async () => {
    const resolve = jest.fn()
    const ctx = {
      jobId: 'job-1',
      attemptNumber: 1,
      queueName: RETENTION_PRUNE_QUEUE,
      resolve,
    }

    expect(await handleInboxOpsRetentionPruneJob(makeJob({ module: 'auth' }), ctx)).toBeNull()
    expect(await handleInboxOpsRetentionPruneJob(makeJob({}), ctx)).toBeNull()
    expect(await handleInboxOpsRetentionPruneJob(makeJob(null), ctx)).toBeNull()
    await handle(makeJob({ module: 'webhooks' }), ctx)

    expect(resolve).not.toHaveBeenCalled()
    expect(mockPruneInboxOpsOperationalData).not.toHaveBeenCalled()
  })

  it('forks the entity manager and runs pruneInboxOpsOperationalData for inbox_ops payloads', async () => {
    const forkedEm = { marker: 'forked-em' } as unknown as EntityManager
    const rootEm = { fork: jest.fn(() => forkedEm) } as unknown as EntityManager
    const ctx = {
      jobId: 'job-2',
      attemptNumber: 1,
      queueName: RETENTION_PRUNE_QUEUE,
      resolve: jest.fn((name: string) => {
        if (name === 'em') return rootEm
        throw new Error(`unexpected resolve(${name})`)
      }),
    }
    const expectedResult = {
      moduleId: INBOX_OPS_MODULE_ID,
      results: [],
      errors: [],
      totalAffected: 3,
      totalScanned: 3,
      totalBatches: 1,
      durationMs: 12,
      hasMore: false,
      continuationQueued: false,
    }
    mockPruneInboxOpsOperationalData.mockResolvedValue(expectedResult)

    const result = await handleInboxOpsRetentionPruneJob(
      makeJob({ module: INBOX_OPS_MODULE_ID }),
      ctx,
      { batchSize: 100, logReport: false },
    )

    expect(result).toBe(expectedResult)
    expect(rootEm.fork).toHaveBeenCalledTimes(1)
    expect(mockPruneInboxOpsOperationalData).toHaveBeenCalledWith(
      expect.objectContaining({
        em: forkedEm,
        batchSize: 100,
        logReport: false,
      }),
    )
  })

  it('catches and reports errors in the default handler so other modules on the shared queue are unaffected', async () => {
    const boom = new Error('em resolution failure')
    const ctx = {
      jobId: 'job-3',
      attemptNumber: 1,
      queueName: RETENTION_PRUNE_QUEUE,
      resolve: jest.fn(() => {
        throw boom
      }),
    }

    await expect(handle(makeJob({ module: INBOX_OPS_MODULE_ID }), ctx)).resolves.toBeUndefined()
    expect(mockReportTelemetryError).toHaveBeenCalledWith(boom, {
      module: INBOX_OPS_MODULE_ID,
      code: 'inbox_ops.retention_prune_failed',
    })
  })
})
