import type { EntityManager } from '@mikro-orm/postgresql'
import type { QueuedJob } from '@open-mercato/queue'
import { registerModules, tryGetModules } from '@open-mercato/shared/lib/modules/registry'
import type { Module } from '@open-mercato/shared/modules/registry'
import {
  RETENTION_PRUNE_QUEUE,
  retentionTenantSettingsLockKey,
  type RetentionPrunePayload,
} from '@open-mercato/shared/lib/retention/prune'
import { stableScheduleUuid, type RetentionScheduleContainer } from '@open-mercato/shared/lib/retention/schedule'
import { DAY_MS, resetRetentionWindowWarnings } from '@open-mercato/shared/lib/retention/windows'
import {
  ACTION_LOGS_LEGACY_CONFIG_NAME,
  ACTION_LOGS_RETENTION_ENV_VAR,
  ACTION_LOGS_TABLE,
  ACTION_LOGS_TENANT_CONFIG_NAME,
  AUDIT_LOGS_MODULE_ID,
  AUDIT_LOGS_RETENTION_SCHEDULE_KEY,
  AUDIT_LOGS_RETENTION_WORKER_ID,
  DEFAULT_ACTION_LOGS_RETENTION_DAYS,
  listCandidateActionLogTenantIdsPage,
  parseAuditLogsRetentionCursor,
  pruneAuditLogsOperationalData,
  readActionLogsRetentionDays,
  registerAuditLogsRetentionSchedule,
  resolveTenantActionLogRetentionOverride,
  type AuditLogsActionLogPruner,
  type AuditLogsRetentionConfigServiceLike,
  type AuditLogsRetentionPrunePayload,
} from '../retention'
import handle, {
  handleAuditLogsRetentionPruneJob,
  metadata as workerMetadata,
} from '../../workers/retention-prune'

const TENANT_INHERIT = '00000000-0000-4000-8000-000000000001'
const TENANT_NULL_ROW = '00000000-0000-4000-8000-000000000002'
const TENANT_DISABLED = '00000000-0000-4000-8000-000000000003'
const TENANT_CUSTOM = '00000000-0000-4000-8000-000000000004'
const TENANT_LEGACY = '00000000-0000-4000-8000-000000000005'

function createMockEm(tenantIds: string[] = []): {
  em: EntityManager
  execute: jest.Mock
} {
  const execute = jest.fn(async () => tenantIds.map((tenant_id) => ({ tenant_id })))
  const em = {
    fork: jest.fn(() => em),
    execute,
    transactional: jest.fn(async <T>(run: (txEm: EntityManager) => Promise<T>) => run(em as unknown as EntityManager)),
  } as unknown as EntityManager
  return { em, execute }
}

function createConfigContainer(configService?: AuditLogsRetentionConfigServiceLike | null) {
  return {
    resolve: jest.fn((name: string) => {
      if (name === 'moduleConfigService') return configService
      return undefined
    }),
  }
}

