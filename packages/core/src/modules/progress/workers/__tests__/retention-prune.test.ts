import type { EntityManager } from '@mikro-orm/postgresql'
import type { QueuedJob } from '@open-mercato/queue'
import {
  RETENTION_PRUNE_QUEUE,
  type RetentionPrunePayload,
} from '@open-mercato/shared/lib/retention/prune'
import {
  PROGRESS_MODULE_ID,
  PROGRESS_RETENTION_WORKER_ID,
  resetProgressRetentionContinuationQueueForTests,
} from '../../lib/retention'
import handle, { handleProgressRetentionPruneJob, metadata } from '../retention-prune'

function makeJob(payload: unknown): QueuedJob<RetentionPrunePayload> {
  return {
    id: 'job-progress-ret-1',
    payload,
    createdAt: new Date().toISOString(),
  } as QueuedJob<RetentionPrunePayload>
}

describe('progress retention-prune worker', () => {
  beforeEach(() => {
    resetProgressRetentionContinuationQueueForTests()
  })

  it('declares shared retention-prune queue metadata with concurrency 1', () => {
    expect(metadata).toEqual({
      queue: RETENTION_PRUNE_QUEUE,
      id: PROGRESS_RETENTION_WORKER_ID,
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

    await expect(handleProgressRetentionPruneJob(makeJob({ module: 'webhooks' }), ctx)).resolves.toBeNull()
    await expect(handleProgressRetentionPruneJob(makeJob({}), ctx)).resolves.toBeNull()
    await expect(handleProgressRetentionPruneJob(makeJob(null), ctx)).resolves.toBeNull()
    await expect(handle(makeJob({ module: 'auth' }), ctx)).resolves.toBeUndefined()
    expect(resolve).not.toHaveBeenCalled()
  })

  it('forks em and runs progress retention rules when payload matches progress (including scheduler envelope fields)', async () => {
    const execute = jest
      .fn()
      .mockResolvedValueOnce([{ parent_job_id: 'parent-1' }])
      .mockResolvedValueOnce([{ parent_job_id: null }])
    const forkedEm = {
      execute,
      transactional: jest.fn(async <T>(cb: (em: EntityManager) => Promise<T>) =>
        cb({ execute } as unknown as EntityManager)),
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

    const result = await handleProgressRetentionPruneJob(
      makeJob({
        module: PROGRESS_MODULE_ID,
        tenantId: null,
        organizationId: null,
        _idempotencyKey: 'sched-progress-1',
      }),
      ctx,
      {
        env: {},
        continuationQueue: null,
        logReport: false,
      },
    )

    expect(fork).toHaveBeenCalledTimes(1)
    expect(result?.totalAffected).toBe(2)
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

    await expect(handle(makeJob({ module: PROGRESS_MODULE_ID }), ctx)).resolves.toBeUndefined()
  })
})
