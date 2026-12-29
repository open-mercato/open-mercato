import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import type { Module } from '@open-mercato/shared/modules/registry'
import type { PrivacyHandler } from '@open-mercato/shared/modules/privacy'
import type { DataExitSubjectActor } from '../../../lib/data-exit-subject-contract'
import { GET as operationStatusGet } from '../api/operations/[id]/route'
import { POST as retentionApplyPost } from '../api/retention/apply/route'
import { POST as retentionPreviewPost } from '../api/retention/preview/route'
import { PUT as retentionSchedulePut } from '../api/retention/schedule/route'
import cliCommands, { runPrivacyOperationStatusCli, runPrivacyRetentionCli } from '../cli'
import { PrivacyGovernanceOperation, PrivacyGovernancePlan } from '../data/entities'
import * as accessMod from '../lib/access'
import { PrivacyCliError } from '../lib/cliClient'
import * as privacyConstants from '../lib/constants'
import {
  PRIVACY_DATA_RETENTION_QUEUE,
  PRIVACY_DATA_RETENTION_SCHEDULE_ID,
  PRIVACY_DATA_RETENTION_WORKER_ID,
  PRIVACY_DISPATCH_QUEUE,
  PRIVACY_DISPATCH_SCHEDULE_ID,
  PRIVACY_RETENTION_MANAGE_FEATURE,
  PRIVACY_RETENTION_QUEUE,
  PRIVACY_RETENTION_RUNNER_SERVICE_DI_KEY,
  PRIVACY_RETENTION_SCHEDULE_FEATURE,
  PRIVACY_RETENTION_SCHEDULE_ID,
  PRIVACY_TENANT_PURGE_QUEUE,
} from '../lib/constants'
import { isPrivacyRequestError } from '../lib/errors'
import {
  claimOperationLease,
  computePlanDigest,
  consumePlanAndCreateOperation,
  finalizeOperation,
  issueGovernancePlan,
  renewOperationLease,
} from '../lib/operationLedger'
import {
  createPrivacyRetentionRunnerService,
  registerPrivacyDataRetentionSchedule,
  type PrivacyRetentionJobPayload,
} from '../lib/retentionRunnerService'
import type { PrivacyRetentionSettingsService } from '../lib/retentionSettingsService'
import { registerPrivacySchedules } from '../setup'
import { metadata as dispatchWorkerMeta } from '../workers/dispatch-request-actions'
import { metadata as retentionWorkerMeta } from '../workers/retention'
import { metadata as retentionSweepWorkerMeta } from '../workers/retention-sweep'
import { metadata as tenantPurgeWorkerMeta } from '../workers/tenant-purge'
import enLocale from '../i18n/en.json'
import deLocale from '../i18n/de.json'
import esLocale from '../i18n/es.json'
import koLocale from '../i18n/ko.json'
import plLocale from '../i18n/pl.json'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  })),
}))

jest.mock('../events', () => ({
  emitPrivacyEvent: jest.fn(async () => {}),
}))

const TENANT_A = '00000000-0000-4000-8000-000000000001'
const TENANT_B = '00000000-0000-4000-8000-000000000002'
const TENANT_INACTIVE = '00000000-0000-4000-8000-000000000003'
const USER_ADMIN = '00000000-0000-4000-8000-000000000091'
const USER_OTHER = '00000000-0000-4000-8000-000000000092'
const USER_SUPER = '00000000-0000-4000-8000-000000000099'

function makeActor(overrides: Partial<DataExitSubjectActor> = {}): DataExitSubjectActor {
  return {
    userId: USER_ADMIN,
    tenantId: TENANT_A,
    organizationId: null,
    isSuperAdmin: false,
    features: [PRIVACY_RETENTION_MANAGE_FEATURE],
    allowedOrganizationIds: null,
    isApiKey: false,
    ...overrides,
  }
}

type TenantRow = { id: string; isActive: boolean; deletedAt: Date | null }
type ScheduleRow = { id: string; isEnabled: boolean; nextRunAt: Date | null }

