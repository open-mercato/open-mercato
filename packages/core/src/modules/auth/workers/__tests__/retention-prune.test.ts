import type { EntityManager } from '@mikro-orm/postgresql'
import type { QueuedJob } from '@open-mercato/queue'
import {
  RETENTION_PRUNE_QUEUE,
  type RetentionPrunePayload,
} from '@open-mercato/shared/lib/retention/prune'
import {
  AUTH_MODULE_ID,
  AUTH_RETENTION_WORKER_ID,
  resetAuthRetentionContinuationQueueForTests,
} from '../../lib/retention'
import handle, { handleAuthRetentionPruneJob, metadata } from '../retention-prune'

function makeJob(payload: unknown): QueuedJob<RetentionPrunePayload> {
  return {
    id: 'job-auth-ret-1',
    payload,
    createdAt: new Date().toISOString(),
  } as QueuedJob<RetentionPrunePayload>
}

describe('auth retention-prune worker', () => {
  beforeEach(() => {
    resetAuthRetentionContinuationQueueForTests()
  })

  it('declares shared retention-prune queue metadata with concurrency 1', () => {
    expect(metadata).toEqual({
      queue: RETENTION_PRUNE_QUEUE,
      id: AUTH_RETENTION_WORKER_ID,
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

    await expect(handleAuthRetentionPruneJob(makeJob({ module: 'messages' }), ctx)).resolves.toBeNull()
    await expect(handleAuthRetentionPruneJob(makeJob({}), ctx)).resolves.toBeNull()
    await expect(handleAuthRetentionPruneJob(makeJob(null), ctx)).resolves.toBeNull()
    await expect(handle(makeJob({ module: 'messages' }), ctx)).resolves.toBeUndefined()
    expect(resolve).not.toHaveBeenCalled()
  })

  it('forks em and runs auth retention rules when payload matches auth (including scheduler envelope fields)', async () => {
    const execute = jest
      .fn()
      .mockResolvedValueOnce({ affectedRows: 2 })
      .mockResolvedValueOnce({ affectedRows: 1 })
    const forkedEm = {
      execute,
      transactional: jest.fn(async <T>(cb: (em: EntityManager) => Promise<T>) => cb({ execute } as unknown as EntityManager)),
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

    const result = await handleAuthRetentionPruneJob(
      makeJob({
        module: AUTH_MODULE_ID,
        tenantId: null,
        organizationId: null,
        _idempotencyKey: 'sched-auth-1',
      }),
      ctx,
      {
        env: {},
        continuationQueue: null,
        logReport: false,
      },
    )

    expect(fork).toHaveBeenCalledTimes(1)
    expect(result?.totalAffected).toBe(3)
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

    await expect(handle(makeJob({ module: AUTH_MODULE_ID }), ctx)).resolves.toBeUndefined()
  })
})
