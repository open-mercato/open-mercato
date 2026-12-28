import type { EntityManager } from '@mikro-orm/postgresql'
import type { QueuedJob } from '@open-mercato/queue'
import {
  RETENTION_PRUNE_QUEUE,
  type RetentionPrunePayload,
} from '@open-mercato/shared/lib/retention/prune'
import {
  COMMUNICATION_CHANNELS_MODULE_ID,
  COMMUNICATION_CHANNELS_RETENTION_WORKER_ID,
  resetCommunicationChannelsRetentionContinuationQueueForTests,
} from '../../lib/retention'
import handle, {
  handleCommunicationChannelsRetentionPruneJob,
  metadata,
} from '../retention-prune'

function makeJob(payload: unknown): QueuedJob<RetentionPrunePayload> {
  return {
    id: 'job-comm-channels-ret-1',
    payload,
    createdAt: new Date().toISOString(),
  } as QueuedJob<RetentionPrunePayload>
}

describe('communication_channels retention-prune worker', () => {
  beforeEach(() => {
    resetCommunicationChannelsRetentionContinuationQueueForTests()
  })

  it('declares shared retention-prune queue metadata with concurrency 1', () => {
    expect(metadata).toEqual({
      queue: RETENTION_PRUNE_QUEUE,
      id: COMMUNICATION_CHANNELS_RETENTION_WORKER_ID,
      concurrency: 1,
    })
  })

  it('returns immediately without resolving em when payload targets another module or is invalid', async () => {
    const resolve = jest.fn()
    const ctx = {
      jobId: 'job-1',
      attemptNumber: 1,
      queueName: RETENTION_PRUNE_QUEUE,
      resolve,
    }

    await expect(
      handleCommunicationChannelsRetentionPruneJob(makeJob({ module: 'auth' }), ctx),
    ).resolves.toBeNull()
    await expect(
      handleCommunicationChannelsRetentionPruneJob(makeJob({}), ctx),
    ).resolves.toBeNull()
    await expect(
      handleCommunicationChannelsRetentionPruneJob(makeJob(null), ctx),
    ).resolves.toBeNull()
    await expect(handle(makeJob({ module: 'auth' }), ctx)).resolves.toBeUndefined()
    expect(resolve).not.toHaveBeenCalled()
  })

  it('forks em and runs communication_channels retention rules when payload matches (including scheduler envelope fields)', async () => {
    const execute = jest
      .fn()
      .mockResolvedValueOnce({ affectedRows: 4 })
      .mockResolvedValueOnce({ affectedRows: 2 })
    const forkedEm = {
      execute,
      transactional: jest.fn(async <T>(cb: (em: EntityManager) => Promise<T>) =>
        cb({ execute } as unknown as EntityManager),
      ),
    }
    const fork = jest.fn(() => forkedEm)
    const rootEm = { fork }
    const ctx = {
      jobId: 'job-2',
      attemptNumber: 1,
      queueName: RETENTION_PRUNE_QUEUE,
      resolve: <T = unknown>(name: string) => {
        if (name === 'em') return rootEm as unknown as T
        throw new Error(`unexpected resolve(${name})`)
      },
    }

    const result = await handleCommunicationChannelsRetentionPruneJob(
      makeJob({
        module: COMMUNICATION_CHANNELS_MODULE_ID,
        tenantId: null,
        organizationId: null,
        _idempotencyKey: 'sched-comm-channels-1',
      }),
      ctx,
      {
        env: {},
        continuationQueue: null,
        logReport: false,
      },
    )

    expect(fork).toHaveBeenCalledTimes(1)
    expect(result?.totalAffected).toBe(6)
    expect(result?.errors).toEqual([])
  })

  it('catches unexpected top-level failures in default handler so shared queue peers are never blocked', async () => {
    const ctx = {
      jobId: 'job-3',
      attemptNumber: 1,
      queueName: RETENTION_PRUNE_QUEUE,
      resolve: () => {
        throw new Error('container em missing')
      },
    }

    await expect(
      handle(makeJob({ module: COMMUNICATION_CHANNELS_MODULE_ID }), ctx),
    ).resolves.toBeUndefined()
  })
})
