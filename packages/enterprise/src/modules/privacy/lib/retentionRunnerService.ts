import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import { createModuleQueue, type Queue } from '@open-mercato/queue'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'
import type { PrivacyHandler } from '@open-mercato/shared/modules/privacy'
import type { DataExitSubjectActor } from '../../../lib/data-exit-subject-contract'
import { emitPrivacyEvent } from '../events'
import { actorHasFeature, isValidUuid } from './access'
import {
  PRIVACY_DATA_RETENTION_CRON,
  PRIVACY_DATA_RETENTION_QUEUE,
  PRIVACY_DATA_RETENTION_SCHEDULE_ID,
  PRIVACY_OPERATION_LEASE_MS,
  PRIVACY_OPERATION_PLAN_TTL_MS,
  PRIVACY_RETENTION_BATCH_LIMIT,
  PRIVACY_RETENTION_CLASS_BUDGET_MS,
  PRIVACY_RETENTION_MANAGE_FEATURE,
  PRIVACY_RETENTION_OPERATION_RESOURCE_KIND,
  PRIVACY_RETENTION_SCHEDULE_FEATURE,
  PRIVACY_RETENTION_SETTINGS_SERVICE_DI_KEY,
  PRIVACY_TENANT_PURGE_FEATURE,
  type PrivacyOperationStatus,
  type PrivacyOperationTriggerSource,
} from './constants'
import { PrivacyRequestError } from './errors'
import {
  claimOperationLease,
  computePlanDigest,
  consumePlanAndCreateOperation,
  createScheduledOperation,
  expireStalePlans,
  finalizeOperation,
  findOperationById,
  issueGovernancePlan,
  listReclaimableOperations,
  renewOperationLease,
  serializeOperationStatus,
  type PrivacyOperationStatusView,
  type PrivacyUnresolvedStore,
} from './operationLedger'
import type {
  PrivacyRetentionSettingsService,
  PrivacyRetentionSettingsSnapshot,
  RegisteredRetentionClass,
} from './retentionSettingsService'

const logger = createLogger('enterprise:privacy').child({ component: 'retention-runner-service' })

const MS_PER_DAY = 86_400_000
const DEFAULT_MAX_BATCH_RETRIES = 2
const DEFAULT_BATCH_RETRY_DELAY_MS = 100

export type PrivacyRetentionJobPayload =
  | { mode: 'operation'; operationId: string; tenantId?: string }
  | { mode?: 'scheduled' }

type SchedulerServiceLike = {
  register: (registration: {
    id: string
    name: string
    description?: string
    scopeType: 'system'
    scheduleType: 'cron'
    scheduleValue: string
    timezone?: string
    targetType: 'queue'
    targetQueue: string
    sourceType: 'module'
    sourceModule: string
    isEnabled?: boolean
  }) => Promise<void>
}

type ActionLogServiceLike = {
  log: (input: {
    tenantId?: string | null
    organizationId?: string | null
    actorUserId?: string | null
    commandId: string
    actionLabel?: string | null
    resourceKind?: string | null
    resourceId?: string | null
    contextJson?: Record<string, unknown> | null
    context?: Record<string, unknown> | null
  }) => Promise<unknown>
}

export type PrivacyRetentionScheduleResult = {
  scheduleId: string
  enabled: boolean
  nextRunAt: string | null
}

export type PrivacyRetentionPreviewClassItem = {
  classId: string
  moduleId: string
  settingKey: string
  days: number | null
  minDays: number
  cutoffAt: string | null
  status: 'active' | 'unset' | 'handler_unavailable' | 'error'
  deleted: number
  anonymized: number
  done: boolean
  truncated: boolean
}

export type PrivacyRetentionPreviewTotals = {
  deleted: number
  anonymized: number
  activeClasses: number
  unsetClasses: number
  unavailableClasses: number
  truncatedClasses: number
}

export type PrivacyRetentionPreviewResult = {
  planHash: string
  planDigest: string
  tenantId: string
  expiresAt: string
  classes: PrivacyRetentionPreviewClassItem[]
  totals: PrivacyRetentionPreviewTotals
  unresolvedStores: PrivacyUnresolvedStore[]
  canApply: boolean
}

export type PrivacyRetentionInstallationPreviewResult = {
  scope: 'installation'
  tenants: PrivacyRetentionPreviewResult[]
}

export type PrivacyRetentionApplyResult = {
  operationId: string
  status: PrivacyOperationStatus
}

export type PrivacyRetentionClassExecutionCounts = {
  classId: string
  moduleId: string
  settingKey: string
  days: number | null
  cutoffAt: string | null
  deleted: number
  anonymized: number
  batches: number
  done: boolean
  skipped: boolean
  budgetExhausted: boolean
  errorCode: string | null
}

export type PrivacyRetentionOperationCounts = {
  classes: Record<string, PrivacyRetentionClassExecutionCounts>
  totals: {
    deleted: number
    anonymized: number
    classesProcessed: number
    classesSkipped: number
    classesIncomplete: number
  }
}

export type ExecuteRetentionOperationResult = {
  executed: boolean
  operationId: string
  status: PrivacyOperationStatus | null
  leaseLost?: boolean
  counts?: PrivacyRetentionOperationCounts
  unresolvedStores?: PrivacyUnresolvedStore[]
}

