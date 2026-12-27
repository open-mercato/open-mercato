/** @jest-environment node */

import type { EntityManager } from '@mikro-orm/postgresql'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { RETENTION_PRUNE_QUEUE } from '@open-mercato/shared/lib/retention/prune'
import { stableScheduleUuid } from '@open-mercato/shared/lib/retention/schedule'
import { DAY_MS, resetRetentionWindowWarnings } from '@open-mercato/shared/lib/retention/windows'
import {
  DEFAULT_SYNC_EXCEL_UPLOADS_RETENTION_DAYS,
  pruneSingleSyncExcelUpload,
  pruneSyncExcelUploads,
  readSyncExcelUploadsRetentionDays,
  registerSyncExcelRetentionSchedule,
  selectPrunableSyncExcelUploadsBatch,
  SYNC_EXCEL_MODULE_ID,
  SYNC_EXCEL_RETENTION_SCHEDULE_KEY,
  SYNC_EXCEL_UPLOADS_RETENTION_ENV_VAR,
  SYNC_EXCEL_UPLOADS_TABLE,
  type SyncExcelAttachmentReleaser,
  type SyncExcelRunStatusReader,
} from '../retention'
import { SYNC_EXCEL_UPLOAD_OWNER, SYNC_EXCEL_UPLOAD_PARTITION } from '../upload-storage'

jest.mock('@open-mercato/core/modules/data_sync/lib/id-mapping', () => ({
  pruneScopedIdMappings: jest.fn().mockResolvedValue(0),
}))

jest.mock('@open-mercato/core/modules/data_sync/lib/sync-run-service', () => ({
  lockAndFindRunningOverlap: jest.fn().mockResolvedValue(null),
}))

function createMockLogger() {
  return {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  }
}

function makeRawRow(overrides: Partial<{
  id: string
  attachment_id: string
  organization_id: string
  tenant_id: string
  status: string
  sync_run_id: string | null
  created_at_cursor: string
}> = {}) {
  return {
    id: overrides.id ?? '11111111-1111-4111-8111-111111111111',
    attachment_id: overrides.attachment_id ?? '22222222-2222-4222-8222-222222222222',
    organization_id: overrides.organization_id ?? '33333333-3333-4333-8333-333333333333',
    tenant_id: overrides.tenant_id ?? '44444444-4444-4444-8444-444444444444',
    status: overrides.status ?? 'completed',
    sync_run_id: overrides.sync_run_id ?? null,
    created_at_cursor: overrides.created_at_cursor ?? '2026-10-01T00:00:00.123456Z',
  }
}