function createInMemoryGovernanceEm(
  options: {
    tenants?: TenantRow[]
    schedules?: Map<string, ScheduleRow>
  } = {},
) {
  const plans: PrivacyGovernancePlan[] = []
  const operations: PrivacyGovernanceOperation[] = []
  const tenants: TenantRow[] = options.tenants ?? [
    { id: TENANT_A, isActive: true, deletedAt: null },
    { id: TENANT_B, isActive: true, deletedAt: null },
    { id: TENANT_INACTIVE, isActive: false, deletedAt: new Date('2026-12-01T00:00:00.000Z') },
  ]
  const schedules = options.schedules ?? new Map<string, ScheduleRow>()

  function matchesWhere(row: Record<string, unknown>, where: Record<string, unknown>): boolean {
    for (const [key, cond] of Object.entries(where)) {
      if (key === '$or' && Array.isArray(cond)) {
        if (!cond.some((sub) => matchesWhere(row, sub as Record<string, unknown>))) return false
        continue
      }
      const val = row[key]
      if (cond && typeof cond === 'object' && !(cond instanceof Date)) {
        const op = cond as Record<string, unknown>
        if ('$in' in op && Array.isArray(op.$in)) {
          if (!op.$in.includes(val)) return false
          continue
        }
        if ('$lte' in op && op.$lte instanceof Date) {
          if (!(val instanceof Date) || val.getTime() > op.$lte.getTime()) return false
          continue
        }
      }
      if (val !== cond) return false
    }
    return true
  }

  function storeFor(entity: unknown): Array<Record<string, unknown>> {
    if (entity === PrivacyGovernancePlan) return plans as unknown as Array<Record<string, unknown>>
    if (entity === PrivacyGovernanceOperation) return operations as unknown as Array<Record<string, unknown>>
    throw new Error(`Unexpected entity in test EM: ${String(entity)}`)
  }

  const em = {
    fork: () => em,
    transactional: async <T>(fn: (tx: EntityManager) => Promise<T>): Promise<T> => fn(em as unknown as EntityManager),
    execute: jest.fn(async () => []),
    getConnection: () => ({
      execute: jest.fn(async (sql: string, params: unknown[] = []) => {
        const lower = sql.toLowerCase()
        if (lower.includes('from tenants where id = ?')) {
          const found = tenants.find((t) => t.id === params[0])
          return found ? [{ isActive: found.isActive, deletedAt: found.deletedAt }] : []
        }
        if (lower.includes('from tenants where deleted_at is null and is_active = true')) {
          return tenants
            .filter((t) => t.deletedAt === null && t.isActive)
            .sort((a, b) => a.id.localeCompare(b.id, 'en'))
            .map((t) => ({ id: t.id }))
        }
        if (lower.includes('from scheduled_jobs where id = ?')) {
          const found = schedules.get(String(params[0]))
          return found ? [{ id: found.id, isEnabled: found.isEnabled, nextRunAt: found.nextRunAt }] : []
        }
        return []
      }),
    }),
    getRepository: (entity: unknown) => {
      const store = storeFor(entity)
      return {
        create: (data: Record<string, unknown>) => ({ ...data }),
        findOne: async (where: Record<string, unknown>) =>
          store.find((row) => matchesWhere(row, where)) ?? null,
        find: async (where: Record<string, unknown>, opts?: { limit?: number }) => {
          const matched = store.filter((row) => matchesWhere(row, where))
          return opts?.limit ? matched.slice(0, opts.limit) : matched
        },
      }
    },
    persist: (entity: Record<string, unknown>) => {
      if ('tokenHash' in entity) {
        if (!plans.includes(entity as unknown as PrivacyGovernancePlan)) {
          plans.push(entity as unknown as PrivacyGovernancePlan)
        }
      } else if ('triggerSource' in entity) {
        if (!operations.includes(entity as unknown as PrivacyGovernanceOperation)) {
          operations.push(entity as unknown as PrivacyGovernanceOperation)
        }
      }
    },
    flush: async () => {},
  }

  return {
    em: em as unknown as EntityManager,
    plans,
    operations,
    tenants,
    schedules,
  }
}

function createFakeSettingsService(
  daysByTenant: Record<string, Record<string, number | null>>,
  updatedAtByTenant: Record<string, string | null> = {},
): PrivacyRetentionSettingsService {
  const registered = [
    {
      classId: 'audit_logs.action_logs',
      moduleId: 'audit_logs',
      handler: 'auditLogsPrivacyHandler',
      settingKey: 'audit_logs.retention.actionLogDays',
      configName: 'retention.actionLogDays',
      tables: ['action_logs'],
      minDays: 90,
      recommendedDays: 365,
      installationDefault: {
        envVar: 'OM_AUDIT_LOGS_ACTION_LOGS_RETENTION_DAYS',
        defaultDays: 365,
      },
      labelKey: null,
    },
    {
      classId: 'sales.documents',
      moduleId: 'sales',
      handler: 'salesPrivacyHandler',
      settingKey: 'sales.retention.commercialRecordsDays',
      configName: 'retention.commercialRecordsDays',
      tables: ['sales_orders'],
      minDays: 1,
      recommendedDays: null,
      installationDefault: null,
      labelKey: null,
    },
  ]

  return {
    listRegisteredClasses: () => registered,
    assertRetentionTenantAccess: (actor, tenantId) => {
      if (!actor.features.includes(PRIVACY_RETENTION_MANAGE_FEATURE) && !actor.isSuperAdmin) {
        throw new Error('forbidden')
      }
      if (!actor.isSuperAdmin && actor.tenantId !== tenantId) {
        throw new Error('scope_forbidden')
      }
    },
    getSettings: async ({ tenantId }) => ({
      classes: registered.map((c) => ({
        classId: c.classId,
        settingKey: c.settingKey,
        days: daysByTenant[tenantId]?.[c.settingKey] ?? null,
        moduleId: c.moduleId,
        minDays: c.minDays,
        recommendedDays: c.recommendedDays,
        installationDefaultDays: c.installationDefault ? c.installationDefault.defaultDays : null,
        labelKey: c.labelKey,
      })),
      updatedAt: updatedAtByTenant[tenantId] ?? null,
    }),
    getEffectiveTenantSettings: async (tenantId) => ({
      classes: registered.map((c) => ({
        classId: c.classId,
        settingKey: c.settingKey,
        days: daysByTenant[tenantId]?.[c.settingKey] ?? null,
        moduleId: c.moduleId,
        minDays: c.minDays,
        recommendedDays: c.recommendedDays,
        installationDefaultDays: c.installationDefault ? c.installationDefault.defaultDays : null,
        labelKey: c.labelKey,
      })),
      updatedAt: updatedAtByTenant[tenantId] ?? null,
    }),
    updateSettings: async () => {
      throw new Error('not used in runner tests')
    },
  }
}