export type RunScheduledRetentionResult = {
  tenantsScanned: number
  tenantsProcessed: number
  tenantsSkipped: number
  reclaimedOperations: number
  operations: Array<{ tenantId: string; operationId: string; status: PrivacyOperationStatus | null }>
}

export type PrivacyRetentionRunnerService = {
  registerSchedule(actor: DataExitSubjectActor): Promise<PrivacyRetentionScheduleResult>
  previewTenantRetention(input: {
    actor: DataExitSubjectActor
    tenantId: string
  }): Promise<PrivacyRetentionPreviewResult>
  previewInstallationRetention(input: {
    actor: DataExitSubjectActor
  }): Promise<PrivacyRetentionInstallationPreviewResult>
  applyTenantRetention(input: {
    actor: DataExitSubjectActor
    tenantId: string
    planHash: string
    triggerSource?: PrivacyOperationTriggerSource
  }): Promise<PrivacyRetentionApplyResult>
  getOperationStatus(input: {
    actor: DataExitSubjectActor
    operationId: string
  }): Promise<PrivacyOperationStatusView>
  executeOperation(
    operationId: string,
    options?: {
      batchLimit?: number
      classBudgetMs?: number
      leaseMs?: number
    },
  ): Promise<ExecuteRetentionOperationResult>
  runScheduledRetention(options?: {
    batchLimit?: number
    classBudgetMs?: number
    leaseMs?: number
  }): Promise<RunScheduledRetentionResult>
}

export type CreatePrivacyRetentionRunnerServiceDeps = {
  container: AwilixContainer
  em: EntityManager
  settingsService?: PrivacyRetentionSettingsService
  enqueueJob?: (payload: PrivacyRetentionJobPayload) => Promise<void>
  now?: () => Date
  clockMs?: () => number
  sleep?: (ms: number) => Promise<void>
  batchLimit?: number
  classBudgetMs?: number
  leaseMs?: number
  planTtlMs?: number
  maxBatchRetries?: number
  batchRetryDelayMs?: number
}

let retentionQueue: Queue<PrivacyRetentionJobPayload> | null = null

export function getPrivacyDataRetentionQueue(): Queue<PrivacyRetentionJobPayload> {
  retentionQueue ??= createModuleQueue<PrivacyRetentionJobPayload>(PRIVACY_DATA_RETENTION_QUEUE, {
    concurrency: 1,
  })
  return retentionQueue
}

function reportOperationalError(error: unknown, code: string): void {
  try {
    getTelemetryRuntime()?.reportError(error, { module: 'privacy', code })
  } catch {
    // Telemetry failures must not break retention execution
  }
}

export async function enqueuePrivacyRetentionJob(payload: PrivacyRetentionJobPayload): Promise<void> {
  try {
    await getPrivacyDataRetentionQueue().enqueue(payload, { jobType: 'privacy.retention' })
  } catch (error) {
    logger.warn('Failed to enqueue privacy retention job; scheduled recovery will reclaim it', {
      err: error,
      payload,
    })
    reportOperationalError(error, 'privacy.retention_enqueue_failed')
  }
}

type ContainerLike = { hasRegistration?: (name: string) => boolean; resolve: (name: string) => unknown }

function hasSchedulerService(container: ContainerLike): boolean {
  return typeof container.hasRegistration === 'function' && container.hasRegistration('schedulerService')
}

async function readRegisteredScheduleRow(
  container: ContainerLike,
  scheduleId: string,
): Promise<PrivacyRetentionScheduleResult> {
  const em =
    typeof container.hasRegistration === 'function' && container.hasRegistration('em')
      ? (container.resolve('em') as EntityManager)
      : null
  if (em && typeof em.fork === 'function') {
    try {
      const rows = (await em
        .fork()
        .getConnection()
        .execute(
          'select id, is_enabled as "isEnabled", next_run_at as "nextRunAt" from scheduled_jobs where id = ? and deleted_at is null',
          [scheduleId],
        )) as Array<{ id?: string; isEnabled?: boolean; nextRunAt?: Date | string | null }>
      if (rows.length > 0) {
        const row = rows[0]
        const nextRunAt =
          row.nextRunAt instanceof Date
            ? row.nextRunAt.toISOString()
            : typeof row.nextRunAt === 'string'
              ? new Date(row.nextRunAt).toISOString()
              : null
        return {
          scheduleId: String(row.id ?? scheduleId),
          enabled: row.isEnabled !== false,
          nextRunAt,
        }
      }
    } catch (error) {
      logger.warn('Failed to read registered retention schedule row', { scheduleId, err: error })
      reportOperationalError(error, 'privacy.retention_schedule_read_failed')
    }
  }
  return {
    scheduleId,
    enabled: true,
    nextRunAt: null,
  }
}

/**
 * Shared idempotent registration for the system-scoped daily retention schedule.
 * Used by `setup.ts` (`seedDefaults`), `PUT /api/privacy/retention/schedule`, and CLI `--register-schedule`.
 */