describe('audit_logs operational retention helpers & worker', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    resetRetentionWindowWarnings()
  })

  it('declares shared retention-prune queue metadata', () => {
    expect(workerMetadata).toEqual({
      queue: RETENTION_PRUNE_QUEUE,
      id: AUDIT_LOGS_RETENTION_WORKER_ID,
      concurrency: 1,
    })
  })

  it('reads OM_AUDIT_LOGS_ACTION_LOGS_RETENTION_DAYS with default 365, 0 opt-off, positive integers >= 1, and warn-once fallback', () => {
    const warn = jest.fn()
    const logger = { warn }

    expect(readActionLogsRetentionDays({ env: {}, logger })).toBe(DEFAULT_ACTION_LOGS_RETENTION_DAYS)
    expect(readActionLogsRetentionDays({ env: { [ACTION_LOGS_RETENTION_ENV_VAR]: '' }, logger })).toBe(365)
    expect(readActionLogsRetentionDays({ env: { [ACTION_LOGS_RETENTION_ENV_VAR]: '0' }, logger })).toBeNull()
    expect(readActionLogsRetentionDays({ env: { [ACTION_LOGS_RETENTION_ENV_VAR]: '1' }, logger })).toBe(1)
    expect(readActionLogsRetentionDays({ env: { [ACTION_LOGS_RETENTION_ENV_VAR]: '14' }, logger })).toBe(14)
    expect(warn).not.toHaveBeenCalled()

    expect(readActionLogsRetentionDays({ env: { [ACTION_LOGS_RETENTION_ENV_VAR]: '-5' }, logger })).toBe(365)
    expect(readActionLogsRetentionDays({ env: { [ACTION_LOGS_RETENTION_ENV_VAR]: 'invalid' }, logger })).toBe(365)
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it('resolves tenant overrides from moduleConfigService without instance fallback or Enterprise coupling', async () => {
    const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() }

    // Missing container or service -> inherit
    expect(await resolveTenantActionLogRetentionOverride(null, TENANT_INHERIT, logger)).toBe('inherit')
    expect(await resolveTenantActionLogRetentionOverride(createConfigContainer(undefined), TENANT_INHERIT, logger)).toBe('inherit')

    // getTenantRecords path: missing, null, 0, >0, legacy, primary null overriding legacy >0
    const getTenantRecords = jest.fn(async (tenantId: string) => {
      if (tenantId === TENANT_INHERIT) return []
      if (tenantId === TENANT_NULL_ROW) {
        return [
          {
            moduleId: AUDIT_LOGS_MODULE_ID,
            name: ACTION_LOGS_TENANT_CONFIG_NAME,
            value: null,
            tenantId,
            source: 'tenant' as const,
          },
          {
            moduleId: AUDIT_LOGS_MODULE_ID,
            name: ACTION_LOGS_LEGACY_CONFIG_NAME,
            value: 180,
            tenantId,
            source: 'tenant' as const,
          },
        ]
      }
      if (tenantId === TENANT_DISABLED) {
        return [
          {
            moduleId: AUDIT_LOGS_MODULE_ID,
            name: ACTION_LOGS_TENANT_CONFIG_NAME,
            value: 0,
            tenantId,
            source: 'tenant' as const,
          },
        ]
      }
      if (tenantId === TENANT_CUSTOM) {
        return [
          {
            moduleId: AUDIT_LOGS_MODULE_ID,
            name: ACTION_LOGS_TENANT_CONFIG_NAME,
            value: 120,
            tenantId,
            source: 'tenant' as const,
          },
        ]
      }
      if (tenantId === TENANT_LEGACY) {
        return [
          {
            moduleId: AUDIT_LOGS_MODULE_ID,
            name: ACTION_LOGS_LEGACY_CONFIG_NAME,
            value: '90',
            tenantId,
            source: 'tenant' as const,
          },
        ]
      }
      return []
    })

    const container = createConfigContainer({ getTenantRecords })
    expect(await resolveTenantActionLogRetentionOverride(container, TENANT_INHERIT, logger)).toBe('inherit')
    expect(await resolveTenantActionLogRetentionOverride(container, TENANT_NULL_ROW, logger)).toBe('inherit')
    expect(await resolveTenantActionLogRetentionOverride(container, TENANT_DISABLED, logger)).toBe('disabled')
    expect(await resolveTenantActionLogRetentionOverride(container, TENANT_CUSTOM, logger)).toBe('custom')
    expect(await resolveTenantActionLogRetentionOverride(container, TENANT_LEGACY, logger)).toBe('custom')

    // getRecord fallback ignores instance-level defaults
    const getRecordContainer = createConfigContainer({
      getRecord: jest.fn(async (_mod, name) =>
        name === ACTION_LOGS_TENANT_CONFIG_NAME
          ? {
              moduleId: AUDIT_LOGS_MODULE_ID,
              name,
              value: 180,
              tenantId: null,
              source: 'instance' as const,
            }
          : null,
      ),
    })
    expect(await resolveTenantActionLogRetentionOverride(getRecordContainer, TENANT_INHERIT, logger)).toBe('inherit')

    // Disabled configs module -> inherit without querying
    const previousModules: Module[] | null = tryGetModules()
    try {
      registerModules([{ id: 'audit_logs' }])
      getTenantRecords.mockClear()
      expect(await resolveTenantActionLogRetentionOverride(container, TENANT_CUSTOM, logger)).toBe('inherit')
      expect(getTenantRecords).not.toHaveBeenCalled()
    } finally {
      if (previousModules) registerModules(previousModules)
      else delete (globalThis as Record<string, unknown>).__openMercatoModulesRegistry__
    }

    // Read failure -> fail closed ('error')
    const throwingContainer = createConfigContainer({
      getTenantRecords: jest.fn(async () => {
        throw new Error('db unreachable')
      }),
    })
    expect(await resolveTenantActionLogRetentionOverride(throwingContainer, TENANT_INHERIT, logger)).toBe('error')
    expect(logger.warn).toHaveBeenCalledTimes(1)
  })

  it('does nothing when OM_AUDIT_LOGS_ACTION_LOGS_RETENTION_DAYS=0', async () => {
    const { em, execute } = createMockEm([TENANT_INHERIT])
    const pruner: AuditLogsActionLogPruner = {
      pruneExpiredActionLogs: jest.fn(),
      pruneExpiredTenantlessActionLogs: jest.fn(),
    }

    const result = await pruneAuditLogsOperationalData({
      em,
      actionLogService: pruner,
      env: { [ACTION_LOGS_RETENTION_ENV_VAR]: '0' },
      logReport: false,
    })

    expect(result.results).toHaveLength(1)
    expect(result.results[0].disabled).toBe(true)
    expect(result.totalAffected).toBe(0)
    expect(execute).not.toHaveBeenCalled()
    expect(pruner.pruneExpiredActionLogs).not.toHaveBeenCalled()
    expect(pruner.pruneExpiredTenantlessActionLogs).not.toHaveBeenCalled()
  })

  it('prunes inheriting tenants and tenantless rows using custom window >= 1 while skipping tenants with 0 or > 0 overrides', async () => {
    const now = new Date('2026-12-25T03:00:00.000Z')
    const expectedCutoff = new Date(now.getTime() - 14 * DAY_MS)
    const { em } = createMockEm([
      TENANT_INHERIT,
      TENANT_NULL_ROW,
      TENANT_DISABLED,
      TENANT_CUSTOM,
      TENANT_LEGACY,
    ])
    const pruner: AuditLogsActionLogPruner = {
      pruneExpiredActionLogs: jest.fn(async (scope) => ({
        deleted: scope.tenantId === TENANT_INHERIT ? 4 : 2,
        anonymized: 0,
        done: true,
      })),
      pruneExpiredTenantlessActionLogs: jest.fn(async () => ({
        deleted: 3,
        anonymized: 0,
        done: true,
      })),
    }
    const container = createConfigContainer({
      getTenantRecords: jest.fn(async (tenantId: string) => {
        if (tenantId === TENANT_NULL_ROW) {
          return [{ moduleId: AUDIT_LOGS_MODULE_ID, name: ACTION_LOGS_TENANT_CONFIG_NAME, value: null, tenantId, source: 'tenant' as const }]
        }
        if (tenantId === TENANT_DISABLED) {
          return [{ moduleId: AUDIT_LOGS_MODULE_ID, name: ACTION_LOGS_TENANT_CONFIG_NAME, value: 0, tenantId, source: 'tenant' as const }]
        }
        if (tenantId === TENANT_CUSTOM) {
          return [{ moduleId: AUDIT_LOGS_MODULE_ID, name: ACTION_LOGS_TENANT_CONFIG_NAME, value: 180, tenantId, source: 'tenant' as const }]
        }
        if (tenantId === TENANT_LEGACY) {
          return [{ moduleId: AUDIT_LOGS_MODULE_ID, name: ACTION_LOGS_LEGACY_CONFIG_NAME, value: 90, tenantId, source: 'tenant' as const }]
        }
        return []
      }),
    })

    const result = await pruneAuditLogsOperationalData({
      em,
      container,
      actionLogService: pruner,
      now,
      batchSize: 250,
      env: { [ACTION_LOGS_RETENTION_ENV_VAR]: '14' },
      logReport: false,
    })

    expect(result.results[0]).toMatchObject({
      table: ACTION_LOGS_TABLE,
      windowDays: 14,
      disabled: false,
      affected: 9,
      hasMore: false,
    })
    expect(result.skippedTenants).toBe(3)
    expect(result.tenantErrors).toBe(0)
    expect(pruner.pruneExpiredActionLogs).toHaveBeenCalledTimes(2)
    expect(pruner.pruneExpiredActionLogs).toHaveBeenNthCalledWith(
      1,
      { tenantId: TENANT_INHERIT },
      expectedCutoff,
      expect.objectContaining({ dryRun: false, limit: 250 }),
    )
    expect(pruner.pruneExpiredActionLogs).toHaveBeenNthCalledWith(
      2,
      { tenantId: TENANT_NULL_ROW },
      expectedCutoff,
      expect.objectContaining({ dryRun: false, limit: 250 }),
    )
    expect(pruner.pruneExpiredTenantlessActionLogs).toHaveBeenCalledWith(
      expectedCutoff,
      expect.objectContaining({ dryRun: false, limit: 250 }),
    )
  })

  it('isolates per-tenant errors and enqueues a coalesced continuation when maxBatches is reached', async () => {
    const now = new Date('2026-12-25T03:00:00.000Z')
    const { em } = createMockEm([TENANT_INHERIT, TENANT_NULL_ROW])
    const enqueue = jest.fn(async () => 'cont-1')
    const pruner: AuditLogsActionLogPruner = {
      pruneExpiredActionLogs: jest.fn(async (scope) => {
        if (scope.tenantId === TENANT_INHERIT) {
          throw new Error('KMS sealed for tenant 1')
        }
        return { deleted: 5, anonymized: 0, done: false }
      }),
      pruneExpiredTenantlessActionLogs: jest.fn(async () => ({ deleted: 0, anonymized: 0, done: true })),
    }
    const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() }

    const result = await pruneAuditLogsOperationalData({
      em,
      actionLogService: pruner,
      now,
      batchSize: 5,
      maxBatches: 1,
      continuationQueue: { enqueue },
      logger,
      logReport: false,
    })

    expect(result.tenantErrors).toBe(1)
    expect(result.totalAffected).toBe(5)
    expect(result.hasMore).toBe(true)
    expect(result.continuationQueued).toBe(true)
    expect(enqueue).toHaveBeenCalledWith(
      {
        module: AUDIT_LOGS_MODULE_ID,
        cursor: {
          phase: 'tenants',
          afterTenantId: TENANT_INHERIT,
          currentTenantId: TENANT_NULL_ROW,
        },
      },
      { coalesce: { key: `${RETENTION_PRUNE_QUEUE}:${AUDIT_LOGS_MODULE_ID}` } },
    )
  })

  it('ignores non-audit_logs queue payloads and registers the operational schedule omitting isEnabled', async () => {
    const { em } = createMockEm()
    const ctx = {
      jobId: 'job-1',
      attemptNumber: 1,
      queueName: RETENTION_PRUNE_QUEUE,
      resolve: jest.fn((name: string) => (name === 'em' ? em : undefined)),
    }

    const ignored = await handleAuditLogsRetentionPruneJob(
      { id: 'job-1', payload: { module: 'query_index' } } as QueuedJob<RetentionPrunePayload>,
      ctx,
    )
    expect(ignored).toBeNull()
    expect(ctx.resolve).not.toHaveBeenCalled()

    await expect(
      handle({ id: 'job-2', payload: { module: 'query_index' } } as QueuedJob<RetentionPrunePayload>, ctx),
    ).resolves.toBeUndefined()

    const register = jest.fn(async () => {})
    const scheduleContainer: RetentionScheduleContainer = {
      hasRegistration: (name) => name === 'schedulerService',
      resolve: jest.fn(() => ({ register })) as RetentionScheduleContainer['resolve'],
    }
    const scheduled = await registerAuditLogsRetentionSchedule(scheduleContainer)
    expect(scheduled).toEqual({
      registered: true,
      scheduleId: stableScheduleUuid(AUDIT_LOGS_RETENTION_SCHEDULE_KEY),
      key: AUDIT_LOGS_RETENTION_SCHEDULE_KEY,
      queue: RETENTION_PRUNE_QUEUE,
    })
    expect(register).toHaveBeenCalledWith(
      expect.objectContaining({
        id: stableScheduleUuid(AUDIT_LOGS_RETENTION_SCHEDULE_KEY),
        scopeType: 'system',
        scheduleType: 'cron',
        scheduleValue: '0 3 * * *',
        timezone: 'UTC',
        targetQueue: RETENTION_PRUNE_QUEUE,
        targetPayload: { module: AUDIT_LOGS_MODULE_ID },
        sourceModule: AUDIT_LOGS_MODULE_ID,
      }),
    )
    expect('isEnabled' in (register.mock.calls[0]?.[0] as Record<string, unknown>)).toBe(false)
  })

  it('skips zero-progress tenants in the same batch so unreadable/protected rows never trigger infinite continuations', async () => {
    const { em } = createMockEm(['tenant-unreadable', 'tenant-prunable'])
    const actionLogService: AuditLogsActionLogPruner = {
      pruneExpiredActionLogs: jest.fn(async (scope) => {
        if (scope.tenantId === 'tenant-unreadable') {
          return { deleted: 0, anonymized: 0, done: true }
        }
        return { deleted: 2, anonymized: 0, done: true }
      }),
      pruneExpiredTenantlessActionLogs: jest.fn(async () => ({ deleted: 0, anonymized: 0, done: true })),
    }
    const enqueue = jest.fn(async () => {})

    const result = await pruneAuditLogsOperationalData({
      em,
      container: createConfigContainer({ getTenantRecords: jest.fn(async () => []) }),
      actionLogService,
      now: new Date('2026-12-25T03:00:00.000Z'),
      env: {},
      maxBatches: 1,
      continuationQueue: { enqueue },
      logReport: false,
    })

    // First batch advances past tenant-unreadable (0 deleted) and deletes tenant-prunable (2 deleted)
    expect(actionLogService.pruneExpiredActionLogs).toHaveBeenCalledTimes(2)
    expect(result.totalAffected).toBe(2)
    expect(result.hasMore).toBe(true)
    expect(result.continuationQueued).toBe(true)
    expect(enqueue).toHaveBeenCalledTimes(1)

    // Continuation run where only unreadable/protected rows remain terminates with hasMore: false and zero enqueues
    const { em: em2 } = createMockEm(['tenant-unreadable'])
    const enqueue2 = jest.fn(async () => {})
    const actionLogService2: AuditLogsActionLogPruner = {
      pruneExpiredActionLogs: jest.fn(async () => ({ deleted: 0, anonymized: 0, done: true })),
      pruneExpiredTenantlessActionLogs: jest.fn(async () => ({ deleted: 0, anonymized: 0, done: true })),
    }
    const result2 = await pruneAuditLogsOperationalData({
      em: em2,
      container: createConfigContainer({ getTenantRecords: jest.fn(async () => []) }),
      actionLogService: actionLogService2,
      now: new Date('2026-12-25T03:00:00.000Z'),
      env: {},
      maxBatches: 1,
      continuationQueue: { enqueue: enqueue2 },
      logReport: false,
    })

    expect(result2.hasMore).toBe(false)
    expect(result2.continuationQueued).toBe(false)
    expect(enqueue2).not.toHaveBeenCalled()
  })

  it('fails closed on corrupted non-null override values, respects budgetMs during zero-progress scans, and isolates tenantless prune errors', async () => {
    const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() }
    const corruptedContainer = createConfigContainer({
      getTenantRecords: jest.fn(async () => [
        {
          moduleId: AUDIT_LOGS_MODULE_ID,
          name: ACTION_LOGS_TENANT_CONFIG_NAME,
          value: 'off',
          tenantId: TENANT_INHERIT,
          source: 'tenant' as const,
        },
      ]),
    })
    await expect(
      resolveTenantActionLogRetentionOverride(corruptedContainer, TENANT_INHERIT, logger),
    ).resolves.toBe('error')

    // Tenantless error is isolated and preserves earlier tenant batch totals + counts tenantErrors
    const { em: emErr } = createMockEm([TENANT_INHERIT, TENANT_NULL_ROW])
    const prunerWithTenantlessFailure: AuditLogsActionLogPruner = {
      pruneExpiredActionLogs: jest.fn(async () => ({ deleted: 3, anonymized: 0, done: true })),
      pruneExpiredTenantlessActionLogs: jest.fn(async () => {
        throw new Error('tenantless failure')
      }),
    }
    const errResult = await pruneAuditLogsOperationalData({
      em: emErr,
      container: createConfigContainer({
        getTenantRecords: jest.fn(async (tenantId: string) => {
          if (tenantId === TENANT_INHERIT) throw new Error('config read boom')
          return []
        }),
      }),
      actionLogService: prunerWithTenantlessFailure,
      now: new Date('2026-12-25T03:00:00.000Z'),
      env: {},
      logger,
      logReport: false,
    })
    expect(errResult.totalAffected).toBe(3)
    expect(errResult.skippedTenants).toBe(1)
    expect(errResult.tenantErrors).toBe(2)

    // Time budget exhausted while scanning skipped/zero-progress targets persists a continuation cursor
    // so the next job resumes after the skipped prefix and prunes the later eligible tenant + tenantless batch.
    let tick = 1000
    const clock = () => tick
    const { em: emBudget } = createMockEm(['t-1', 't-2', 't-3'])
    const queuedPayloads: AuditLogsRetentionPrunePayload[] = []
    const enqueueBudget = jest.fn(async (payload: AuditLogsRetentionPrunePayload) => {
      queuedPayloads.push(payload)
    })
    const prunedTenants: string[] = []
    const tenantlessPrune = jest.fn(async () => ({ deleted: 1, anonymized: 0, done: true }))
    const budgetPruner: AuditLogsActionLogPruner = {
      pruneExpiredActionLogs: jest.fn(async (scope) => {
        prunedTenants.push(scope.tenantId)
        return { deleted: 4, anonymized: 0, done: true }
      }),
      pruneExpiredTenantlessActionLogs: tenantlessPrune,
    }
    const budgetContainer = createConfigContainer({
      getTenantRecords: jest.fn(async (tenantId: string) => {
        tick += 50
        if (tenantId === 't-1' || tenantId === 't-2') {
          return [
            {
              moduleId: AUDIT_LOGS_MODULE_ID,
              name: ACTION_LOGS_TENANT_CONFIG_NAME,
              value: 0,
              tenantId,
              source: 'tenant' as const,
            },
          ]
        }
        return []
      }),
    })

    const budgetResult = await pruneAuditLogsOperationalData({
      em: emBudget,
      container: budgetContainer,
      actionLogService: budgetPruner,
      now: new Date('2026-12-25T03:00:00.000Z'),
      budgetMs: 60,
      clock,
      env: {},
      continuationQueue: { enqueue: enqueueBudget },
      logger,
      logReport: false,
    })

    expect(budgetResult.totalAffected).toBe(0)
    expect(budgetResult.skippedTenants).toBe(2)
    expect(budgetResult.hasMore).toBe(true)
    expect(budgetResult.continuationQueued).toBe(true)
    expect(budgetResult.nextCursor).toEqual({ phase: 'tenants', afterTenantId: 't-2' })
    expect(queuedPayloads).toEqual([
      {
        module: AUDIT_LOGS_MODULE_ID,
        cursor: { phase: 'tenants', afterTenantId: 't-2' },
      },
    ])
    expect(prunedTenants).toEqual([])

    // Continuation job resumes from persisted cursor after 't-2', prunes 't-3' and tenantless rows, and terminates
    const nextPayload = queuedPayloads.shift()!
    const resumedResult = await pruneAuditLogsOperationalData({
      em: emBudget,
      container: budgetContainer,
      actionLogService: budgetPruner,
      now: new Date('2026-12-25T03:00:00.000Z'),
      budgetMs: 200,
      clock,
      cursor: parseAuditLogsRetentionCursor(nextPayload.cursor),
      env: {},
      continuationQueue: { enqueue: enqueueBudget },
      logger,
      logReport: false,
    })
    expect(resumedResult.totalAffected).toBe(5)
    expect(resumedResult.skippedTenants).toBe(0)
    expect(resumedResult.hasMore).toBe(false)
    expect(resumedResult.continuationQueued).toBe(false)
    expect(resumedResult.nextCursor).toBeNull()
    expect(prunedTenants).toEqual(['t-3'])
    expect(tenantlessPrune).toHaveBeenCalledTimes(1)
  })

  it('re-checks tenant policy under advisory lock before each destructive batch so an opt-out between batches preserves remaining rows', async () => {
    const { em, execute } = createMockEm([TENANT_INHERIT])
    let savedOptOut = false
    const getTenantRecords = jest.fn(async (tenantId: string) => {
      if (savedOptOut) {
        return [
          {
            moduleId: AUDIT_LOGS_MODULE_ID,
            name: ACTION_LOGS_TENANT_CONFIG_NAME,
            value: 0,
            tenantId,
            source: 'tenant' as const,
          },
        ]
      }
      return []
    })
    const pruneExpiredActionLogs = jest.fn(async () => {
      // Simulate an administrator saving opt-out (0) right after the first batch completes
      savedOptOut = true
      return { deleted: 2, anonymized: 0, done: false }
    })
    const pruner: AuditLogsActionLogPruner = {
      pruneExpiredActionLogs,
      pruneExpiredTenantlessActionLogs: jest.fn(async () => ({ deleted: 0, anonymized: 0, done: true })),
    }

    const result = await pruneAuditLogsOperationalData({
      em,
      container: createConfigContainer({ getTenantRecords }),
      actionLogService: pruner,
      now: new Date('2026-12-25T03:00:00.000Z'),
      batchSize: 2,
      env: {},
      logReport: false,
    })

    expect(result.totalAffected).toBe(2)
    expect(result.skippedTenants).toBe(1)
    expect(pruneExpiredActionLogs).toHaveBeenCalledTimes(1)
    expect(getTenantRecords).toHaveBeenCalledTimes(2)
    expect(execute).toHaveBeenCalledWith(
      'select pg_advisory_xact_lock(hashtext(?))',
      [retentionTenantSettingsLockKey(TENANT_INHERIT)],
    )
  })

  it('pages candidate tenant discovery with keyset pagination and resumes tenantless row cursors across jobs', async () => {
    const allTenants = [TENANT_INHERIT, TENANT_NULL_ROW, TENANT_DISABLED, TENANT_CUSTOM]
    const execute = jest.fn(async (sqlQuery: string, params?: unknown[]) => {
      if (sqlQuery.includes('pg_advisory_xact_lock')) return []
      const hasAfter = sqlQuery.includes('and tenant_id > ?')
      const afterId = hasAfter ? (params?.[1] as string) : null
      const limit = (hasAfter ? params?.[2] : params?.[1]) as number
      const filtered = afterId ? allTenants.filter((id) => id > afterId) : allTenants
      return filtered.slice(0, limit).map((tenant_id) => ({ tenant_id }))
    })
    const em = {
      fork: jest.fn(() => em),
      execute,
      transactional: jest.fn(async <T>(run: (txEm: EntityManager) => Promise<T>) => run(em as unknown as EntityManager)),
    } as unknown as EntityManager

    const page1 = await listCandidateActionLogTenantIdsPage(em, new Date('2026-01-01T00:00:00.000Z'), { limit: 2 })
    expect(page1).toEqual({ tenantIds: [TENANT_INHERIT, TENANT_NULL_ROW], hasMore: true })
    const page2 = await listCandidateActionLogTenantIdsPage(em, new Date('2026-01-01T00:00:00.000Z'), {
      afterTenantId: page1.tenantIds[1],
      limit: 2,
    })
    expect(page2).toEqual({ tenantIds: [TENANT_DISABLED, TENANT_CUSTOM], hasMore: false })

    // Verify worker resumes tenantless scan cursor across jobs via handleAuditLogsRetentionPruneJob
    const rowCursor1 = { createdAtText: '2025-01-01 00:00:00+00', createdAt: '2025-01-01T00:00:00.000Z', id: 'row-100' }
    const queued: AuditLogsRetentionPrunePayload[] = []
    const tenantlessMock = jest.fn()
      .mockResolvedValueOnce({ deleted: 0, anonymized: 0, done: false, nextCursor: rowCursor1 })
      .mockResolvedValueOnce({ deleted: 1, anonymized: 0, done: true })

    const emptyEm = createMockEm([]).em
    const ctx = {
      jobId: 'job-cursor-1',
      attemptNumber: 1,
      queueName: RETENTION_PRUNE_QUEUE,
      resolve: jest.fn((name: string) => (name === 'em' ? emptyEm : undefined)),
    }

    const run1 = await handleAuditLogsRetentionPruneJob(
      { id: 'job-cursor-1', payload: { module: AUDIT_LOGS_MODULE_ID } } as QueuedJob<AuditLogsRetentionPrunePayload>,
      ctx,
      {
        actionLogService: {
          pruneExpiredActionLogs: jest.fn(async () => ({ deleted: 0, anonymized: 0, done: true })),
          pruneExpiredTenantlessActionLogs: tenantlessMock,
        },
        maxBatches: 1,
        continuationQueue: { enqueue: async (payload) => { queued.push(payload) } },
        logReport: false,
      },
    )
    expect(run1?.hasMore).toBe(true)
    expect(queued).toEqual([
      { module: AUDIT_LOGS_MODULE_ID, cursor: { phase: 'tenantless', rowCursor: rowCursor1 } },
    ])

    const run2 = await handleAuditLogsRetentionPruneJob(
      { id: 'job-cursor-2', payload: queued[0] } as QueuedJob<AuditLogsRetentionPrunePayload>,
      ctx,
      {
        actionLogService: {
          pruneExpiredActionLogs: jest.fn(async () => ({ deleted: 0, anonymized: 0, done: true })),
          pruneExpiredTenantlessActionLogs: tenantlessMock,
        },
        maxBatches: 1,
        continuationQueue: { enqueue: async (payload) => { queued.push(payload) } },
        logReport: false,
      },
    )
    expect(run2?.totalAffected).toBe(1)
    expect(run2?.hasMore).toBe(false)
    expect(tenantlessMock).toHaveBeenNthCalledWith(
      2,
      expect.any(Date),
      expect.objectContaining({ cursor: rowCursor1 }),
    )
  })
})
