import type { EntityManager } from '@mikro-orm/postgresql'
import type { QueuedJob } from '@open-mercato/queue'
import {
  RETENTION_PRUNE_QUEUE,
  type RetentionPrunePayload,
} from '@open-mercato/shared/lib/retention/prune'
import {
  resetWebhooksRetentionContinuationQueueForTests,
  WEBHOOKS_MODULE_ID,
  WEBHOOKS_RETENTION_WORKER_ID,
} from '../../lib/retention'
import handle, { handleWebhooksRetentionPruneJob, metadata } from '../retention-prune'

function makeJob(payload: unknown): QueuedJob<RetentionPrunePayload> {
  return {
    id: 'job-webhooks-ret-1',
    payload,
    createdAt: new Date().toISOString(),
  } as QueuedJob<RetentionPrunePayload>
}

describe('webhooks retention-prune worker', () => {
  beforeEach(() => {
    resetWebhooksRetentionContinuationQueueForTests()
  })

  it('declares shared retention-prune queue metadata with concurrency 1', () => {
    expect(metadata).toEqual({
      queue: RETENTION_PRUNE_QUEUE,
      id: WEBHOOKS_RETENTION_WORKER_ID,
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

    await expect(handleWebhooksRetentionPruneJob(makeJob({ module: 'auth' }), ctx)).resolves.toBeNull()
    await expect(handleWebhooksRetentionPruneJob(makeJob({}), ctx)).resolves.toBeNull()
    await expect(handleWebhooksRetentionPruneJob(makeJob(null), ctx)).resolves.toBeNull()
    await expect(handle(makeJob({ module: 'auth' }), ctx)).resolves.toBeUndefined()
    expect(resolve).not.toHaveBeenCalled()
  })

  it('forks em and runs webhooks retention rules when payload matches webhooks (including scheduler envelope fields)', async () => {
    const execute = jest
      .fn()
      .mockResolvedValueOnce({ affectedRows: 4 })
      .mockResolvedValueOnce({ affectedRows: 2 })
      .mockResolvedValueOnce({ affectedRows: 3 })
      .mockResolvedValueOnce({ affectedRows: 1 })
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

    const result = await handleWebhooksRetentionPruneJob(
      makeJob({
        module: WEBHOOKS_MODULE_ID,
        tenantId: null,
        organizationId: null,
        _idempotencyKey: 'sched-webhooks-1',
      }),
      ctx,
      {
        env: {},
        continuationQueue: null,
        logReport: false,
      },
    )

    expect(fork).toHaveBeenCalledTimes(1)
    expect(result?.totalAffected).toBe(10)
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

    await expect(handle(makeJob({ module: WEBHOOKS_MODULE_ID }), ctx)).resolves.toBeUndefined()
  })
})
