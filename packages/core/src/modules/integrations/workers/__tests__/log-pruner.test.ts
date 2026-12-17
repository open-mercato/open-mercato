/** @jest-environment node */

import type { EntityManager } from '@mikro-orm/postgresql'
import type { QueuedJob } from '@open-mercato/queue'
import { createRoutedQueueProducer } from '@open-mercato/queue'
import { createIntegrationLogService } from '../../lib/log-service'
import {
  INTEGRATION_LOG_PRUNER_QUEUE,
  INTEGRATION_LOG_PRUNER_WORKER_ID,
  INTEGRATION_LOGS_RETENTION_ENV_VAR,
  resetIntegrationLogPrunerContinuationQueueForTests,
} from '../../lib/retention'
import handle, {
  handleIntegrationLogPrunerJob,
  metadata,
  type IntegrationLogPrunerPayload,
} from '../log-pruner'

jest.mock('@open-mercato/queue', () => ({
  ...jest.requireActual('@open-mercato/queue'),
  createRoutedQueueProducer: jest.fn(),
}))

type HandlerContext = Parameters<typeof handle>[1]

function buildEmStub(affectedCounts: number[]) {
  const execute = jest.fn(async () => ({
    affectedRows: affectedCounts.shift() ?? 0,
  }))
  const txEm = { execute } as unknown as EntityManager
  const transactional = jest.fn(async <T>(cb: (em: EntityManager) => Promise<T>) => cb(txEm))
  const forked = { transactional } as unknown as EntityManager
  const root = {
    fork: jest.fn(() => forked),
    transactional,
  } as unknown as EntityManager
  return { root, forked, transactional, execute }
}

function buildContext(em: EntityManager, scopedInfo = jest.fn(async () => undefined)) {
  const logService = {
    scoped: jest.fn(() => ({
      info: scopedInfo,
      warn: jest.fn(async () => undefined),
      error: jest.fn(async () => undefined),
    })),
  }
  const ctx = {
    resolve: jest.fn((name: string) => {
      if (name === 'em') return em
      if (name === 'integrationLogService') return logService
      throw new Error(`unexpected resolve(${name})`)
    }),
  } as unknown as HandlerContext
  return { ctx, logService, scopedInfo }
}

function buildJob(payload: unknown): QueuedJob<IntegrationLogPrunerPayload> {
  return { payload } as QueuedJob<IntegrationLogPrunerPayload>
}

describe('integrations log-pruner worker', () => {
  const previousEnv = process.env[INTEGRATION_LOGS_RETENTION_ENV_VAR]

  beforeEach(() => {
    jest.clearAllMocks()
    resetIntegrationLogPrunerContinuationQueueForTests()
    delete process.env[INTEGRATION_LOGS_RETENTION_ENV_VAR]
  })

  afterAll(() => {
    if (previousEnv === undefined) delete process.env[INTEGRATION_LOGS_RETENTION_ENV_VAR]
    else process.env[INTEGRATION_LOGS_RETENTION_ENV_VAR] = previousEnv
  })

  it('keeps the existing integration-log-pruner queue and worker id metadata', () => {
    expect(metadata).toEqual({
      queue: INTEGRATION_LOG_PRUNER_QUEUE,
      id: INTEGRATION_LOG_PRUNER_WORKER_ID,
      concurrency: 1,
    })
  })

  it('handles a system {} tick across all tenants without writing scoped integration logs or touching the continuation queue when finished', async () => {
    const { root, transactional, execute } = buildEmStub([12])
    const { ctx, logService } = buildContext(root)

    await handle(buildJob({}), ctx)

    expect(root.fork).toHaveBeenCalledTimes(1)
    expect(transactional).toHaveBeenCalledTimes(1)
    expect(execute).toHaveBeenCalledTimes(1)
    expect(logService.scoped).not.toHaveBeenCalled()
    expect(createRoutedQueueProducer).not.toHaveBeenCalled()
  })

  it('accepts scheduler-enveloped system ticks and skips DB work when env is 0', async () => {
    process.env[INTEGRATION_LOGS_RETENTION_ENV_VAR] = '0'
    const { root, transactional, execute } = buildEmStub([100])
    const { ctx } = buildContext(root)

    await handle(
      buildJob({ tenantId: null, organizationId: null, _idempotencyKey: 'scheduler-1-2' }),
      ctx,
    )

    expect(transactional).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()
    expect(createRoutedQueueProducer).not.toHaveBeenCalled()
  })

  it('preserves legacy { retentionDays, scope } behavior including scoped summary log', async () => {
    const { root, execute } = buildEmStub([4])
    const { ctx, logService, scopedInfo } = buildContext(root)
    const scope = { organizationId: 'org-1', tenantId: 'tenant-1' }

    await handle(buildJob({ retentionDays: 14, scope }), ctx)

    expect(execute).toHaveBeenCalledTimes(1)
    expect(execute.mock.calls[0]?.[1]?.[0]).toBe('org-1')
    expect(execute.mock.calls[0]?.[1]?.[1]).toBe('tenant-1')
    expect(logService.scoped).toHaveBeenCalledWith('integrations', scope)
    expect(scopedInfo).toHaveBeenCalledWith('Pruned 4 log entries older than 14 days')
  })

  it('does not write a scoped summary log when legacy prune deletes zero rows', async () => {
    const { root } = buildEmStub([0])
    const { ctx, logService } = buildContext(root)

    await handle(
      buildJob({ retentionDays: 14, scope: { organizationId: 'org-1', tenantId: 'tenant-1' } }),
      ctx,
    )

    expect(logService.scoped).not.toHaveBeenCalled()
  })

  it('lazily creates the coalesced continuation queue only when batches hit the bound', async () => {
    const enqueue = jest.fn(async () => 'job-1')
    ;(createRoutedQueueProducer as jest.Mock).mockReturnValue({
      name: INTEGRATION_LOG_PRUNER_QUEUE,
      enqueue,
    })
    const { root } = buildEmStub([5, 5])
    const { ctx } = buildContext(root)

    const result = await handleIntegrationLogPrunerJob(buildJob({}), ctx, {
      batchSize: 5,
      maxBatches: 1,
      logReport: false,
    })

    expect(result.hasMore).toBe(true)
    expect(result.continuationQueued).toBe(true)
    expect(createRoutedQueueProducer).toHaveBeenCalledTimes(1)
    expect(enqueue).toHaveBeenCalledWith({}, { coalesce: { key: INTEGRATION_LOG_PRUNER_QUEUE } })
  })

  it('rejects partial scope payloads before resolving services or touching the DB', async () => {
    const { root, transactional } = buildEmStub([1])
    const { ctx } = buildContext(root)

    await expect(
      handle(buildJob({ retentionDays: 30, scope: { organizationId: 'org-1' } }), ctx),
    ).rejects.toThrow()
    expect(ctx.resolve).not.toHaveBeenCalled()
    expect(transactional).not.toHaveBeenCalled()
  })

  it('routes integrationLogService.pruneOlderThan through bounded batched deletes', async () => {
    const { root, transactional, execute } = buildEmStub([500, 120])
    const logService = createIntegrationLogService(root)

    const deleted = await logService.pruneOlderThan(10, {
      organizationId: 'org-1',
      tenantId: 'tenant-1',
    })

    expect(deleted).toBe(620)
    expect(transactional).toHaveBeenCalledTimes(2)
    expect(execute).toHaveBeenCalledTimes(2)
  })
})