export async function registerPrivacyDataRetentionSchedule(
  container: ContainerLike,
): Promise<PrivacyRetentionScheduleResult | null> {
  if (!hasSchedulerService(container)) return null
  const scheduler = container.resolve('schedulerService') as SchedulerServiceLike
  await scheduler.register({
    id: PRIVACY_DATA_RETENTION_SCHEDULE_ID,
    name: 'Privacy — daily data retention runner',
    description: 'Enforces tenant-configured age-based retention policies across registered privacy data classes.',
    scopeType: 'system',
    scheduleType: 'cron',
    scheduleValue: PRIVACY_DATA_RETENTION_CRON,
    timezone: 'UTC',
    targetType: 'queue',
    targetQueue: PRIVACY_DATA_RETENTION_QUEUE,
    sourceType: 'module',
    sourceModule: 'privacy',
    isEnabled: true,
  })
  return readRegisteredScheduleRow(container, PRIVACY_DATA_RETENTION_SCHEDULE_ID)
}

type StoredPolicyClassEntry = {
  classId: string
  moduleId: string
  handler: string
  settingKey: string
  minDays: number
  days: number | null
}

type StoredRetentionPolicySnapshot = {
  tenantId: string
  settingsUpdatedAt: string | null
  classes: StoredPolicyClassEntry[]
}

function buildPolicyEntries(
  registered: readonly RegisteredRetentionClass[],
  snapshot: PrivacyRetentionSettingsSnapshot,
): StoredPolicyClassEntry[] {
  const daysByKey = new Map(snapshot.classes.map((item) => [item.settingKey, item.days]))
  return registered.map((cls) => ({
    classId: cls.classId,
    moduleId: cls.moduleId,
    handler: cls.handler,
    settingKey: cls.settingKey,
    minDays: cls.minDays,
    days: daysByKey.get(cls.settingKey) ?? null,
  }))
}

function buildPolicyDigest(tenantId: string, snapshot: PrivacyRetentionSettingsSnapshot, entries: readonly StoredPolicyClassEntry[]): string {
  return computePlanDigest({
    kind: 'retention',
    tenantId,
    settingsUpdatedAt: snapshot.updatedAt,
    classes: entries.map((entry) => ({
      classId: entry.classId,
      settingKey: entry.settingKey,
      days: entry.days,
    })),
  })
}

async function checkTenantEligibility(
  em: EntityManager,
  tenantId: string,
): Promise<'active' | 'ineligible' | 'not_found'> {
  const rows = (await em
    .fork()
    .getConnection()
    .execute('select is_active as "isActive", deleted_at as "deletedAt" from tenants where id = ?', [
      tenantId,
    ])) as Array<{ isActive?: boolean | null; deletedAt?: Date | string | null }>
  if (rows.length === 0) return 'not_found'
  const row = rows[0]
  if (row.deletedAt !== null && row.deletedAt !== undefined) return 'ineligible'
  if (row.isActive === false) return 'ineligible'
  return 'active'
}

async function listActiveTenantIds(em: EntityManager): Promise<string[]> {
  const rows = (await em
    .fork()
    .getConnection()
    .execute('select id from tenants where deleted_at is null and is_active = true order by id asc')) as Array<{
    id?: string
  }>
  return rows
    .map((row) => (typeof row.id === 'string' ? row.id.trim() : ''))
    .filter((id) => isValidUuid(id))
}

function assertInstallationSuperadminActor(actor: DataExitSubjectActor, requiredFeature: string): void {
  if (!actor.isSuperAdmin || actor.isApiKey || actor.allowedOrganizationIds !== null) {
    throw new PrivacyRequestError('forbidden', undefined, 403)
  }
  if (!actorHasFeature(actor, requiredFeature)) {
    throw new PrivacyRequestError('forbidden', undefined, 403, { missingFeature: requiredFeature })
  }
}

function extractPriorCounts(raw: Record<string, unknown> | null | undefined): Record<string, PrivacyRetentionClassExecutionCounts> {
  if (!raw || typeof raw !== 'object') return {}
  const classes = (raw as { classes?: unknown }).classes
  if (!classes || typeof classes !== 'object' || Array.isArray(classes)) return {}
  return { ...(classes as Record<string, PrivacyRetentionClassExecutionCounts>) }
}

function summarizeOperationCounts(
  classesMap: Record<string, PrivacyRetentionClassExecutionCounts>,
): PrivacyRetentionOperationCounts {
  let deleted = 0
  let anonymized = 0
  let classesProcessed = 0
  let classesSkipped = 0
  let classesIncomplete = 0

  for (const entry of Object.values(classesMap)) {
    deleted += entry.deleted
    anonymized += entry.anonymized
    if (entry.skipped) {
      classesSkipped += 1
    } else if (entry.done) {
      classesProcessed += 1
    } else {
      classesIncomplete += 1
    }
  }

  return {
    classes: classesMap,
    totals: {
      deleted,
      anonymized,
      classesProcessed,
      classesSkipped,
      classesIncomplete,
    },
  }
}

async function defaultSleep(ms: number): Promise<void> {
  if (ms <= 0) return
  await new Promise((resolve) => setTimeout(resolve, ms))
}

