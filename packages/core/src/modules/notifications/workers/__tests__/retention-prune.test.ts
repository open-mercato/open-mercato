import type { EntityManager } from '@mikro-orm/postgresql'
import type { QueuedJob } from '@open-mercato/queue'
import { invalidateCrudCache } from '@open-mercato/shared/lib/crud/cache'
import {
  RETENTION_PRUNE_QUEUE,
  type RetentionPrunePayload,
} from '@open-mercato/shared/lib/retention/prune'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import {
  NOTIFICATIONS_MODULE_ID,
  NOTIFICATIONS_RETENTION_WORKER_ID,
} from '../../lib/retention'
import handle, {
  handleNotificationsRetentionPruneJob,
  metadata,
} from '../retention-prune'

jest.mock('@open-mercato/shared/lib/crud/cache', () => ({
  invalidateCrudCache: jest.fn().mockResolvedValue(undefined),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/telemetry/runtime'),
  reportTelemetryError: jest.fn(),
}))

function makeJob(payload: unknown): QueuedJob<RetentionPrunePayload> {
  return {
    id: 'job-notif-ret-1',
    payload: payload as RetentionPrunePayload,
    createdAt: new Date().toISOString(),
  }
}

describe('notifications retention-prune worker', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('declares shared retention-prune queue metadata with concurrency 1', () => {
    expect(metadata).toEqual({
      queue: RETENTION_PRUNE_QUEUE,
      id: NOTIFICATIONS_RETENTION_WORKER_ID,
      concurrency: 1,
    })
  })

  it('returns immediately without resolving em when payload targets another module or is invalid', async () => {
    const resolve = jest.fn()
    const ctx = {
      jobId: 'job-other',
      attemptNumber: 1,
      queueName: RETENTION_PRUNE_QUEUE,
      resolve,
    }

    expect(
      await handleNotificationsRetentionPruneJob(makeJob({ module: 'data_sync' }), ctx),
    ).toBeNull()
    expect(
      await handleNotificationsRetentionPruneJob(makeJob({}), ctx),
    ).toBeNull()
    await handle(makeJob({ module: 'auth' }), ctx)
    expect(resolve).not.toHaveBeenCalled()
  })

  it('forks the EntityManager, executes retention prune, and forwards container for cache invalidation', async () => {
    const execute = jest.fn(async () => [
      { tenant_id: 'tenant-1', organization_id: 'org-1' },
    ])
    const forkedEm = {
      transactional: jest.fn(async (cb: (em: EntityManager) => Promise<unknown>) =>
        cb({ execute } as unknown as EntityManager),
      ),
    } as unknown as EntityManager
    const rootEm = {
      fork: jest.fn(() => forkedEm),
    } as unknown as EntityManager
    const container = { resolve: jest.fn() }
    const ctx = {
      jobId: 'job-notif-1',
      attemptNumber: 1,
      queueName: RETENTION_PRUNE_QUEUE,
      container,
      resolve: jest.fn((name: string) => {
        if (name === 'em') return rootEm
        throw new Error(`unexpected resolve(${name})`)
      }) as <T = unknown>(name: string) => T,
    }

    const result = await handleNotificationsRetentionPruneJob(
      makeJob({ module: NOTIFICATIONS_MODULE_ID }),
      ctx,
      {
        batchSize: 10,
        env: {},
        continuationQueue: null,
        logReport: false,
      },
    )

    expect(rootEm.fork).toHaveBeenCalledTimes(1)
    expect(result?.totalAffected).toBe(1)
    expect(result?.invalidatedScopeCount).toBe(1)
    expect(invalidateCrudCache).toHaveBeenCalledWith(
      container,
      'notifications.notification',
      { tenantId: 'tenant-1', organizationId: 'org-1' },
      'tenant-1',
      'deleted',
    )
  })

  it('catches unexpected handler errors and reports telemetry without rethrowing on the shared queue', async () => {
    const boom = new Error('em resolution failed')
    const ctx = {
      jobId: 'job-fail',
      attemptNumber: 1,
      queueName: RETENTION_PRUNE_QUEUE,
      resolve: jest.fn(() => {
        throw boom
      }) as <T = unknown>(name: string) => T,
    }

    await expect(
      handle(makeJob({ module: NOTIFICATIONS_MODULE_ID }), ctx),
    ).resolves.toBeUndefined()
    expect(reportTelemetryError).toHaveBeenCalledWith(boom, {
      module: NOTIFICATIONS_MODULE_ID,
      code: 'notifications.retention_prune_failed',
    })
  })
})
