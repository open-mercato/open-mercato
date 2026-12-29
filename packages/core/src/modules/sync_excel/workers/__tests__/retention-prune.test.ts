/** @jest-environment node */

import type { EntityManager } from '@mikro-orm/postgresql'
import type { QueuedJob } from '@open-mercato/queue'
import type { RetentionPrunePayload } from '@open-mercato/shared/lib/retention/prune'
import handle, {
  handleSyncExcelRetentionPruneJob,
  metadata,
} from '../retention-prune'
import {
  SYNC_EXCEL_MODULE_ID,
  SYNC_EXCEL_UPLOADS_RETENTION_ENV_VAR,
} from '../../lib/retention'

function makeJob(payload: unknown): QueuedJob<RetentionPrunePayload> {
  return {
    id: 'job-sync-excel-ret-1',
    payload,
    createdAt: new Date().toISOString(),
  } as QueuedJob<RetentionPrunePayload>
}

describe('sync_excel retention-prune worker', () => {
  it('declares literal shared queue metadata with concurrency 1', () => {
    expect(metadata).toEqual({
      queue: 'retention-prune',
      id: 'sync_excel:retention-prune',
      concurrency: 1,
    })
  })

  it('ignores jobs targeting other modules or malformed payloads without resolving services', async () => {
    const resolve = jest.fn()
    const ctx = {
      jobId: 'job-other',
      attemptNumber: 1,
      queueName: 'retention-prune',
      resolve,
    }

    await expect(handleSyncExcelRetentionPruneJob(makeJob({ module: 'webhooks' }), ctx)).resolves.toBeNull()
    await expect(handleSyncExcelRetentionPruneJob(makeJob({}), ctx)).resolves.toBeNull()
    await expect(handle(makeJob({ module: 'data_sync' }), ctx)).resolves.toBeUndefined()
    expect(resolve).not.toHaveBeenCalled()
  })

  it('forks em and resolves attachmentService and dataSyncRunService when handling sync_excel jobs', async () => {
    const forkedEm = {
      execute: jest.fn(async () => []),
      transactional: jest.fn(),
    } as unknown as EntityManager
    const rootEm = {
      fork: jest.fn(() => forkedEm),
    } as unknown as EntityManager
    const attachmentService = { releaseScoped: jest.fn() }
    const syncRunService = { getRun: jest.fn() }

    const ctx = {
      jobId: 'job-sync-excel',
      attemptNumber: 1,
      queueName: 'retention-prune',
      hasRegistration: (name: string) =>
        name === 'em' || name === 'attachmentService' || name === 'dataSyncRunService',
      resolve: jest.fn(<T = unknown>(name: string): T => {
        if (name === 'em') return rootEm as unknown as T
        if (name === 'attachmentService') return attachmentService as unknown as T
        if (name === 'dataSyncRunService') return syncRunService as unknown as T
        throw new Error(`unexpected resolve(${name})`)
      }),
    }

    const result = await handleSyncExcelRetentionPruneJob(
      makeJob({ module: SYNC_EXCEL_MODULE_ID }),
      ctx,
      {
        env: {},
        continuationQueue: null,
        logReport: false,
      },
    )

    expect(rootEm.fork).toHaveBeenCalledTimes(1)
    expect(result).toMatchObject({
      moduleId: SYNC_EXCEL_MODULE_ID,
      affected: 0,
      disabled: false,
    })
  })

  it('respects 0 opt-off cleanly when invoked via handleSyncExcelRetentionPruneJob', async () => {
    const forkedEm = {
      execute: jest.fn(),
      transactional: jest.fn(),
    } as unknown as EntityManager
    const ctx = {
      jobId: 'job-sync-excel-disabled',
      attemptNumber: 1,
      queueName: 'retention-prune',
      hasRegistration: (name: string) => name === 'em',
      resolve: jest.fn(() => ({ fork: () => forkedEm })),
    }

    const result = await handleSyncExcelRetentionPruneJob(
      makeJob({ module: SYNC_EXCEL_MODULE_ID }),
      ctx,
      {
        env: { [SYNC_EXCEL_UPLOADS_RETENTION_ENV_VAR]: '0' },
        logReport: false,
      },
    )

    expect(result?.disabled).toBe(true)
    expect(forkedEm.execute).not.toHaveBeenCalled()
  })

  it('isolates errors inside default handle so other shared-queue handlers are never blocked', async () => {
    const ctx = {
      jobId: 'job-sync-excel-fail',
      attemptNumber: 1,
      queueName: 'retention-prune',
      resolve: jest.fn(() => {
        throw new Error('container failure')
      }),
    }

    await expect(handle(makeJob({ module: SYNC_EXCEL_MODULE_ID }), ctx)).resolves.toBeUndefined()
  })
})