async function recordRetentionRunAuditLog(
  container: AwilixContainer,
  input: {
    tenantId: string
    actorUserId: string | null
    operationId: string
    triggerSource: PrivacyOperationTriggerSource
    status: PrivacyOperationStatus
    counts: PrivacyRetentionOperationCounts
    unresolvedStores: PrivacyUnresolvedStore[]
  },
): Promise<void> {
  const actionLogService = tryResolve<ActionLogServiceLike>(container, 'actionLogService')
  if (!actionLogService || typeof actionLogService.log !== 'function') return

  const perClassSummary: Record<string, { days: number | null; deleted: number; anonymized: number; done: boolean }> = {}
  for (const [classId, entry] of Object.entries(input.counts.classes)) {
    perClassSummary[classId] = {
      days: entry.days,
      deleted: entry.deleted,
      anonymized: entry.anonymized,
      done: entry.done,
    }
  }
  const safeContext: Record<string, unknown> = {
    operationId: input.operationId,
    triggerSource: input.triggerSource,
    status: input.status,
    classes: perClassSummary,
    totals: input.counts.totals,
    unresolvedStoreCodes: input.unresolvedStores.map((item) => item.code),
  }

  try {
    await actionLogService.log({
      tenantId: input.tenantId,
      organizationId: null,
      actorUserId: input.actorUserId,
      commandId: 'privacy.retention.run',
      actionLabel: 'Data retention run',
      resourceKind: PRIVACY_RETENTION_OPERATION_RESOURCE_KIND,
      resourceId: input.operationId,
      context: safeContext,
      contextJson: safeContext,
    })
  } catch (error) {
    logger.warn('Failed to write privacy.retention.run action log entry', {
      err: error,
      tenantId: input.tenantId,
      operationId: input.operationId,
    })
    reportOperationalError(error, 'privacy.retention_run_audit_failed')
  }
}

