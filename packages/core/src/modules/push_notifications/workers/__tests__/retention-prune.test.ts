import type { EntityManager } from '@mikro-orm/postgresql'
import type { QueuedJob } from '@open-mercato/queue'
import {
  RETENTION_PRUNE_QUEUE,
  type RetentionPrunePayload,
} from '@open-mercato/shared/lib/retention/prune'
import {
  PUSH_NOTIFICATIONS_MODULE_ID,
  PUSH_NOTIFICATIONS_RETENTION_WORKER_ID,
  resetPushNotificationsRetentionContinuationQueueForTests,
} from '../../lib/retention'
import handle, { handlePushNotificationsRetentionPruneJob, metadata } from '../retention-prune'

function makeJob(payload: unknown): QueuedJob<RetentionPrunePayload> {
  return {
    id: 'job-push-ret-1',
    payload,
    createdAt: new Date().toISOString(),
  } as QueuedJob<RetentionPrunePayload>
}

describe('push_notifications retention-prune worker', () => {
  beforeEach(() => {
    resetPushNotificationsRetentionContinuationQueueForTests()
  })

  it('declares shared retention-prune queue metadata with concurrency 1', () => {
    expect(metadata).toEqual({
      queue: RETENTION_PRUNE_QUEUE,
      id: PUSH_NOTIFICATIONS_RETENTION_WORKER_ID,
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

    await expect(handlePushNotificationsRetentionPruneJob(makeJob({ module: 'auth' }), ctx)).resolves.toBeNull()
    await expect(handlePushNotificationsRetentionPruneJob(makeJob({ module: 'webhooks' }), ctx)).resolves.toBeNull()
    await expect(handlePushNotificationsRetentionPruneJob(makeJob({}), ctx)).resolves.toBeNull()
    await expect(handlePushNotificationsRetentionPruneJob(makeJob(undefined), ctx)).resolves.toBeNull()
    await expect(handle(makeJob({ module: 'auth' }), ctx)).resolves.toBeUndefined()
    expect(resolve).not.toHaveBeenCalled()
  })

  it('forks em and prunes expired terminal push_notification_deliveries when payload matches push_notifications', async () => {
    const execute = jest.fn().mockResolvedValueOnce({ affectedRows: 5 })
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

    const result = await handlePushNotificationsRetentionPruneJob(
      makeJob({
        module: PUSH_NOTIFICATIONS_MODULE_ID,
        tenantId: null,
        organizationId: null,
        _idempotencyKey: 'sched-push-1',
      }),
      ctx,
      {
        env: {},
        continuationQueue: null,
        logReport: false,
      },
    )

    expect(fork).toHaveBeenCalledTimes(1)
    expect(result?.totalAffected).toBe(5)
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

    await expect(handle(makeJob({ module: PUSH_NOTIFICATIONS_MODULE_ID }), ctx)).resolves.toBeUndefined()
  })
})