describe('Enterprise retention Phase 2 — workers, schedule, ledger, runner, API & CLI parity', () => {
  it('preserves worker ids while keeping all privacy BullMQ queue names free of colons', () => {
    expect(dispatchWorkerMeta).toEqual({
      queue: PRIVACY_DISPATCH_QUEUE,
      id: 'privacy:dispatch-request-actions',
      concurrency: 1,
    })
    expect(retentionSweepWorkerMeta).toEqual({
      queue: PRIVACY_RETENTION_QUEUE,
      id: 'privacy:retention-sweep',
      concurrency: 1,
    })
    expect(retentionWorkerMeta).toEqual({
      queue: PRIVACY_DATA_RETENTION_QUEUE,
      id: PRIVACY_DATA_RETENTION_WORKER_ID,
      concurrency: 1,
    })
    expect(tenantPurgeWorkerMeta).toEqual({
      queue: PRIVACY_TENANT_PURGE_QUEUE,
      id: 'privacy:tenant-purge',
      concurrency: 1,
    })
    expect(PRIVACY_DISPATCH_QUEUE).toBe('privacy-dispatch-request-actions')
    expect(PRIVACY_RETENTION_QUEUE).toBe('privacy-retention-sweep')

    const exportedQueues = Object.entries(privacyConstants)
      .filter(([name]) => name.endsWith('_QUEUE'))
      .map(([name, value]) => ({ name, value }))
    expect(exportedQueues.length).toBeGreaterThanOrEqual(4)
    for (const { name, value } of exportedQueues) {
      expect(typeof value).toBe('string')
      expect({ name, hasColon: String(value).includes(':') }).toEqual({ name, hasColon: false })
    }
    for (const meta of [dispatchWorkerMeta, retentionSweepWorkerMeta, retentionWorkerMeta, tenantPurgeWorkerMeta]) {
      expect(meta.queue).not.toContain(':')
    }

    expect(cliCommands.map((cmd) => cmd.command)).toEqual([
      'requests',
      'retention',
      'purge-tenant',
      'operation-status',
    ])
  })

  it('registers all 3 privacy schedules idempotently via setup.ts and shared registration helper', async () => {
    const schedules = new Map<string, ScheduleRow>()
    const { em } = createInMemoryGovernanceEm({ schedules })
    const registerCalls: Array<Record<string, unknown>> = []
    const schedulerService = {
      register: jest.fn(async (reg: Record<string, unknown>) => {
        registerCalls.push(reg)
        schedules.set(String(reg.id), {
          id: String(reg.id),
          isEnabled: reg.isEnabled !== false,
          nextRunAt: new Date('2026-12-15T03:17:00.000Z'),
        })
      }),
    }
    const container = {
      hasRegistration: (k: string) => k === 'schedulerService' || k === 'em',
      resolve: (k: string) => (k === 'schedulerService' ? schedulerService : em),
    }

    expect(await registerPrivacySchedules(container)).toBe(true)
    expect(registerCalls.map((r) => ({ id: r.id, targetQueue: r.targetQueue }))).toEqual([
      { id: PRIVACY_DISPATCH_SCHEDULE_ID, targetQueue: PRIVACY_DISPATCH_QUEUE },
      { id: PRIVACY_RETENTION_SCHEDULE_ID, targetQueue: PRIVACY_RETENTION_QUEUE },
      { id: PRIVACY_DATA_RETENTION_SCHEDULE_ID, targetQueue: PRIVACY_DATA_RETENTION_QUEUE },
    ])
    for (const call of registerCalls) {
      expect(String(call.targetQueue)).not.toContain(':')
    }
    expect(registerCalls[2]).toMatchObject({
      id: PRIVACY_DATA_RETENTION_SCHEDULE_ID,
      scopeType: 'system',
      targetType: 'queue',
      targetQueue: PRIVACY_DATA_RETENTION_QUEUE,
      sourceModule: 'privacy',
      isEnabled: true,
    })

    // Re-running registration is idempotent and returns the same schedule status
    const first = await registerPrivacyDataRetentionSchedule(container)
    const second = await registerPrivacyDataRetentionSchedule(container)
    expect(first).toEqual({
      scheduleId: PRIVACY_DATA_RETENTION_SCHEDULE_ID,
      enabled: true,
      nextRunAt: '2026-12-15T03:17:00.000Z',
    })
    expect(second).toEqual(first)
    expect(schedules.size).toBe(3)
  })

  it('keeps all 5 i18n locale files in exact key parity after Phase 2 additions', () => {
    const enKeys = Object.keys(enLocale).sort()
    expect(enKeys).toEqual(
      expect.arrayContaining([
        'privacy.errors.operation_in_progress',
        'privacy.errors.scheduler_unavailable',
        'privacy.errors.tenant_ineligible',
      ]),
    )
    for (const [name, locale] of Object.entries({ de: deLocale, es: esLocale, ko: koLocale, pl: plLocale })) {
      expect({ name, keys: Object.keys(locale).sort() }).toEqual({ name, keys: enKeys })
    }
  })

  it('enforces 15-min plan token TTL, actor/scope binding, double-consume prevention, and lease mechanics', async () => {
    const { em, operations } = createInMemoryGovernanceEm()
    const baseTime = new Date('2026-12-14T10:00:00.000Z')
    const digest = computePlanDigest({ tenantId: TENANT_A, days: 90 })

    const issued = await issueGovernancePlan(em, {
      kind: 'retention',
      tenantId: TENANT_A,
      actor: makeActor(),
      planDigest: digest,
      policySnapshot: { tenantId: TENANT_A },
      canApply: true,
      now: baseTime,
    })
    expect(issued.planHash.startsWith('prv_plan_')).toBe(true)
    expect(issued.expiresAt.toISOString()).toBe('2026-12-14T10:15:00.000Z')

    // Wrong actor rejected with 409 plan_mismatch
    await expect(
      consumePlanAndCreateOperation(em, {
        kind: 'retention',
        tenantId: TENANT_A,
        actor: makeActor({ userId: USER_OTHER }),
        planHash: issued.planHash,
        triggerSource: 'manual_api',
        now: new Date('2026-12-14T10:05:00.000Z'),
      }),
    ).rejects.toMatchObject({ code: 'plan_mismatch', status: 409 })

    // Expired token rejected with 409 plan_expired
    await expect(
      consumePlanAndCreateOperation(em, {
        kind: 'retention',
        tenantId: TENANT_A,
        actor: makeActor(),
        planHash: issued.planHash,
        triggerSource: 'manual_api',
        now: new Date('2026-12-14T10:16:00.000Z'),
      }),
    ).rejects.toMatchObject({ code: 'plan_expired', status: 409 })

    // Valid consume creates queued op
    const op = await consumePlanAndCreateOperation(em, {
      kind: 'retention',
      tenantId: TENANT_A,
      actor: makeActor(),
      planHash: issued.planHash,
      triggerSource: 'manual_api',
      now: new Date('2026-12-14T10:05:00.000Z'),
    })
    expect(op.status).toBe('queued')
    expect(operations).toHaveLength(1)

    // Repeat submission while active returns 409 operation_in_progress
    await expect(
      consumePlanAndCreateOperation(em, {
        kind: 'retention',
        tenantId: TENANT_A,
        actor: makeActor(),
        planHash: issued.planHash,
        triggerSource: 'manual_api',
        now: new Date('2026-12-14T10:06:00.000Z'),
      }),
    ).rejects.toMatchObject({ code: 'operation_in_progress', status: 409 })

    // Lease claim, duplicate claim blocked, expired lease reclaim, renew & finalize
    const claimed1 = await claimOperationLease(em, op.id, {
      now: new Date('2026-12-14T10:06:00.000Z'),
      leaseMs: 60_000,
    })
    expect(claimed1.claimed).toBe(true)
    if (!claimed1.claimed) return

    const claimedDup = await claimOperationLease(em, op.id, {
      now: new Date('2026-12-14T10:06:30.000Z'),
      leaseMs: 60_000,
    })
    expect(claimedDup.claimed).toBe(false)

    // Reclaim after lease expiry
    const reclaimed = await claimOperationLease(em, op.id, {
      now: new Date('2026-12-14T10:07:05.000Z'),
      leaseMs: 60_000,
    })
    expect(reclaimed.claimed).toBe(true)
    if (!reclaimed.claimed) return
    expect(reclaimed.operation.attemptCount).toBe(2)

    // Old lease cannot renew or finalize
    expect(await renewOperationLease(em, op.id, claimed1.leaseId, { now: new Date('2026-12-14T10:07:10.000Z') })).toBe(false)
    expect(await renewOperationLease(em, op.id, reclaimed.leaseId, { now: new Date('2026-12-14T10:07:10.000Z') })).toBe(true)

    const done = await finalizeOperation(em, op.id, reclaimed.leaseId, {
      status: 'completed',
      countsJson: { totals: { deleted: 5, anonymized: 0 } },
      unresolvedStoresJson: [],
      now: new Date('2026-12-14T10:07:20.000Z'),
    })
    expect(done?.status).toBe('completed')
    expect(done?.leaseId).toBeNull()

    // Consumed token cannot be replayed after completion
    await expect(
      consumePlanAndCreateOperation(em, {
        kind: 'retention',
        tenantId: TENANT_A,
        actor: makeActor(),
        planHash: issued.planHash,
        triggerSource: 'manual_api',
        now: new Date('2026-12-14T10:08:00.000Z'),
      }),
    ).rejects.toMatchObject({ code: 'plan_mismatch', status: 409 })
  })

  it('previews without mutating, blocks stale policy drift on apply, pages owners with retries, enforces budget, and logs privacy.retention.run only when changed', async () => {
    const { em } = createInMemoryGovernanceEm()
    const daysState: Record<string, Record<string, number | null>> = {
      [TENANT_A]: {
        'audit_logs.retention.actionLogDays': 90,
        'sales.retention.commercialRecordsDays': null,
      },
      [TENANT_B]: {
        'audit_logs.retention.actionLogDays': null,
        'sales.retention.commercialRecordsDays': null,
      },
    }
    const updatedAtState: Record<string, string | null> = {
      [TENANT_A]: '2026-12-14T09:00:00.000Z',
    }
    const settingsService = createFakeSettingsService(daysState, updatedAtState)

    // Audit owner simulates: dryRun returns 3 (truncated), apply has 1 transient error then 2 batches
    let auditApplyCall = 0
    const auditHandler: PrivacyHandler = {
      exportSubject: async () => ({ sections: [] }),
      pruneExpired: jest.fn(async (_scope, _olderThan, opts) => {
        if (opts.dryRun) {
          return { deleted: 3, anonymized: 0, done: false }
        }
        auditApplyCall += 1
        if (auditApplyCall === 1) throw new Error('transient db glitch')
        if (auditApplyCall === 2) return { deleted: 2, anonymized: 0, done: false }
        return { deleted: 1, anonymized: 0, done: true }
      }),
    }
    const salesHandler: PrivacyHandler = {
      exportSubject: async () => ({ sections: [] }),
      pruneExpired: jest.fn(async () => ({ deleted: 0, anonymized: 0, done: true })),
    }
    const actionLogEntries: Array<Record<string, unknown>> = []
    const actionLogService = {
      log: jest.fn(async (entry: Record<string, unknown>) => {
        actionLogEntries.push(entry)
      }),
    }
    const enqueued: PrivacyRetentionJobPayload[] = []

    const container = {
      hasRegistration: (k: string) =>
        ['auditLogsPrivacyHandler', 'salesPrivacyHandler', 'actionLogService'].includes(k),
      resolve: (k: string) => {
        if (k === 'auditLogsPrivacyHandler') return auditHandler
        if (k === 'salesPrivacyHandler') return salesHandler
        if (k === 'actionLogService') return actionLogService
        throw new Error(`Unexpected resolve ${k}`)
      },
    } as unknown as AwilixContainer

    let currentMs = new Date('2026-12-14T12:00:00.000Z').getTime()
    const runner = createPrivacyRetentionRunnerService({
      container,
      em,
      settingsService,
      enqueueJob: async (payload) => {
        enqueued.push(payload)
      },
      now: () => new Date(currentMs),
      clockMs: () => currentMs,
      sleep: async () => {},
      batchLimit: 2,
      classBudgetMs: 300_000,
    })

    // 1. Preview calls auditHandler with dryRun: true, skips unset salesHandler
    const preview = await runner.previewTenantRetention({ actor: makeActor(), tenantId: TENANT_A })
    expect(preview.canApply).toBe(true)
    expect(preview.totals).toMatchObject({
      deleted: 3,
      anonymized: 0,
      activeClasses: 1,
      unsetClasses: 1,
      truncatedClasses: 1,
    })
    expect(auditHandler.pruneExpired).toHaveBeenCalledWith(
      { tenantId: TENANT_A },
      expect.any(Date),
      { dryRun: true, limit: 2 },
    )
    expect(salesHandler.pruneExpired).not.toHaveBeenCalled()

    // 2. If settings drift after preview, apply rejects with 409 plan_mismatch
    daysState[TENANT_A]['audit_logs.retention.actionLogDays'] = 180
    updatedAtState[TENANT_A] = '2026-12-14T12:01:00.000Z'
    await expect(
      runner.applyTenantRetention({
        actor: makeActor(),
        tenantId: TENANT_A,
        planHash: preview.planHash,
      }),
    ).rejects.toMatchObject({ code: 'plan_mismatch', status: 409 })

    // Restore settings and re-preview -> apply succeeds
    daysState[TENANT_A]['audit_logs.retention.actionLogDays'] = 90
    updatedAtState[TENANT_A] = '2026-12-14T09:00:00.000Z'
    const freshPreview = await runner.previewTenantRetention({ actor: makeActor(), tenantId: TENANT_A })
    const applied = await runner.applyTenantRetention({
      actor: makeActor(),
      tenantId: TENANT_A,
      planHash: freshPreview.planHash,
    })
    expect(applied.status).toBe('queued')
    expect(enqueued).toEqual([{ mode: 'operation', operationId: applied.operationId, tenantId: TENANT_A }])

    // 3. Execute operation: recovers from transient error, pages 2 batches, logs privacy.retention.run once
    const outcome = await runner.executeOperation(applied.operationId)
    expect(outcome.status).toBe('completed')
    expect(outcome.counts?.totals.deleted).toBe(3)
    expect(outcome.counts?.classes['audit_logs.action_logs']).toMatchObject({
      deleted: 3,
      batches: 2,
      done: true,
    })
    expect(salesHandler.pruneExpired).not.toHaveBeenCalled()
    expect(actionLogEntries).toHaveLength(1)
    expect(actionLogEntries[0]).toMatchObject({
      tenantId: TENANT_A,
      organizationId: null,
      commandId: 'privacy.retention.run',
      resourceId: applied.operationId,
    })

    // 4. Out-of-scope tenant B actor gets 404 (not 403) when probing tenant A operation ID
    await expect(
      runner.getOperationStatus({
        actor: makeActor({ tenantId: TENANT_B }),
        operationId: applied.operationId,
      }),
    ).rejects.toMatchObject({ code: 'not_found', status: 404 })

    // 5. Per-class budget exhaustion marks operation incomplete with class_budget_exhausted
    let budgetCalls = 0
    const slowAuditHandler: PrivacyHandler = {
      exportSubject: async () => ({ sections: [] }),
      pruneExpired: jest.fn(async (_s, _d, opts) => {
        if (opts.dryRun) return { deleted: 500, anonymized: 0, done: false }
        budgetCalls += 1
        currentMs += 60_000 // advance 1 min per batch
        return { deleted: 10, anonymized: 0, done: false }
      }),
    }
    const slowContainer = {
      hasRegistration: (k: string) => ['auditLogsPrivacyHandler', 'salesPrivacyHandler', 'actionLogService'].includes(k),
      resolve: (k: string) => {
        if (k === 'auditLogsPrivacyHandler') return slowAuditHandler
        if (k === 'salesPrivacyHandler') return salesHandler
        if (k === 'actionLogService') return actionLogService
        throw new Error(`Unexpected ${k}`)
      },
    } as unknown as AwilixContainer
    const slowRunner = createPrivacyRetentionRunnerService({
      container: slowContainer,
      em,
      settingsService,
      enqueueJob: async () => {},
      now: () => new Date(currentMs),
      clockMs: () => currentMs,
      sleep: async () => {},
      classBudgetMs: 120_000, // 2-minute budget
    })
    const slowPreview = await slowRunner.previewTenantRetention({ actor: makeActor(), tenantId: TENANT_A })
    const slowApply = await slowRunner.applyTenantRetention({
      actor: makeActor(),
      tenantId: TENANT_A,
      planHash: slowPreview.planHash,
    })
    const slowExec = await slowRunner.executeOperation(slowApply.operationId)
    expect(budgetCalls).toBe(2)
    expect(slowExec.status).toBe('incomplete')
    expect(slowExec.unresolvedStores).toEqual([
      expect.objectContaining({
        code: 'class_budget_exhausted',
        classId: 'audit_logs.action_logs',
      }),
    ])

    // 6. Scheduled sweep skips tenant B (all unset) and handles tenant A without logging when nothing changed
    actionLogEntries.length = 0
    const noopAuditHandler: PrivacyHandler = {
      exportSubject: async () => ({ sections: [] }),
      pruneExpired: jest.fn(async () => ({ deleted: 0, anonymized: 0, done: true })),
    }
    const noopContainer = {
      hasRegistration: (k: string) => ['auditLogsPrivacyHandler', 'salesPrivacyHandler', 'actionLogService'].includes(k),
      resolve: (k: string) => {
        if (k === 'auditLogsPrivacyHandler') return noopAuditHandler
        if (k === 'salesPrivacyHandler') return salesHandler
        if (k === 'actionLogService') return actionLogService
        throw new Error(`Unexpected ${k}`)
      },
    } as unknown as AwilixContainer
    const noopRunner = createPrivacyRetentionRunnerService({
      container: noopContainer,
      em,
      settingsService,
      enqueueJob: async () => {},
      now: () => new Date(currentMs),
      clockMs: () => currentMs,
      sleep: async () => {},
    })
    const schedResult = await noopRunner.runScheduledRetention()
    expect(schedResult.tenantsScanned).toBe(2) // TENANT_A and TENANT_B (TENANT_INACTIVE excluded)
    expect(schedResult.tenantsProcessed).toBe(1) // TENANT_A
    expect(schedResult.tenantsSkipped).toBe(1) // TENANT_B unset
    expect(actionLogEntries).toHaveLength(0) // Nothing changed -> no privacy.retention.run log
  })

  it('enforces installation-superadmin authorization on schedule registration and routes HTTP handlers cleanly', async () => {
    const schedules = new Map<string, ScheduleRow>()
    const { em } = createInMemoryGovernanceEm({ schedules })
    const rbacTenantWithSchedule = {
      loadAcl: jest.fn(async () => ({
        isSuperAdmin: false,
        features: [PRIVACY_RETENTION_MANAGE_FEATURE, PRIVACY_RETENTION_SCHEDULE_FEATURE],
        organizations: null,
      })),
    }
    const rbacSuperAdmin = {
      loadAcl: jest.fn(async () => ({
        isSuperAdmin: true,
        features: ['*'],
        organizations: null,
      })),
    }
    const makeContainer = (rbac: typeof rbacSuperAdmin) =>
      ({
        hasRegistration: (k: string) => k === 'rbacService' || k === 'em',
        resolve: (k: string) => (k === 'rbacService' ? rbac : em),
      }) as unknown as AwilixContainer

    // Tenant-scoped operator with privacy.retention.schedule is STILL refused (must be installation superadmin)
    const deniedTenant = await accessMod.resolvePrivacyInstallationSuperadminAccess(
      { sub: USER_ADMIN, tenantId: TENANT_A, orgId: null },
      { container: makeContainer(rbacTenantWithSchedule) },
    )
    expect(deniedTenant).toEqual({ ok: false, code: 'forbidden', status: 403 })

    // API key is refused even if superadmin
    const deniedApiKey = await accessMod.resolvePrivacyInstallationSuperadminAccess(
      { sub: 'api_key:1', tenantId: TENANT_A, orgId: null, isApiKey: true },
      { container: makeContainer(rbacSuperAdmin) },
    )
    expect(deniedApiKey).toEqual({ ok: false, code: 'scope_forbidden', status: 403 })

    // Verified installation superadmin is authorized
    const allowedSuper = await accessMod.resolvePrivacyInstallationSuperadminAccess(
      { sub: USER_SUPER, tenantId: TENANT_A, orgId: null },
      { container: makeContainer(rbacSuperAdmin) },
    )
    expect(allowedSuper.ok).toBe(true)

    // Verify HTTP route handlers enforce no-store and status codes
    const runnerMock = {
      previewTenantRetention: jest.fn(async () => ({
        planHash: 'prv_plan_1234567890123456',
        planDigest: 'digest',
        tenantId: TENANT_A,
        expiresAt: '2026-12-14T12:15:00.000Z',
        classes: [],
        totals: { deleted: 0, anonymized: 0, activeClasses: 0, unsetClasses: 2, unavailableClasses: 0, truncatedClasses: 0 },
        unresolvedStores: [],
        canApply: true,
      })),
      applyTenantRetention: jest.fn(async () => ({ operationId: '00000000-0000-4000-8000-000000000aaa', status: 'queued' })),
      registerSchedule: jest.fn(async () => ({
        scheduleId: PRIVACY_DATA_RETENTION_SCHEDULE_ID,
        enabled: true,
        nextRunAt: '2026-12-15T03:17:00.000Z',
      })),
      getOperationStatus: jest.fn(async () => ({
        operationId: '00000000-0000-4000-8000-000000000aaa',
        kind: 'retention',
        tenantId: TENANT_A,
        status: 'completed',
        triggerSource: 'manual_api',
        planDigest: 'digest',
        counts: {},
        unresolvedStores: [],
        lastErrorCode: null,
        attemptCount: 1,
        startedAt: null,
        completedAt: null,
        createdAt: '2026-12-14T12:00:00.000Z',
        updatedAt: '2026-12-14T12:00:01.000Z',
      })),
    }
    const routeContainer = {
      hasRegistration: (k: string) => k === PRIVACY_RETENTION_RUNNER_SERVICE_DI_KEY,
      resolve: (k: string, opts?: { allowUnregistered?: boolean }) => {
        if (k === PRIVACY_RETENTION_RUNNER_SERVICE_DI_KEY) return runnerMock
        if (opts?.allowUnregistered) return undefined
        throw new Error(`Not registered: ${k}`)
      },
    } as unknown as AwilixContainer
    const mockCtx = {
      auth: { sub: USER_SUPER, tenantId: TENANT_A, orgId: null },
      container: routeContainer,
      em,
      rbac: rbacSuperAdmin,
      actor: makeActor({ userId: USER_SUPER, isSuperAdmin: true, features: ['*'] }),
      tenantId: TENANT_A,
    }

    const retSpy = jest.spyOn(accessMod, 'resolvePrivacyRetentionRequest').mockResolvedValue({ ok: true, ctx: mockCtx })
    const superSpy = jest.spyOn(accessMod, 'resolvePrivacyInstallationSuperadminRequest').mockResolvedValue({ ok: true, ctx: mockCtx })
    const opSpy = jest.spyOn(accessMod, 'resolvePrivacyOperationActorRequest').mockResolvedValue({ ok: true, ctx: mockCtx })
    const guardSpy = jest.spyOn(accessMod, 'runPrivacyGuards').mockResolvedValue({
      ok: true,
      payload: {},
      afterSuccess: async () => {},
    })

    try {
      const prevRes = await retentionPreviewPost(new Request('http://localhost/api/privacy/retention/preview', { method: 'POST' }))
      expect(prevRes.status).toBe(200)
      expect(prevRes.headers.get('cache-control')).toContain('no-store')

      const applyRes = await retentionApplyPost(
        new Request('http://localhost/api/privacy/retention/apply', {
          method: 'POST',
          body: JSON.stringify({ planHash: 'prv_plan_1234567890123456' }),
        }),
      )
      expect(applyRes.status).toBe(202)
      expect(applyRes.headers.get('cache-control')).toContain('no-store')

      const schedRes = await retentionSchedulePut(new Request('http://localhost/api/privacy/retention/schedule', { method: 'PUT' }))
      expect(schedRes.status).toBe(200)
      expect(schedRes.headers.get('cache-control')).toContain('no-store')

      const statusRes = await operationStatusGet(
        new Request('http://localhost/api/privacy/operations/00000000-0000-4000-8000-000000000aaa'),
        { params: Promise.resolve({ id: '00000000-0000-4000-8000-000000000aaa' }) },
      )
      expect(statusRes.status).toBe(200)
      expect(statusRes.headers.get('cache-control')).toContain('no-store')
    } finally {
      retSpy.mockRestore()
      superSpy.mockRestore()
      opSpy.mockRestore()
      guardSpy.mockRestore()
    }
  })

  it('CLI retention and operation-status commands enforce staff credentials, reject invalid flags, and mirror HTTP endpoints', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'om-privacy-ret-cli-'))
    const tokenFile = path.join(tmpDir, 'token')
    await fs.writeFile(tokenFile, 'staff-session-token', { encoding: 'utf8', mode: 0o600 })
    await fs.chmod(tokenFile, 0o600)

    const calls: Array<{ url: string; method: string; headers: Record<string, string>; body?: string }> = []
    const fetchMock = jest.fn(async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({
        url: String(url),
        method: init?.method ?? 'GET',
        headers: (init?.headers ?? {}) as Record<string, string>,
        body: typeof init?.body === 'string' ? init.body : undefined,
      })
      return new Response(
        JSON.stringify({
          planHash: 'prv_plan_cli_token_123456',
          operationId: '00000000-0000-4000-8000-000000000bbb',
          status: 'queued',
          scheduleId: PRIVACY_DATA_RETENTION_SCHEDULE_ID,
          enabled: true,
          nextRunAt: '2026-12-15T03:17:00.000Z',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )
    }) as unknown as typeof fetch

    const lines: string[] = []
    try {
      // Invalid combinations rejected before network call
      await expect(runPrivacyRetentionCli(['--apply'], { fetchImpl: fetchMock })).rejects.toThrow(PrivacyCliError)
      await expect(runPrivacyRetentionCli(['--plan-hash', 'tok'], { fetchImpl: fetchMock })).rejects.toThrow(PrivacyCliError)
      await expect(runPrivacyRetentionCli(['--register-schedule', '--apply', '--plan-hash', 'tok'], { fetchImpl: fetchMock })).rejects.toThrow(PrivacyCliError)
      await expect(runPrivacyRetentionCli(['--as-root'], { fetchImpl: fetchMock })).rejects.toThrow(PrivacyCliError)
      await expect(runPrivacyRetentionCli(['--all-tenants', '--apply', '--plan-hash', 'tok'], { fetchImpl: fetchMock })).rejects.toThrow(PrivacyCliError)
      expect(calls).toHaveLength(0)

      // Preview, installation preview, apply, schedule registration, operation-status
      await runPrivacyRetentionCli(['--tenant', TENANT_A, '--url', 'http://localhost:3000', '--token-file', tokenFile], {
        fetchImpl: fetchMock,
        stdout: (line) => lines.push(line),
      })
      await runPrivacyRetentionCli(['--all-tenants', '--url', 'http://localhost:3000', '--token-file', tokenFile], {
        fetchImpl: fetchMock,
        stdout: (line) => lines.push(line),
      })
      await runPrivacyRetentionCli(
        ['--tenant', TENANT_A, '--apply', '--plan-hash', 'prv_plan_cli_token_123456', '--url', 'http://localhost:3000', '--token-file', tokenFile],
        { fetchImpl: fetchMock, stdout: (line) => lines.push(line) },
      )
      await runPrivacyRetentionCli(['--register-schedule', '--url', 'http://localhost:3000', '--token-file', tokenFile], {
        fetchImpl: fetchMock,
        stdout: (line) => lines.push(line),
      })
      await runPrivacyOperationStatusCli(
        ['00000000-0000-4000-8000-000000000bbb', '--url', 'http://localhost:3000', '--token-file', tokenFile],
        { fetchImpl: fetchMock, stdout: (line) => lines.push(line) },
      )

      expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
        'POST http://localhost:3000/api/privacy/retention/preview',
        'POST http://localhost:3000/api/privacy/retention/preview',
        'POST http://localhost:3000/api/privacy/retention/apply',
        'PUT http://localhost:3000/api/privacy/retention/schedule',
        'GET http://localhost:3000/api/privacy/operations/00000000-0000-4000-8000-000000000bbb',
      ])
      expect(JSON.parse(calls[0].body ?? '{}')).toEqual({ tenantId: TENANT_A })
      expect(JSON.parse(calls[1].body ?? '{}')).toEqual({ scope: 'installation' })
      expect(JSON.parse(calls[2].body ?? '{}')).toEqual({
        planHash: 'prv_plan_cli_token_123456',
        tenantId: TENANT_A,
      })
      expect(calls.every((c) => c.headers['x-om-privacy-source'] === 'cli')).toBe(true)
      expect(lines).toHaveLength(5)
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true })
    }
  })

  it('rejects inactive/soft-deleted tenants with 422 tenant_ineligible on preview', async () => {
    const { em } = createInMemoryGovernanceEm()
    const runner = createPrivacyRetentionRunnerService({
      container: { hasRegistration: () => false, resolve: () => null } as unknown as AwilixContainer,
      em,
      settingsService: createFakeSettingsService({}),
    })
    try {
      await runner.previewTenantRetention({
        actor: makeActor({ userId: USER_SUPER, isSuperAdmin: true, features: ['*'] }),
        tenantId: TENANT_INACTIVE,
      })
      throw new Error('Expected tenant_ineligible')
    } catch (error) {
      expect(isPrivacyRequestError(error)).toBe(true)
      expect((error as { code: string; status: number }).code).toBe('tenant_ineligible')
      expect((error as { code: string; status: number }).status).toBe(422)
    }
  })

  it('treats days = 0 (explicit per-tenant opt-off) as disabled across preview, apply, and scheduled runs', async () => {
    const { em } = createInMemoryGovernanceEm()
    const auditHandler = {
      pruneExpired: jest.fn(async () => ({ deleted: 10, anonymized: 0, done: true })),
    }
    const salesHandler = {
      pruneExpired: jest.fn(async () => ({ deleted: 5, anonymized: 0, done: true })),
    }
    const container = {
      hasRegistration: (k: string) => k === 'auditLogsPrivacyHandler' || k === 'salesPrivacyHandler',
      resolve: (k: string) => {
        if (k === 'auditLogsPrivacyHandler') return auditHandler
        if (k === 'salesPrivacyHandler') return salesHandler
        return undefined
      },
    } as unknown as AwilixContainer

    const settingsService = createFakeSettingsService({
      [TENANT_A]: {
        'audit_logs.retention.actionLogDays': 0,
        'sales.retention.commercialRecordsDays': null,
      },
    })
    const runner = createPrivacyRetentionRunnerService({
      container,
      em,
      settingsService,
      enqueueJob: jest.fn(async () => {}),
    })

    const preview = await runner.previewTenantRetention({
      actor: makeActor({ tenantId: TENANT_A }),
      tenantId: TENANT_A,
    })
    expect(preview.classes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          classId: 'audit_logs.action_logs',
          days: null,
          status: 'unset',
          deleted: 0,
        }),
      ]),
    )
    expect(preview.totals.activeClasses).toBe(0)
    expect(preview.totals.unsetClasses).toBe(2)

    const applied = await runner.applyTenantRetention({
      actor: makeActor({ tenantId: TENANT_A }),
      tenantId: TENANT_A,
      planHash: preview.planHash,
    })
    const executed = await runner.executeOperation(applied.operationId)
    expect(executed.status).toBe('completed')
    expect(executed.counts?.classes['audit_logs.action_logs']).toMatchObject({
      days: null,
      deleted: 0,
      skipped: true,
      done: true,
    })

    const scheduled = await runner.runScheduledRetention()
    expect(scheduled.tenantsProcessed).toBe(0)
    expect(scheduled.tenantsSkipped).toBe(2)
    expect(auditHandler.pruneExpired).not.toHaveBeenCalled()
    expect(salesHandler.pruneExpired).not.toHaveBeenCalled()
  })
})