export function createPrivacyRetentionRunnerService(
  deps: CreatePrivacyRetentionRunnerServiceDeps,
): PrivacyRetentionRunnerService {
  const { container, em } = deps
  const getNow = deps.now ?? (() => new Date())
  const getClockMs = deps.clockMs ?? (() => getNow().getTime())
  const sleep = deps.sleep ?? defaultSleep
  const enqueueJob = deps.enqueueJob ?? enqueuePrivacyRetentionJob
  const defaultBatchLimit = deps.batchLimit ?? PRIVACY_RETENTION_BATCH_LIMIT
  const defaultClassBudgetMs = deps.classBudgetMs ?? PRIVACY_RETENTION_CLASS_BUDGET_MS
  const defaultLeaseMs = deps.leaseMs ?? PRIVACY_OPERATION_LEASE_MS
  const planTtlMs = deps.planTtlMs ?? PRIVACY_OPERATION_PLAN_TTL_MS
  const maxBatchRetries = deps.maxBatchRetries ?? DEFAULT_MAX_BATCH_RETRIES
  const batchRetryDelayMs = deps.batchRetryDelayMs ?? DEFAULT_BATCH_RETRY_DELAY_MS

  const resolveSettingsService = (): PrivacyRetentionSettingsService => {
    if (deps.settingsService) return deps.settingsService
    return container.resolve(PRIVACY_RETENTION_SETTINGS_SERVICE_DI_KEY) as PrivacyRetentionSettingsService
  }

  const registerSchedule = async (actor: DataExitSubjectActor): Promise<PrivacyRetentionScheduleResult> => {
    assertInstallationSuperadminActor(actor, PRIVACY_RETENTION_SCHEDULE_FEATURE)
    const registered = await registerPrivacyDataRetentionSchedule(container as unknown as ContainerLike)
    if (!registered) {
      throw new PrivacyRequestError('scheduler_unavailable')
    }
    try {
      await emitPrivacyEvent(
        'privacy.retention.schedule_registered',
        {
          scheduleId: registered.scheduleId,
          enabled: registered.enabled,
          nextRunAt: registered.nextRunAt,
        },
        { persistent: false },
      )
    } catch (error) {
      logger.warn('Failed to emit privacy.retention.schedule_registered event', { err: error })
    }
    return registered
  }

  const previewTenantRetention = async (input: {
    actor: DataExitSubjectActor
    tenantId: string
  }): Promise<PrivacyRetentionPreviewResult> => {
    const settingsService = resolveSettingsService()
    settingsService.assertRetentionTenantAccess(input.actor, input.tenantId)

    const eligibility = await checkTenantEligibility(em, input.tenantId)
    if (eligibility === 'not_found') {
      throw new PrivacyRequestError('not_found')
    }
    if (eligibility === 'ineligible') {
      throw new PrivacyRequestError('tenant_ineligible')
    }

    const now = getNow()
    const registered = settingsService.listRegisteredClasses()
    const settingsSnapshot = await settingsService.getEffectiveTenantSettings(input.tenantId)
    const policyEntries = buildPolicyEntries(registered, settingsSnapshot)
    const planDigest = buildPolicyDigest(input.tenantId, settingsSnapshot, policyEntries)

    const previewClasses: PrivacyRetentionPreviewClassItem[] = []
    const unresolvedStores: PrivacyUnresolvedStore[] = []
    let totalDeleted = 0
    let totalAnonymized = 0
    let activeClasses = 0
    let unsetClasses = 0
    let unavailableClasses = 0
    let truncatedClasses = 0

    for (const entry of policyEntries) {
      if (entry.days === null || entry.days <= 0) {
        unsetClasses += 1
        previewClasses.push({
          classId: entry.classId,
          moduleId: entry.moduleId,
          settingKey: entry.settingKey,
          days: null,
          minDays: entry.minDays,
          cutoffAt: null,
          status: 'unset',
          deleted: 0,
          anonymized: 0,
          done: true,
          truncated: false,
        })
        continue
      }

      const effectiveDays = Math.max(entry.days, entry.minDays)
      const cutoff = new Date(now.getTime() - effectiveDays * MS_PER_DAY)
      const handler = tryResolve<PrivacyHandler>(container, entry.handler)
      if (!handler || typeof handler.pruneExpired !== 'function') {
        unavailableClasses += 1
        unresolvedStores.push({
          code: 'handler_unavailable',
          classId: entry.classId,
          moduleId: entry.moduleId,
          reason: 'Owning module retention pruner is not registered.',
        })
        previewClasses.push({
          classId: entry.classId,
          moduleId: entry.moduleId,
          settingKey: entry.settingKey,
          days: effectiveDays,
          minDays: entry.minDays,
          cutoffAt: cutoff.toISOString(),
          status: 'handler_unavailable',
          deleted: 0,
          anonymized: 0,
          done: false,
          truncated: false,
        })
        continue
      }

      try {
        const dryRunResult = await handler.pruneExpired({ tenantId: input.tenantId }, cutoff, {
          dryRun: true,
          limit: defaultBatchLimit,
        })
        activeClasses += 1
        const deleted = Math.max(0, Math.trunc(dryRunResult.deleted ?? 0))
        const anonymized = Math.max(0, Math.trunc(dryRunResult.anonymized ?? 0))
        const done = Boolean(dryRunResult.done)
        const truncated = !done
        totalDeleted += deleted
        totalAnonymized += anonymized
        if (truncated) truncatedClasses += 1

        previewClasses.push({
          classId: entry.classId,
          moduleId: entry.moduleId,
          settingKey: entry.settingKey,
          days: effectiveDays,
          minDays: entry.minDays,
          cutoffAt: cutoff.toISOString(),
          status: 'active',
          deleted,
          anonymized,
          done,
          truncated,
        })
      } catch (error) {
        unavailableClasses += 1
        logger.warn('Retention preview failed for privacy class', {
          classId: entry.classId,
          moduleId: entry.moduleId,
          tenantId: input.tenantId,
          err: error,
        })
        reportOperationalError(error, 'privacy.retention_preview_class_failed')
        unresolvedStores.push({
          code: 'owner_preview_failed',
          classId: entry.classId,
          moduleId: entry.moduleId,
          reason: 'Owning module failed to estimate expired records.',
        })
        previewClasses.push({
          classId: entry.classId,
          moduleId: entry.moduleId,
          settingKey: entry.settingKey,
          days: effectiveDays,
          minDays: entry.minDays,
          cutoffAt: cutoff.toISOString(),
          status: 'error',
          deleted: 0,
          anonymized: 0,
          done: false,
          truncated: false,
        })
      }
    }

    const canApply = unresolvedStores.length === 0
    const policySnapshot: StoredRetentionPolicySnapshot = {
      tenantId: input.tenantId,
      settingsUpdatedAt: settingsSnapshot.updatedAt,
      classes: policyEntries,
    }

    const issued = await issueGovernancePlan(em, {
      kind: 'retention',
      tenantId: input.tenantId,
      actor: input.actor,
      planDigest,
      policySnapshot,
      canApply,
      now,
      ttlMs: planTtlMs,
    })

    return {
      planHash: issued.planHash,
      planDigest: issued.planDigest,
      tenantId: input.tenantId,
      expiresAt: issued.expiresAt.toISOString(),
      classes: previewClasses,
      totals: {
        deleted: totalDeleted,
        anonymized: totalAnonymized,
        activeClasses,
        unsetClasses,
        unavailableClasses,
        truncatedClasses,
      },
      unresolvedStores,
      canApply,
    }
  }

  const previewInstallationRetention = async (input: {
    actor: DataExitSubjectActor
  }): Promise<PrivacyRetentionInstallationPreviewResult> => {
    assertInstallationSuperadminActor(input.actor, PRIVACY_RETENTION_MANAGE_FEATURE)
    const tenantIds = await listActiveTenantIds(em)
    const tenants: PrivacyRetentionPreviewResult[] = []
    for (const tenantId of tenantIds) {
      tenants.push(await previewTenantRetention({ actor: input.actor, tenantId }))
    }
    return {
      scope: 'installation',
      tenants,
    }
  }

  const applyTenantRetention = async (input: {
    actor: DataExitSubjectActor
    tenantId: string
    planHash: string
    triggerSource?: PrivacyOperationTriggerSource
  }): Promise<PrivacyRetentionApplyResult> => {
    const settingsService = resolveSettingsService()
    settingsService.assertRetentionTenantAccess(input.actor, input.tenantId)

    const now = getNow()
    const operation = await consumePlanAndCreateOperation(em, {
      kind: 'retention',
      tenantId: input.tenantId,
      actor: input.actor,
      planHash: input.planHash,
      triggerSource: input.triggerSource ?? 'manual_api',
      initialCounts: summarizeOperationCounts({}),
      now,
      verifyBeforeConsume: async (_tx, plan) => {
        const eligibility = await checkTenantEligibility(em, input.tenantId)
        if (eligibility === 'not_found') {
          throw new PrivacyRequestError('not_found')
        }
        if (eligibility === 'ineligible') {
          throw new PrivacyRequestError('tenant_ineligible')
        }
        const registered = settingsService.listRegisteredClasses()
        const currentSettings = await settingsService.getEffectiveTenantSettings(input.tenantId)
        const currentEntries = buildPolicyEntries(registered, currentSettings)
        const currentDigest = buildPolicyDigest(input.tenantId, currentSettings, currentEntries)
        if (currentDigest !== plan.planDigest) {
          throw new PrivacyRequestError('plan_mismatch')
        }
      },
    })

    await enqueueJob({
      mode: 'operation',
      operationId: operation.id,
      tenantId: input.tenantId,
    })

    try {
      await emitPrivacyEvent(
        'privacy.retention.queued',
        {
          operationId: operation.id,
          tenantId: input.tenantId,
          triggerSource: operation.triggerSource,
          status: operation.status,
        },
        { persistent: false },
      )
    } catch (error) {
      logger.warn('Failed to emit privacy.retention.queued event', { err: error })
    }

    return {
      operationId: operation.id,
      status: operation.status,
    }
  }

  const getOperationStatus = async (input: {
    actor: DataExitSubjectActor
    operationId: string
  }): Promise<PrivacyOperationStatusView> => {
    if (!isValidUuid(input.operationId)) {
      throw new PrivacyRequestError('not_found')
    }
    const op = await findOperationById(em, input.operationId)
    if (!op) {
      throw new PrivacyRequestError('not_found')
    }

    if (op.kind === 'tenant_purge') {
      const canPurge =
        input.actor.isSuperAdmin
        && !input.actor.isApiKey
        && input.actor.allowedOrganizationIds === null
        && authorizeFeatures([PRIVACY_TENANT_PURGE_FEATURE], {
          grantedFeatures: input.actor.features,
          unrestricted: false,
        })
      if (!canPurge) {
        throw new PrivacyRequestError('not_found')
      }
      return serializeOperationStatus(op)
    }

    if (!actorHasFeature(input.actor, PRIVACY_RETENTION_MANAGE_FEATURE)) {
      throw new PrivacyRequestError('forbidden', undefined, 403, {
        missingFeature: PRIVACY_RETENTION_MANAGE_FEATURE,
      })
    }
    if (input.actor.isApiKey && Boolean(input.actor.organizationId)) {
      throw new PrivacyRequestError('scope_forbidden')
    }
    if (!input.actor.isSuperAdmin) {
      if (input.actor.allowedOrganizationIds !== null) {
        throw new PrivacyRequestError('scope_forbidden')
      }
      // Hide out-of-scope operation IDs rather than disclosing cross-tenant existence
      if (!input.actor.tenantId || input.actor.tenantId !== op.tenantId) {
        throw new PrivacyRequestError('not_found')
      }
    }

    return serializeOperationStatus(op)
  }

  const executeOperation = async (
    operationId: string,
    options: {
      batchLimit?: number
      classBudgetMs?: number
      leaseMs?: number
    } = {},
  ): Promise<ExecuteRetentionOperationResult> => {
    const batchLimit = options.batchLimit ?? defaultBatchLimit
    const classBudgetMs = options.classBudgetMs ?? defaultClassBudgetMs
    const leaseMs = options.leaseMs ?? defaultLeaseMs

    const claim = await claimOperationLease(em, operationId, {
      now: getNow(),
      leaseMs,
    })
    if (!claim.claimed) {
      return {
        executed: false,
        operationId,
        status: claim.operation?.status ?? null,
      }
    }

    const { leaseId, operation } = claim
    const tenantId = operation.tenantId
    const eligibility = await checkTenantEligibility(em, tenantId)
    if (eligibility !== 'active') {
      const unresolved: PrivacyUnresolvedStore[] = [
        {
          code: 'tenant_ineligible',
          reason: 'Tenant is no longer active for retention execution.',
        },
      ]
      const emptyCounts = summarizeOperationCounts(extractPriorCounts(operation.countsJson))
      await finalizeOperation(em, operationId, leaseId, {
        status: 'failed',
        countsJson: emptyCounts,
        unresolvedStoresJson: unresolved,
        lastErrorCode: 'tenant_ineligible',
        now: getNow(),
      })
      return {
        executed: true,
        operationId,
        status: 'failed',
        counts: emptyCounts,
        unresolvedStores: unresolved,
      }
    }

    const settingsService = resolveSettingsService()
    const snapshotPolicy = operation.policySnapshotJson as StoredRetentionPolicySnapshot | null
    const policyEntries: StoredPolicyClassEntry[] =
      snapshotPolicy && Array.isArray(snapshotPolicy.classes)
        ? snapshotPolicy.classes
        : buildPolicyEntries(
            settingsService.listRegisteredClasses(),
            await settingsService.getEffectiveTenantSettings(tenantId),
          )

    const classCounts = extractPriorCounts(operation.countsJson)
    const unresolvedStores: PrivacyUnresolvedStore[] = []
    const runReferenceTime = getNow()

    for (const entry of policyEntries) {
      const existing = classCounts[entry.classId]
      if (existing && existing.done) {
        continue
      }

      if (entry.days === null || entry.days <= 0) {
        classCounts[entry.classId] = {
          classId: entry.classId,
          moduleId: entry.moduleId,
          settingKey: entry.settingKey,
          days: null,
          cutoffAt: null,
          deleted: 0,
          anonymized: 0,
          batches: 0,
          done: true,
          skipped: true,
          budgetExhausted: false,
          errorCode: null,
        }
        continue
      }

      const effectiveDays = Math.max(entry.days, entry.minDays)
      const cutoff = new Date(runReferenceTime.getTime() - effectiveDays * MS_PER_DAY)
      const state: PrivacyRetentionClassExecutionCounts = existing
        ? {
            ...existing,
            days: effectiveDays,
            cutoffAt: cutoff.toISOString(),
            budgetExhausted: false,
            errorCode: null,
          }
        : {
            classId: entry.classId,
            moduleId: entry.moduleId,
            settingKey: entry.settingKey,
            days: effectiveDays,
            cutoffAt: cutoff.toISOString(),
            deleted: 0,
            anonymized: 0,
            batches: 0,
            done: false,
            skipped: false,
            budgetExhausted: false,
            errorCode: null,
          }
      classCounts[entry.classId] = state

      const handler = tryResolve<PrivacyHandler>(container, entry.handler)
      if (!handler || typeof handler.pruneExpired !== 'function') {
        state.done = false
        state.errorCode = 'handler_unavailable'
        unresolvedStores.push({
          code: 'handler_unavailable',
          classId: entry.classId,
          moduleId: entry.moduleId,
          reason: 'Owning module retention pruner is not registered.',
        })
        const renewed = await renewOperationLease(em, operationId, leaseId, {
          countsJson: summarizeOperationCounts(classCounts),
          unresolvedStoresJson: unresolvedStores,
          lastErrorCode: state.errorCode,
          now: getNow(),
          leaseMs,
        })
        if (!renewed) {
          return { executed: true, operationId, status: 'running', leaseLost: true }
        }
        continue
      }

      const classStartMs = getClockMs()

      while (!state.done) {
        if (getClockMs() - classStartMs >= classBudgetMs) {
          state.budgetExhausted = true
          state.done = false
          state.errorCode = 'class_budget_exhausted'
          unresolvedStores.push({
            code: 'class_budget_exhausted',
            classId: entry.classId,
            moduleId: entry.moduleId,
            reason: 'Per-class time budget reached; remaining records will continue on the next run.',
          })
          break
        }

        let batchResult: { deleted: number; anonymized: number; done: boolean } | null = null
        let batchFailed = false

        for (let attempt = 0; attempt <= maxBatchRetries; attempt += 1) {
          try {
            batchResult = await handler.pruneExpired({ tenantId }, cutoff, {
              dryRun: false,
              limit: batchLimit,
            })
            batchFailed = false
            break
          } catch (error) {
            batchFailed = true
            logger.warn('Owner pruneExpired batch failed', {
              operationId,
              tenantId,
              classId: entry.classId,
              moduleId: entry.moduleId,
              attempt: attempt + 1,
              err: error,
            })
            if (attempt < maxBatchRetries) {
              await sleep(batchRetryDelayMs * (attempt + 1))
            } else {
              reportOperationalError(error, 'privacy.retention_owner_prune_failed')
            }
          }
        }

        if (batchFailed || !batchResult) {
          state.done = false
          state.errorCode = 'owner_prune_failed'
          unresolvedStores.push({
            code: 'owner_prune_failed',
            classId: entry.classId,
            moduleId: entry.moduleId,
            reason: 'Owning module failed while pruning expired records.',
          })
          break
        }

        const batchDeleted = Math.max(0, Math.trunc(batchResult.deleted ?? 0))
        const batchAnonymized = Math.max(0, Math.trunc(batchResult.anonymized ?? 0))
        state.deleted += batchDeleted
        state.anonymized += batchAnonymized
        state.batches += 1

        if (batchResult.done) {
          state.done = true
        } else if (batchDeleted === 0 && batchAnonymized === 0) {
          state.done = false
          state.errorCode = 'owner_no_progress'
          unresolvedStores.push({
            code: 'owner_no_progress',
            classId: entry.classId,
            moduleId: entry.moduleId,
            reason: 'Owning module reported remaining work with zero mutated records.',
          })
          break
        }

        const renewed = await renewOperationLease(em, operationId, leaseId, {
          countsJson: summarizeOperationCounts(classCounts),
          unresolvedStoresJson: unresolvedStores,
          lastErrorCode: state.errorCode,
          now: getNow(),
          leaseMs,
        })
        if (!renewed) {
          return { executed: true, operationId, status: 'running', leaseLost: true }
        }
      }

      if (!state.done) {
        const renewed = await renewOperationLease(em, operationId, leaseId, {
          countsJson: summarizeOperationCounts(classCounts),
          unresolvedStoresJson: unresolvedStores,
          lastErrorCode: state.errorCode,
          now: getNow(),
          leaseMs,
        })
        if (!renewed) {
          return { executed: true, operationId, status: 'running', leaseLost: true }
        }
      }
    }

    const finalCounts = summarizeOperationCounts(classCounts)
    const allDone = Object.values(classCounts).every((entry) => entry.done)
    const finalStatus: 'completed' | 'incomplete' =
      allDone && unresolvedStores.length === 0 ? 'completed' : 'incomplete'
    const lastErrorCode = unresolvedStores[0]?.code ?? null

    if (finalCounts.totals.deleted > 0 || finalCounts.totals.anonymized > 0) {
      const stillOwned = await renewOperationLease(em, operationId, leaseId, {
        countsJson: finalCounts,
        unresolvedStoresJson: unresolvedStores,
        lastErrorCode,
        now: getNow(),
        leaseMs,
      })
      if (!stillOwned) {
        return { executed: true, operationId, status: 'running', leaseLost: true }
      }
      await recordRetentionRunAuditLog(container, {
        tenantId,
        actorUserId: operation.actorUserId ?? null,
        operationId,
        triggerSource: operation.triggerSource,
        status: finalStatus,
        counts: finalCounts,
        unresolvedStores,
      })
    }

    const finalized = await finalizeOperation(em, operationId, leaseId, {
      status: finalStatus,
      countsJson: finalCounts,
      unresolvedStoresJson: unresolvedStores,
      lastErrorCode,
      now: getNow(),
    })
    if (!finalized) {
      return { executed: true, operationId, status: 'running', leaseLost: true }
    }

    try {
      await emitPrivacyEvent(
        finalStatus === 'completed' ? 'privacy.retention.completed' : 'privacy.retention.incomplete',
        {
          operationId,
          tenantId,
          status: finalStatus,
          totals: finalCounts.totals,
          unresolvedStoreCodes: unresolvedStores.map((item) => item.code),
        },
        { persistent: false },
      )
    } catch (error) {
      logger.warn('Failed to emit privacy retention completion event', { err: error })
    }

    return {
      executed: true,
      operationId,
      status: finalStatus,
      counts: finalCounts,
      unresolvedStores,
    }
  }

  const runScheduledRetention = async (
    options: {
      batchLimit?: number
      classBudgetMs?: number
      leaseMs?: number
    } = {},
  ): Promise<RunScheduledRetentionResult> => {
    const now = getNow()
    try {
      await expireStalePlans(em, now)
    } catch (error) {
      logger.warn('Failed to expire stale privacy governance plans', { err: error })
      reportOperationalError(error, 'privacy.retention_expire_plans_failed')
    }

    const operations: Array<{ tenantId: string; operationId: string; status: PrivacyOperationStatus | null }> = []
    let reclaimedOperations = 0

    const reclaimable = await listReclaimableOperations(em, 'retention', { now })
    for (const op of reclaimable) {
      const outcome = await executeOperation(op.id, options)
      if (outcome.executed) {
        reclaimedOperations += 1
        operations.push({ tenantId: op.tenantId, operationId: op.id, status: outcome.status })
      }
    }

    const settingsService = resolveSettingsService()
    const registered = settingsService.listRegisteredClasses()
    const tenantIds = await listActiveTenantIds(em)

    let tenantsProcessed = 0
    let tenantsSkipped = 0

    for (const tenantId of tenantIds) {
      const settingsSnapshot = await settingsService.getEffectiveTenantSettings(tenantId)
      const policyEntries = buildPolicyEntries(registered, settingsSnapshot)
      const hasConfiguredClass = policyEntries.some((entry) => entry.days !== null && entry.days > 0)
      if (!hasConfiguredClass) {
        tenantsSkipped += 1
        continue
      }

      const planDigest = buildPolicyDigest(tenantId, settingsSnapshot, policyEntries)
      const policySnapshot: StoredRetentionPolicySnapshot = {
        tenantId,
        settingsUpdatedAt: settingsSnapshot.updatedAt,
        classes: policyEntries,
      }

      const scheduled = await createScheduledOperation(em, {
        kind: 'retention',
        tenantId,
        planDigest,
        policySnapshot,
        initialCounts: summarizeOperationCounts({}),
        now: getNow(),
      })

      if (!scheduled.created || !scheduled.operation) {
        tenantsSkipped += 1
        continue
      }

      const outcome = await executeOperation(scheduled.operation.id, options)
      tenantsProcessed += 1
      operations.push({
        tenantId,
        operationId: scheduled.operation.id,
        status: outcome.status,
      })
    }

    return {
      tenantsScanned: tenantIds.length,
      tenantsProcessed,
      tenantsSkipped,
      reclaimedOperations,
      operations,
    }
  }

  return {
    registerSchedule,
    previewTenantRetention,
    previewInstallationRetention,
    applyTenantRetention,
    getOperationStatus,
    executeOperation,
    runScheduledRetention,
  }
}
