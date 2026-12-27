/** @jest-environment node */

import type { EntityManager } from '@mikro-orm/postgresql'
import type { QueuedJob } from '@open-mercato/queue'
import { registerTelemetryErrorReporter } from '@open-mercato/shared/lib/telemetry/runtime'
import {
  ONBOARDING_EXISTING_ACCOUNT_NOTICES_RETENTION_ENV_VAR,
  ONBOARDING_EXISTING_ACCOUNT_NOTICES_TABLE,
  ONBOARDING_MODULE_ID,
  ONBOARDING_REQUESTS_RETENTION_ENV_VAR,
  ONBOARDING_REQUESTS_TABLE,
  ONBOARDING_RETENTION_QUEUE,
  ONBOARDING_RETENTION_WORKER_ID,
} from '../../lib/retention'
import handle, { handleOnboardingRetentionPruneJob, metadata } from '../retention-prune'

function makeJob(payload: unknown): QueuedJob<unknown> {
  return {
    id: 'job-1',
    payload,
    createdAt: '2026-12-14T03:00:00.000Z',
  } as QueuedJob<unknown>
}

describe('onboarding retention-prune worker', () => {
  const previousEnv = process.env[ONBOARDING_REQUESTS_RETENTION_ENV_VAR]
  const previousNoticesEnv = process.env[ONBOARDING_EXISTING_ACCOUNT_NOTICES_RETENTION_ENV_VAR]

  afterEach(() => {
    if (previousEnv === undefined) {
      delete process.env[ONBOARDING_REQUESTS_RETENTION_ENV_VAR]
    } else {
      process.env[ONBOARDING_REQUESTS_RETENTION_ENV_VAR] = previousEnv
    }
    if (previousNoticesEnv === undefined) {
      delete process.env[ONBOARDING_EXISTING_ACCOUNT_NOTICES_RETENTION_ENV_VAR]
    } else {
      process.env[ONBOARDING_EXISTING_ACCOUNT_NOTICES_RETENTION_ENV_VAR] = previousNoticesEnv
    }
    registerTelemetryErrorReporter(null)
    jest.restoreAllMocks()
  })

  it('declares shared retention-prune queue metadata with concurrency 1', () => {
    expect(metadata).toEqual({
      queue: ONBOARDING_RETENTION_QUEUE,
      id: ONBOARDING_RETENTION_WORKER_ID,
      concurrency: 1,
    })
  })

  it('ignores payloads for other modules or invalid payloads without resolving em', async () => {
    const resolve = jest.fn()
    const ctx = {
      jobId: 'job-ignore',
      attemptNumber: 1,
      queueName: ONBOARDING_RETENTION_QUEUE,
      resolve,
    }

    for (const payload of [
      { module: 'auth' },
      { module: 'webhooks' },
      {},
      null,
      undefined,
      { module: '' },
      { module: 123 },
    ]) {
      await expect(handleOnboardingRetentionPruneJob(makeJob(payload), ctx)).resolves.toBeNull()
      await expect(handle(makeJob(payload), ctx)).resolves.toBeUndefined()
    }

    expect(resolve).not.toHaveBeenCalled()
  })

  it('forks em and runs onboarding retention for matching and scheduler-enveloped payloads', async () => {
    const execute = jest
      .fn()
      .mockResolvedValueOnce({ affectedRows: 4 })
      .mockResolvedValueOnce({ affectedRows: 2 })
    const txEm = { execute } as unknown as EntityManager
    const forkedEm = {
      transactional: jest.fn(async <T>(cb: (em: EntityManager) => Promise<T>) => cb(txEm)),
    } as unknown as EntityManager
    const fork = jest.fn(() => forkedEm)
    const rootEm = { fork } as unknown as EntityManager
    const resolve = jest.fn((name: string) => {
      if (name === 'em') return rootEm
      throw new Error(`[internal] unexpected resolve: ${name}`)
    })
    const ctx = {
      jobId: 'job-match',
      attemptNumber: 1,
      queueName: ONBOARDING_RETENTION_QUEUE,
      resolve,
    }

    const result = await handleOnboardingRetentionPruneJob(
      makeJob({
        module: ONBOARDING_MODULE_ID,
        tenantId: null,
        organizationId: null,
        _idempotencyKey: 'sched-1',
      }),
      ctx,
      {
        env: {},
        continuationQueue: null,
        logReport: false,
      },
    )

    expect(resolve).toHaveBeenCalledWith('em')
    expect(fork).toHaveBeenCalledTimes(1)
    expect(result).toMatchObject({
      moduleId: ONBOARDING_MODULE_ID,
      table: ONBOARDING_REQUESTS_TABLE,
      affected: 4,
      batches: 1,
      disabled: false,
      totalAffected: 6,
      errors: [],
    })
    expect(result?.results.map((entry) => ({ table: entry.table, affected: entry.affected }))).toEqual([
      { table: ONBOARDING_REQUESTS_TABLE, affected: 4 },
      { table: ONBOARDING_EXISTING_ACCOUNT_NOTICES_TABLE, affected: 2 },
    ])
  })

  it('isolates em resolution and database errors in default handle so other modules on retention-prune are not blocked', async () => {
    const reportError = jest.fn()
    registerTelemetryErrorReporter(reportError)

    const resolveFailingCtx = {
      jobId: 'job-em-err',
      attemptNumber: 1,
      queueName: ONBOARDING_RETENTION_QUEUE,
      resolve: () => {
        throw new Error('container missing em')
      },
    }

    await expect(
      handle(makeJob({ module: ONBOARDING_MODULE_ID }), resolveFailingCtx),
    ).resolves.toBeUndefined()
    expect(reportError).toHaveBeenCalledTimes(1)
    expect(reportError.mock.calls[0]?.[1]).toMatchObject({
      module: ONBOARDING_MODULE_ID,
      code: 'retention.em_resolve_failed',
    })

    reportError.mockClear()
    const dbError = new Error('transient db outage')
    const forkedEm = {
      transactional: jest.fn(async () => {
        throw dbError
      }),
    } as unknown as EntityManager
    const dbFailingCtx = {
      jobId: 'job-db-err',
      attemptNumber: 1,
      queueName: ONBOARDING_RETENTION_QUEUE,
      resolve: () => ({ fork: () => forkedEm }),
    }

    await expect(
      handle(makeJob({ module: ONBOARDING_MODULE_ID }), dbFailingCtx),
    ).resolves.toBeUndefined()
    expect(reportError).toHaveBeenCalledTimes(2)
    expect(reportError.mock.calls[0]?.[0]).toBe(dbError)
    expect(reportError.mock.calls[0]?.[1]).toMatchObject({
      module: ONBOARDING_MODULE_ID,
      code: 'retention.prune_failed',
      attributes: { table: ONBOARDING_REQUESTS_TABLE },
    })
    expect(reportError.mock.calls[1]?.[0]).toBe(dbError)
    expect(reportError.mock.calls[1]?.[1]).toMatchObject({
      module: ONBOARDING_MODULE_ID,
      code: 'retention.prune_failed',
      attributes: { table: ONBOARDING_EXISTING_ACCOUNT_NOTICES_TABLE },
    })
  })

  it('returns partial results when one rule fails and throws when all rules fail in handleOnboardingRetentionPruneJob', async () => {
    const partialError = new Error('requests batch failed')
    const noticesExecute = jest.fn(async () => ({ affectedRows: 3 }))
    const partialEm = {
      transactional: jest
        .fn()
        .mockRejectedValueOnce(partialError)
        .mockImplementationOnce(async <T>(cb: (em: EntityManager) => Promise<T>) =>
          cb({ execute: noticesExecute } as unknown as EntityManager)),
    } as unknown as EntityManager
    const partialCtx = {
      jobId: 'job-partial',
      attemptNumber: 1,
      queueName: ONBOARDING_RETENTION_QUEUE,
      resolve: () => ({ fork: () => partialEm }),
    }

    const partialResult = await handleOnboardingRetentionPruneJob(
      makeJob({ module: ONBOARDING_MODULE_ID }),
      partialCtx,
      { env: {}, continuationQueue: null, logReport: false },
    )
    expect(partialResult).toMatchObject({
      moduleId: ONBOARDING_MODULE_ID,
      table: ONBOARDING_EXISTING_ACCOUNT_NOTICES_TABLE,
      affected: 3,
      totalAffected: 3,
      errors: [{ table: ONBOARDING_REQUESTS_TABLE, error: partialError }],
    })

    const totalError = new Error('all rules failed')
    const failingEm = {
      transactional: jest.fn(async () => {
        throw totalError
      }),
    } as unknown as EntityManager
    const failingCtx = {
      jobId: 'job-all-fail',
      attemptNumber: 1,
      queueName: ONBOARDING_RETENTION_QUEUE,
      resolve: () => ({ fork: () => failingEm }),
    }

    await expect(
      handleOnboardingRetentionPruneJob(makeJob({ module: ONBOARDING_MODULE_ID }), failingCtx, {
        env: {},
        continuationQueue: null,
        logReport: false,
      }),
    ).rejects.toThrow('all rules failed')
  })
})