describe('sync_excel operational retention library', () => {
  beforeEach(() => {
    resetRetentionWindowWarnings()
  })

  describe('readSyncExcelUploadsRetentionDays', () => {
    it('defaults to 30 days when unset or blank', () => {
      expect(readSyncExcelUploadsRetentionDays({ env: {} })).toBe(DEFAULT_SYNC_EXCEL_UPLOADS_RETENTION_DAYS)
      expect(readSyncExcelUploadsRetentionDays({ env: { [SYNC_EXCEL_UPLOADS_RETENTION_ENV_VAR]: '   ' } })).toBe(30)
    })

    it('returns null when explicitly disabled with 0', () => {
      expect(readSyncExcelUploadsRetentionDays({ env: { [SYNC_EXCEL_UPLOADS_RETENTION_ENV_VAR]: '0' } })).toBeNull()
    })

    it('accepts positive integer overrides', () => {
      expect(readSyncExcelUploadsRetentionDays({ env: { [SYNC_EXCEL_UPLOADS_RETENTION_ENV_VAR]: '14' } })).toBe(14)
    })

    it('falls back to 30 and warns once without logging the raw value on invalid input', () => {
      const logger = createMockLogger()
      expect(
        readSyncExcelUploadsRetentionDays({
          env: { [SYNC_EXCEL_UPLOADS_RETENTION_ENV_VAR]: 'invalid-secret-value' },
          logger,
        }),
      ).toBe(30)
      expect(
        readSyncExcelUploadsRetentionDays({
          env: { [SYNC_EXCEL_UPLOADS_RETENTION_ENV_VAR]: '-5' },
          logger,
        }),
      ).toBe(30)

      expect(logger.warn).toHaveBeenCalledTimes(1)
      expect(JSON.stringify(logger.warn.mock.calls)).not.toContain('invalid-secret-value')
      expect(logger.warn.mock.calls[0]?.[1]).toMatchObject({
        envVar: SYNC_EXCEL_UPLOADS_RETENTION_ENV_VAR,
        defaultValue: 30,
      })
    })
  })

  describe('selectPrunableSyncExcelUploadsBatch', () => {
    it('includes linked importing rows for a run status check past cutoff and supports microsecond keyset cursor', async () => {
      const execute = jest.fn(async () => [makeRawRow()])
      const em = { execute } as unknown as EntityManager
      const cutoff = new Date('2026-11-14T00:00:00.000Z')

      const firstPage = await selectPrunableSyncExcelUploadsBatch(em, { cutoff, batchSize: 100 })
      expect(firstPage).toHaveLength(1)
      expect(firstPage[0]).toMatchObject({
        id: '11111111-1111-4111-8111-111111111111',
        attachmentId: '22222222-2222-4222-8222-222222222222',
        createdAtCursor: '2026-10-01T00:00:00.123456Z',
      })
      const [firstSql, firstParams] = execute.mock.calls[0] as [string, unknown[]]
      expect(firstSql).toContain("status in ('uploaded', 'previewed', 'completed', 'failed')")
      expect(firstSql).toContain("status = 'importing' and sync_run_id is not null")
      expect(firstSql).toContain('created_at < ?')
      expect(firstSql).toContain('order by created_at asc, id asc')
      expect(firstParams).toEqual([cutoff, 100])

      await selectPrunableSyncExcelUploadsBatch(em, {
        cutoff,
        batchSize: 100,
        cursor: '2026-10-01T00:00:00.123456Z|11111111-1111-4111-8111-111111111111',
      })
      const [secondSql, secondParams] = execute.mock.calls[1] as [string, unknown[]]
      expect(secondSql).toContain('(created_at, id) > (?::timestamptz, ?::uuid)')
      expect(secondParams).toEqual([
        cutoff,
        '2026-10-01T00:00:00.123456Z',
        '11111111-1111-4111-8111-111111111111',
        100,
      ])
    })
  })

  describe('pruneSingleSyncExcelUpload', () => {
    it('deletes with repeated eligibility predicate, releases attachment inside tx with flush:false, and runs provider cleanup only after commit', async () => {
      const order: string[] = []
      const txEm = {
        execute: jest.fn(async (sql: string) => {
          expect(sql).toContain("status in ('uploaded', 'previewed', 'completed', 'failed')")
          expect(sql).toContain('created_at < ?')
          expect(sql).toContain('sync_run_id is not distinct from ?::uuid')
          expect(sql).toContain('and status = ?')
          order.push('tx:delete-upload')
          return { affectedRows: 1 }
        }),
      } as unknown as EntityManager
      const em = {
        transactional: jest.fn(async (cb: (tx: EntityManager) => Promise<unknown>) => {
          order.push('tx:begin')
          const result = await cb(txEm)
          order.push('tx:commit')
          return result
        }),
      } as unknown as EntityManager

      const cleanup = jest.fn(async () => {
        order.push('post-commit:cleanup')
      })
      const releaseScoped = jest.fn(async () => {
        order.push('tx:release-scoped')
        return cleanup
      })
      const attachmentService: SyncExcelAttachmentReleaser = { releaseScoped }

      const cutoff = new Date('2026-11-14T00:00:00.000Z')
      const deleted = await pruneSingleSyncExcelUpload(
        em,
        {
          id: 'upload-1',
          attachmentId: 'att-1',
          organizationId: 'org-1',
          tenantId: 'tenant-1',
          status: 'completed',
          syncRunId: null,
          createdAtCursor: '2026-10-01T00:00:00.000000Z',
        },
        { cutoff, attachmentService, logger: createMockLogger() },
      )

      expect(deleted).toBe(true)
      expect(releaseScoped).toHaveBeenCalledWith(
        {
          attachmentId: 'att-1',
          tenantId: 'tenant-1',
          organizationId: 'org-1',
          expectedOwner: { entityId: SYNC_EXCEL_UPLOAD_OWNER, recordId: 'upload-1' },
          expectedAssignment: { type: SYNC_EXCEL_UPLOAD_OWNER, id: 'upload-1' },
          expectedPartitionCode: SYNC_EXCEL_UPLOAD_PARTITION,
        },
        { em: txEm, flush: false },
      )
      expect(order).toEqual([
        'tx:begin',
        'tx:delete-upload',
        'tx:release-scoped',
        'tx:commit',
        'post-commit:cleanup',
      ])
    })

    it('skips attachment release when conditional DELETE returns 0 (concurrent transition to importing)', async () => {
      const txEm = {
        execute: jest.fn(async () => ({ affectedRows: 0 })),
      } as unknown as EntityManager
      const em = {
        transactional: jest.fn(async (cb: (tx: EntityManager) => Promise<unknown>) => cb(txEm)),
      } as unknown as EntityManager
      const releaseScoped = jest.fn()

      const deleted = await pruneSingleSyncExcelUpload(
        em,
        {
          id: 'upload-raced',
          attachmentId: 'att-raced',
          organizationId: 'org-1',
          tenantId: 'tenant-1',
          status: 'uploaded',
          syncRunId: null,
          createdAtCursor: '2026-10-01T00:00:00.000000Z',
        },
        {
          cutoff: new Date('2026-11-14T00:00:00.000Z'),
          attachmentService: { releaseScoped },
          logger: createMockLogger(),
        },
      )

      expect(deleted).toBe(false)
      expect(releaseScoped).not.toHaveBeenCalled()
    })

    it.each([
      { status: 404, label: 'missing or foreign-owned attachment' },
      { status: 409, label: 'shared attachment referenced by another record' },
    ])('preserves artifact boundary and commits upload deletion when releaseScoped throws $status ($label)', async ({ status }) => {
      const txEm = {
        execute: jest.fn(async () => ({ affectedRows: 1 })),
      } as unknown as EntityManager
      const em = {
        transactional: jest.fn(async (cb: (tx: EntityManager) => Promise<unknown>) => cb(txEm)),
      } as unknown as EntityManager
      const releaseScoped = jest.fn(async () => {
        throw new CrudHttpError(status, { error: 'boundary preserved' })
      })

      const deleted = await pruneSingleSyncExcelUpload(
        em,
        {
          id: 'upload-boundary',
          attachmentId: 'att-boundary',
          organizationId: 'org-1',
          tenantId: 'tenant-1',
          status: 'completed',
          syncRunId: null,
          createdAtCursor: '2026-10-01T00:00:00.000000Z',
        },
        {
          cutoff: new Date('2026-11-14T00:00:00.000Z'),
          attachmentService: { releaseScoped },
          logger: createMockLogger(),
        },
      )

      expect(deleted).toBe(true)
      expect(releaseScoped).toHaveBeenCalledTimes(1)
    })

    it('rethrows unexpected releaseScoped errors so the transaction rolls back without orphaning stored bytes', async () => {
      const txEm = {
        execute: jest.fn(async () => ({ affectedRows: 1 })),
      } as unknown as EntityManager
      const em = {
        transactional: jest.fn(async (cb: (tx: EntityManager) => Promise<unknown>) => cb(txEm)),
      } as unknown as EntityManager
      const releaseScoped = jest.fn(async () => {
        throw new CrudHttpError(503, { error: 'storage unavailable' })
      })

      await expect(
        pruneSingleSyncExcelUpload(
          em,
          {
            id: 'upload-err',
            attachmentId: 'att-err',
            organizationId: 'org-1',
            tenantId: 'tenant-1',
            status: 'failed',
            syncRunId: null,
            createdAtCursor: '2026-10-01T00:00:00.000000Z',
          },
          {
            cutoff: new Date('2026-11-14T00:00:00.000Z'),
            attachmentService: { releaseScoped },
            logger: createMockLogger(),
          },
        ),
      ).rejects.toThrow('storage unavailable')
    })
  })

  describe('pruneSyncExcelUploads', () => {
    it('no-ops completely when env var is 0 without touching DB or attachmentService', async () => {
      const execute = jest.fn()
      const transactional = jest.fn()
      const em = { execute, transactional } as unknown as EntityManager
      const logger = createMockLogger()

      const result = await pruneSyncExcelUploads({
        em,
        attachmentService: null,
        env: { [SYNC_EXCEL_UPLOADS_RETENTION_ENV_VAR]: '0' },
        logger,
      })

      expect(result).toMatchObject({
        moduleId: SYNC_EXCEL_MODULE_ID,
        table: SYNC_EXCEL_UPLOADS_TABLE,
        disabled: true,
        windowDays: null,
        affected: 0,
        batches: 0,
        continuationQueued: false,
      })
      expect(execute).not.toHaveBeenCalled()
      expect(transactional).not.toHaveBeenCalled()
    })

    it('fails closed when rule is enabled but attachmentService is unavailable', async () => {
      const execute = jest.fn()
      const em = { execute, transactional: jest.fn() } as unknown as EntityManager
      const logger = createMockLogger()

      await expect(
        pruneSyncExcelUploads({
          em,
          attachmentService: null,
          env: {},
          logger,
        }),
      ).rejects.toThrow(/attachmentService with releaseScoped is required/)
      expect(execute).not.toHaveBeenCalled()
      expect(logger.error).toHaveBeenCalledTimes(1)
    })

    it('preserves uploads linked to active sync runs (pending, running, paused) and prunes terminal or unlinked uploads', async () => {
      const candidates = [
        makeRawRow({ id: 'u-active-pending', attachment_id: 'a-1', status: 'failed', sync_run_id: 'run-pending', created_at_cursor: '2026-10-01T00:00:01.000000Z' }),
        makeRawRow({ id: 'u-active-running', attachment_id: 'a-2', status: 'uploaded', sync_run_id: 'run-running', created_at_cursor: '2026-10-01T00:00:02.000000Z' }),
        makeRawRow({ id: 'u-active-paused', attachment_id: 'a-3', status: 'previewed', sync_run_id: 'run-paused', created_at_cursor: '2026-10-01T00:00:03.000000Z' }),
        makeRawRow({ id: 'u-error-run', attachment_id: 'a-4', status: 'failed', sync_run_id: 'run-error', created_at_cursor: '2026-10-01T00:00:04.000000Z' }),
        makeRawRow({ id: 'u-terminal', attachment_id: 'a-5', status: 'completed', sync_run_id: 'run-completed', created_at_cursor: '2026-10-01T00:00:05.000000Z' }),
        makeRawRow({ id: 'u-unlinked', attachment_id: 'a-6', status: 'uploaded', sync_run_id: null, created_at_cursor: '2026-10-01T00:00:06.000000Z' }),
      ]
      const deletedIds: string[] = []
      const txEm = {
        execute: jest.fn(async (_sql: string, params: unknown[]) => {
          deletedIds.push(String(params[0]))
          return { affectedRows: 1 }
        }),
      } as unknown as EntityManager
      const em = {
        execute: jest.fn(async () => candidates),
        transactional: jest.fn(async (cb: (tx: EntityManager) => Promise<unknown>) => cb(txEm)),
      } as unknown as EntityManager

      const syncRunService: SyncExcelRunStatusReader = {
        getRun: jest.fn(async (runId: string) => {
          if (runId === 'run-pending') return { status: 'pending' }
          if (runId === 'run-running') return { status: 'running' }
          if (runId === 'run-paused') return { status: 'paused' }
          if (runId === 'run-completed') return { status: 'completed' }
          if (runId === 'run-error') throw new Error('db hiccup')
          return null
        }),
      }
      const releaseScoped = jest.fn(async () => async () => undefined)
      const logger = createMockLogger()

      const now = new Date('2026-12-14T12:00:00.000Z')
      const result = await pruneSyncExcelUploads({
        em,
        attachmentService: { releaseScoped },
        syncRunService,
        now,
        batchSize: 50,
        env: {},
        logger,
      })

      expect(result).toMatchObject({
        disabled: false,
        windowDays: 30,
        cutoff: new Date(now.getTime() - 30 * DAY_MS),
        affected: 2,
        scanned: 6,
        batches: 1,
        hasMore: false,
        continuationQueued: false,
      })
      expect(deletedIds).toEqual(['u-terminal', 'u-unlinked'])
      expect(releaseScoped).toHaveBeenCalledTimes(2)
    })

    it('stops mid-batch when time budget is exhausted and enqueues one coalesced continuation', async () => {
      let nowMs = 1_000
      const clock = () => nowMs
      const candidates = [
        makeRawRow({ id: 'u-1', attachment_id: 'a-1', created_at_cursor: '2026-10-01T00:00:01.000000Z' }),
        makeRawRow({ id: 'u-2', attachment_id: 'a-2', created_at_cursor: '2026-10-01T00:00:02.000000Z' }),
        makeRawRow({ id: 'u-3', attachment_id: 'a-3', created_at_cursor: '2026-10-01T00:00:03.000000Z' }),
      ]
      const txEm = {
        execute: jest.fn(async () => {
          nowMs += 31_000 // exhaust 30s budget during first row
          return { affectedRows: 1 }
        }),
      } as unknown as EntityManager
      const em = {
        execute: jest.fn(async () => candidates),
        transactional: jest.fn(async (cb: (tx: EntityManager) => Promise<unknown>) => cb(txEm)),
      } as unknown as EntityManager

      const enqueue = jest.fn(async () => 'cont-1')
      const releaseScoped = jest.fn(async () => async () => undefined)
      const logger = createMockLogger()

      const result = await pruneSyncExcelUploads({
        em,
        attachmentService: { releaseScoped },
        batchSize: 50,
        budgetMs: 30_000,
        clock,
        continuationQueue: { enqueue },
        env: {},
        logger,
      })

      expect(result).toMatchObject({
        affected: 1,
        scanned: 1,
        batches: 1,
        budgetExhausted: true,
        hasMore: true,
        continuationQueued: true,
      })
      expect(enqueue).toHaveBeenCalledTimes(1)
      expect(enqueue).toHaveBeenCalledWith(
        { module: SYNC_EXCEL_MODULE_ID },
        { coalesce: { key: `${RETENTION_PRUNE_QUEUE}:${SYNC_EXCEL_MODULE_ID}` } },
      )
    })

    it('isolates per-row storage failures and continues pruning subsequent eligible rows in the batch', async () => {
      const candidates = [
        makeRawRow({ id: 'u-fail', attachment_id: 'a-fail', created_at_cursor: '2026-10-01T00:00:01.000000Z' }),
        makeRawRow({ id: 'u-ok', attachment_id: 'a-ok', created_at_cursor: '2026-10-01T00:00:02.000000Z' }),
      ]
      const txEm = {
        execute: jest.fn(async () => ({ affectedRows: 1 })),
      } as unknown as EntityManager
      const em = {
        execute: jest.fn(async () => candidates),
        transactional: jest.fn(async (cb: (tx: EntityManager) => Promise<unknown>) => cb(txEm)),
      } as unknown as EntityManager

      const releaseScoped = jest.fn(async (input: { attachmentId: string }) => {
        if (input.attachmentId === 'a-fail') {
          throw new Error('transient driver failure')
        }
        return async () => undefined
      })
      const logger = createMockLogger()

      const result = await pruneSyncExcelUploads({
        em,
        attachmentService: { releaseScoped },
        batchSize: 10,
        env: {},
        logger,
      })

      expect(result).toMatchObject({
        affected: 1,
        scanned: 2,
        batches: 1,
        hasMore: false,
      })
      expect(logger.error).toHaveBeenCalledTimes(1)
    })
  })

  describe('registerSyncExcelRetentionSchedule', () => {
    it('registers system cron schedule on retention-prune omitting isEnabled and forwarding tx options', async () => {
      const register = jest.fn(async () => undefined)
      const container = {
        hasRegistration: (name: string) => name === 'schedulerService',
        resolve: () => ({ register }),
      }
      const afterCommit = jest.fn()
      const txEm = {} as EntityManager

      const result = await registerSyncExcelRetentionSchedule(container, { em: txEm, afterCommit })

      expect(result).toEqual({
        registered: true,
        scheduleId: stableScheduleUuid(SYNC_EXCEL_RETENTION_SCHEDULE_KEY),
        key: SYNC_EXCEL_RETENTION_SCHEDULE_KEY,
        queue: RETENTION_PRUNE_QUEUE,
      })
      const [registration, txOptions] = register.mock.calls[0] as [Record<string, unknown>, unknown]
      expect(registration).toMatchObject({
        id: stableScheduleUuid(SYNC_EXCEL_RETENTION_SCHEDULE_KEY),
        scopeType: 'system',
        scheduleType: 'cron',
        scheduleValue: '0 3 * * *',
        timezone: 'UTC',
        targetType: 'queue',
        targetQueue: RETENTION_PRUNE_QUEUE,
        targetPayload: { module: SYNC_EXCEL_MODULE_ID },
        sourceType: 'module',
        sourceModule: SYNC_EXCEL_MODULE_ID,
      })
      expect('isEnabled' in registration).toBe(false)
      expect(txOptions).toEqual({ em: txEm, afterCommit })
    })

    it('no-ops cleanly when schedulerService is not registered', async () => {
      const resolve = jest.fn()
      const result = await registerSyncExcelRetentionSchedule({
        hasRegistration: () => false,
        resolve,
      })

      expect(result).toEqual({
        registered: false,
        scheduleId: stableScheduleUuid(SYNC_EXCEL_RETENTION_SCHEDULE_KEY),
        key: SYNC_EXCEL_RETENTION_SCHEDULE_KEY,
        queue: RETENTION_PRUNE_QUEUE,
        reason: 'scheduler_unavailable',
      })
      expect(resolve).not.toHaveBeenCalled()
    })
  })
})
