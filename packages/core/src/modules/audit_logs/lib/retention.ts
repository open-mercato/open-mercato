import type { EntityManager } from '@mikro-orm/postgresql'
import { createRoutedQueueProducer, type Queue } from '@open-mercato/queue'
import { tryResolve, type SoftResolver } from '@open-mercato/shared/lib/di/tryResolve'
import type { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { createLogger } from '@open-mercato/shared/lib/logger'
import {
  DEFAULT_RETENTION_BATCH_SIZE,
  DEFAULT_RETENTION_BUDGET_MS,
  RETENTION_PRUNE_QUEUE,
  retentionPruneCoalesceKey,
  retentionTenantSettingsLockKey,
  runRetentionModulePrune,
  type RetentionContinuationQueue,
  type RetentionPruneLogger,
  type RetentionPrunePayload,
  type RunRetentionModulePruneResult,
} from '@open-mercato/shared/lib/retention/prune'
import {
  registerModuleRetentionSchedules,
  type RegisterRetentionScheduleResult,
  type RetentionScheduleContainer,
  type RetentionScheduleTransactionOptions,
} from '@open-mercato/shared/lib/retention/schedule'
import type { ReadRetentionWindowOptions } from '@open-mercato/shared/lib/retention/windows'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { hasEnabledModulesRegistry, isModuleEnabled } from '@open-mercato/shared/security/enabledModulesRegistry'
import privacy from '../privacy'
import {
  ActionLogService,
  DEFAULT_PRUNE_MAX_SCAN_PAGES,
  type ActionLogPruneScanCursor,
} from '../services/actionLogService'
import {
  ACTION_LOGS_LEGACY_CONFIG_NAME,
  ACTION_LOGS_RETENTION_ENV_VAR,
  ACTION_LOGS_TABLE,
  ACTION_LOGS_TENANT_CONFIG_NAME,
  AUDIT_LOGS_MODULE_ID,
  AUDIT_LOGS_RETENTION_SCHEDULE_KEY,
  AUDIT_LOGS_RETENTION_WORKER_ID,
  DEFAULT_ACTION_LOGS_RETENTION_DAYS,
  readActionLogsRetentionDays,
} from './retentionConfig'

export {
  ACTION_LOGS_LEGACY_CONFIG_NAME,
  ACTION_LOGS_RETENTION_ENV_VAR,
  ACTION_LOGS_TABLE,
  ACTION_LOGS_TENANT_CONFIG_NAME,
  AUDIT_LOGS_MODULE_ID,
  AUDIT_LOGS_RETENTION_SCHEDULE_KEY,
  AUDIT_LOGS_RETENTION_WORKER_ID,
  DEFAULT_ACTION_LOGS_RETENTION_DAYS,
  readActionLogsRetentionDays,
}

const logger = createLogger(AUDIT_LOGS_MODULE_ID).child({ component: 'retention' })

export const DEFAULT_RETENTION_TENANT_PAGE_SIZE = 100

export type AuditLogsRetentionCursor =
  | {
      phase: 'tenants'
      afterTenantId: string | null
      currentTenantId?: string | null
      rowCursor?: ActionLogPruneScanCursor | null
    }
  | {
      phase: 'tenantless'
      rowCursor?: ActionLogPruneScanCursor | null
    }

export type AuditLogsRetentionPrunePayload = RetentionPrunePayload & {
  cursor?: AuditLogsRetentionCursor | null
}

function parseRowCursor(raw: unknown): ActionLogPruneScanCursor | null {
  if (!raw || typeof raw !== 'object') return null
  const record = raw as Record<string, unknown>
  if (typeof record.id !== 'string' || record.id.trim().length === 0) return null
  const createdAtText = typeof record.createdAtText === 'string' && record.createdAtText.trim().length > 0
    ? record.createdAtText.trim()
    : null
  let createdAt: string | null = null
  if (typeof record.createdAt === 'string' && record.createdAt.trim().length > 0) {
    const parsed = new Date(record.createdAt)
    if (!Number.isNaN(parsed.getTime())) {
      createdAt = parsed.toISOString()
    }
  }
  return {
    createdAtText,
    createdAt,
    id: record.id.trim(),
  }
}

export function parseAuditLogsRetentionCursor(raw: unknown): AuditLogsRetentionCursor | null {
  if (!raw || typeof raw !== 'object') return null
  const record = raw as Record<string, unknown>
  if (record.phase === 'tenantless') {
    const rowCursor = parseRowCursor(record.rowCursor)
    return rowCursor
      ? { phase: 'tenantless', rowCursor }
      : { phase: 'tenantless' }
  }
  if (record.phase === 'tenants') {
    const afterTenantId = typeof record.afterTenantId === 'string' && record.afterTenantId.trim().length > 0
      ? record.afterTenantId.trim()
      : null
    const currentTenantId = typeof record.currentTenantId === 'string' && record.currentTenantId.trim().length > 0
      ? record.currentTenantId.trim()
      : null
    const rowCursor = currentTenantId ? parseRowCursor(record.rowCursor) : null
    return {
      phase: 'tenants',
      afterTenantId,
      ...(currentTenantId ? { currentTenantId } : {}),
      ...(rowCursor ? { rowCursor } : {}),
    }
  }
  return null
}

function serializeAuditLogsRetentionCursor(cursor: AuditLogsRetentionCursor | null): string | null {
  if (!cursor) return null
  if (cursor.phase === 'tenantless') {
    return JSON.stringify({
      phase: 'tenantless',
      rowCursor: cursor.rowCursor ?? null,
    })
  }
  return JSON.stringify({
    phase: 'tenants',
    afterTenantId: cursor.afterTenantId ?? null,
    currentTenantId: cursor.currentTenantId ?? null,
    rowCursor: cursor.rowCursor ?? null,
  })
}

function rowCursorAdvanced(
  previous: ActionLogPruneScanCursor | null,
  next: ActionLogPruneScanCursor | null | undefined,
): boolean {
  if (!next || typeof next.id !== 'string' || next.id.trim().length === 0) return false
  if (!previous) return true
  return (
    next.id !== previous.id
    || next.createdAtText !== previous.createdAtText
    || next.createdAt !== previous.createdAt
  )
}

type AuditLogsRetentionContinuationProducer = Pick<Queue<AuditLogsRetentionPrunePayload>, 'name' | 'enqueue'>

let continuationQueue: AuditLogsRetentionContinuationProducer | null = null

export function getAuditLogsRetentionContinuationQueue(): AuditLogsRetentionContinuationProducer {
  continuationQueue ??= createRoutedQueueProducer<AuditLogsRetentionPrunePayload>(
    RETENTION_PRUNE_QUEUE,
    {
      concurrency: 1,
      coalesceBy: retentionPruneCoalesceKey,
    },
  )
  return continuationQueue
}

export function resetAuditLogsRetentionContinuationQueueForTests(): void {
  continuationQueue = null
}

type ModuleConfigKeyRefLike = {
  moduleId: string
  name: string
}

type ModuleConfigRecordLike = {
  moduleId: string
  name: string
  value: unknown
  tenantId: string | null
  source: 'tenant' | 'instance'
}

export type AuditLogsRetentionConfigServiceLike = {
  getTenantRecords?: (
    tenantId: string,
    keys: readonly ModuleConfigKeyRefLike[],
    options?: { em?: EntityManager },
  ) => Promise<ModuleConfigRecordLike[]>
  getScopedRecordFresh?: (
    moduleId: string,
    name: string,
    options?: { tenantId?: string | null },
  ) => Promise<ModuleConfigRecordLike | null>
  getRecord?: (
    moduleId: string,
    name: string,
    options?: { tenantId?: string | null },
  ) => Promise<ModuleConfigRecordLike | null>
}

export type TenantActionLogRetentionOverrideState = 'inherit' | 'disabled' | 'custom' | 'error'

const ACTION_LOG_TENANT_CONFIG_KEYS: readonly ModuleConfigKeyRefLike[] = [
  { moduleId: AUDIT_LOGS_MODULE_ID, name: ACTION_LOGS_TENANT_CONFIG_NAME },
  { moduleId: AUDIT_LOGS_MODULE_ID, name: ACTION_LOGS_LEGACY_CONFIG_NAME },
]

function parseTenantOverrideValue(raw: unknown): TenantActionLogRetentionOverrideState {
  if (raw === null || raw === undefined) return 'inherit'
  let numeric: number | null = null
  if (typeof raw === 'number' && Number.isFinite(raw) && Number.isInteger(raw)) {
    numeric = raw
  } else if (typeof raw === 'string' && raw.trim().length > 0) {
    const parsed = Number(raw.trim())
    if (Number.isFinite(parsed) && Number.isInteger(parsed)) {
      numeric = parsed
    }
  }
  if (numeric === null) return 'error'
  if (numeric === 0) return 'disabled'
  if (numeric > 0) return 'custom'
  return 'error'
}

/**
 * Checks whether `tenantId` has an explicit tenant-scoped override in `module_configs`
 * (`retention.actionLogDays` or legacy `audit_logs.retention.actionLogDays`).
 *
 * - Missing row or `value === null` -> `'inherit'` (OSS installation retention prunes this tenant)
 * - `value === 0` -> `'disabled'` (explicit tenant opt-off: keep records indefinitely)
 * - `value > 0` -> `'custom'` (owned by Enterprise tenant retention runner)
 * - Read failure -> `'error'` (fail closed: skip this tenant on this run)
 */
export async function resolveTenantActionLogRetentionOverride(
  container: SoftResolver | null | undefined,
  tenantId: string,
  activeLogger: RetentionPruneLogger = logger,
  txEm?: EntityManager,
): Promise<TenantActionLogRetentionOverrideState> {
  if (!container) return 'inherit'
  if (hasEnabledModulesRegistry() && !isModuleEnabled('configs')) {
    return 'inherit'
  }

  try {
    const configService = tryResolve<AuditLogsRetentionConfigServiceLike>(container, 'moduleConfigService')
    if (!configService) return 'inherit'

    let records: ModuleConfigRecordLike[] = []
    if (typeof configService.getTenantRecords === 'function') {
      records = txEm
        ? await configService.getTenantRecords(tenantId, ACTION_LOG_TENANT_CONFIG_KEYS, { em: txEm })
        : await configService.getTenantRecords(tenantId, ACTION_LOG_TENANT_CONFIG_KEYS)
    } else if (typeof configService.getScopedRecordFresh === 'function') {
      const loaded = await Promise.all(
        ACTION_LOG_TENANT_CONFIG_KEYS.map((key) =>
          configService.getScopedRecordFresh!(key.moduleId, key.name, { tenantId }),
        ),
      )
      records = loaded.filter(
        (record): record is ModuleConfigRecordLike =>
          record !== null && record.source === 'tenant' && record.tenantId === tenantId,
      )
    } else if (typeof configService.getRecord === 'function') {
      const loaded = await Promise.all(
        ACTION_LOG_TENANT_CONFIG_KEYS.map((key) =>
          configService.getRecord!(key.moduleId, key.name, { tenantId }),
        ),
      )
      records = loaded.filter(
        (record): record is ModuleConfigRecordLike =>
          record !== null && record.source === 'tenant' && record.tenantId === tenantId,
      )
    } else {
      return 'inherit'
    }

    const primary = records.find(
      (record) =>
        record.moduleId === AUDIT_LOGS_MODULE_ID
        && record.name === ACTION_LOGS_TENANT_CONFIG_NAME
        && record.source === 'tenant'
        && record.tenantId === tenantId,
    )
    const legacy = records.find(
      (record) =>
        record.moduleId === AUDIT_LOGS_MODULE_ID
        && record.name === ACTION_LOGS_LEGACY_CONFIG_NAME
        && record.source === 'tenant'
        && record.tenantId === tenantId,
    )

    const rawValue = primary !== undefined ? primary.value : legacy?.value
    const state = parseTenantOverrideValue(rawValue)
    if (state === 'error') {
      activeLogger.warn('Unrecognized tenant action log retention override value; skipping tenant', {
        moduleId: AUDIT_LOGS_MODULE_ID,
        tenantId,
        valueType: typeof rawValue,
      })
    }
    return state
  } catch (error) {
    activeLogger.warn('Failed to read tenant action log retention override; skipping tenant', {
      moduleId: AUDIT_LOGS_MODULE_ID,
      tenantId,
      err: error,
    })
    reportTelemetryError(error, {
      module: AUDIT_LOGS_MODULE_ID,
      code: 'audit_logs.retention_override_read_failed',
    })
    return 'error'
  }
}

export async function listCandidateActionLogTenantIdsPage(
  em: EntityManager,
  cutoff: Date,
  options?: { afterTenantId?: string | null; limit?: number },
): Promise<{ tenantIds: string[]; hasMore: boolean }> {
  const afterTenantId = typeof options?.afterTenantId === 'string' && options.afterTenantId.trim().length > 0
    ? options.afterTenantId.trim()
    : null
  const pageLimit = typeof options?.limit === 'number' && Number.isFinite(options.limit) && options.limit > 0
    ? Math.trunc(options.limit)
    : DEFAULT_RETENTION_TENANT_PAGE_SIZE

  const params: unknown[] = [cutoff]
  const afterClause = afterTenantId ? '\n       and tenant_id > ?' : ''
  if (afterTenantId) {
    params.push(afterTenantId)
  }
  params.push(pageLimit + 1)

  const rawRows = await em.execute(
    `select distinct tenant_id
     from action_logs
     where tenant_id is not null
       and created_at < ?${afterClause}
       and execution_state not in ('undoing', 'redoing')
       and command_id not like 'privacy.%' escape '\\'
       and command_id not like 'data\\_exit.subject.%' escape '\\'
       and command_id not like 'data\\_exit.subject\\_erasure.%' escape '\\'
       and (
         resource_kind is null
         or (
           resource_kind not like 'privacy.%' escape '\\'
           and resource_kind != 'data_exit.subject_export'
           and resource_kind != 'data_exit.subject_erasure'
           and resource_kind not like 'data\\_exit.subject.%' escape '\\'
           and resource_kind not like 'data\\_exit.subject\\_export.%' escape '\\'
           and resource_kind not like 'data\\_exit.subject\\_erasure.%' escape '\\'
         )
       )
     order by tenant_id asc
     limit ?`,
    params,
    'all',
  )
  const rows = Array.isArray(rawRows)
    ? (rawRows as Array<{ tenant_id?: unknown }>)
    : []
  const ids: string[] = []
  for (const row of rows) {
    if (typeof row.tenant_id !== 'string') continue
    const trimmed = row.tenant_id.trim()
    if (trimmed.length === 0) continue
    if (afterTenantId && trimmed <= afterTenantId) continue
    ids.push(trimmed)
  }
  const hasMore = ids.length > pageLimit
  return {
    tenantIds: hasMore ? ids.slice(0, pageLimit) : ids,
    hasMore,
  }
}

export async function listCandidateActionLogTenantIds(
  em: EntityManager,
  cutoff: Date,
  options?: { afterTenantId?: string | null; limit?: number },
): Promise<string[]> {
  const { tenantIds } = await listCandidateActionLogTenantIdsPage(em, cutoff, options)
  return tenantIds
}

export type AuditLogsActionLogPruner = Pick<
  ActionLogService,
  'pruneExpiredActionLogs' | 'pruneExpiredTenantlessActionLogs'
>

export interface PruneAuditLogsOperationalDataOptions {
  em: EntityManager
  container?: SoftResolver | null
  actionLogService?: AuditLogsActionLogPruner
  tenantEncryptionService?: TenantDataEncryptionService | null
  now?: Date
  batchSize?: number
  budgetMs?: number
  maxBatches?: number
  tenantPageSize?: number
  maxScanPages?: number
  cursor?: AuditLogsRetentionCursor | null
  clock?: () => number
  env?: ReadRetentionWindowOptions['env']
  continuationQueue?: RetentionContinuationQueue<AuditLogsRetentionPrunePayload> | null
  logger?: RetentionPruneLogger
  logReport?: boolean
}

export interface PruneAuditLogsOperationalDataResult extends RunRetentionModulePruneResult {
  skippedTenants: number
  tenantErrors: number
  nextCursor: AuditLogsRetentionCursor | null
}

async function runInFencedTenantTransaction<T>(
  em: EntityManager,
  tenantId: string,
  work: (txEm: EntityManager) => Promise<T>,
): Promise<T> {
  const runWithLock = async (txEm: EntityManager): Promise<T> => {
    if (typeof (txEm as { execute?: unknown }).execute === 'function') {
      await txEm.execute('select pg_advisory_xact_lock(hashtext(?))', [
        retentionTenantSettingsLockKey(tenantId),
      ])
    }
    return work(txEm)
  }

  if (typeof (em as { transactional?: unknown }).transactional === 'function') {
    return em.transactional((txEm) => runWithLock(txEm))
  }
  return runWithLock(em)
}

export async function pruneAuditLogsOperationalData(
  options: PruneAuditLogsOperationalDataOptions,
): Promise<PruneAuditLogsOperationalDataResult> {
  const now = options.now ?? new Date()
  const activeLogger = options.logger ?? logger
  const batchSize = options.batchSize ?? DEFAULT_RETENTION_BATCH_SIZE
  const budgetMs = options.budgetMs ?? DEFAULT_RETENTION_BUDGET_MS
  const tenantPageSize = typeof options.tenantPageSize === 'number' && Number.isFinite(options.tenantPageSize) && options.tenantPageSize > 0
    ? Math.trunc(options.tenantPageSize)
    : DEFAULT_RETENTION_TENANT_PAGE_SIZE
  const maxScanPages = typeof options.maxScanPages === 'number' && Number.isFinite(options.maxScanPages) && options.maxScanPages > 0
    ? Math.trunc(options.maxScanPages)
    : DEFAULT_PRUNE_MAX_SCAN_PAGES
  const activeClock = options.clock ?? Date.now

  const windowDays = readActionLogsRetentionDays({
    env: options.env,
    logger: activeLogger,
  })

  const initialPosition: AuditLogsRetentionCursor = parseAuditLogsRetentionCursor(options.cursor) ?? {
    phase: 'tenants',
    afterTenantId: null,
  }
  const initialCursorToken = options.cursor ? (serializeAuditLogsRetentionCursor(initialPosition) ?? undefined) : undefined

  let encryptionServiceResolved = false
  let resolvedEncryptionService: TenantDataEncryptionService | undefined = options.tenantEncryptionService ?? undefined
  const getEncryptionService = (): TenantDataEncryptionService | undefined => {
    if (encryptionServiceResolved || resolvedEncryptionService !== undefined) {
      return resolvedEncryptionService
    }
    encryptionServiceResolved = true
    if (options.container) {
      try {
        resolvedEncryptionService = tryResolve<TenantDataEncryptionService>(
          options.container,
          'tenantEncryptionService',
        )
      } catch (error) {
        activeLogger.warn('Failed to resolve tenantEncryptionService for action_logs retention', {
          moduleId: AUDIT_LOGS_MODULE_ID,
          err: error,
        })
        reportTelemetryError(error, {
          module: AUDIT_LOGS_MODULE_ID,
          code: 'audit_logs.retention_encryption_resolve_failed',
        })
      }
    }
    return resolvedEncryptionService
  }

  const getPrunerForEm = (targetEm: EntityManager): AuditLogsActionLogPruner => {
    if (options.actionLogService) return options.actionLogService
    return new ActionLogService(targetEm, getEncryptionService())
  }

  let phase: 'tenants' | 'tenantless' = initialPosition.phase
  let afterTenantId: string | null = initialPosition.phase === 'tenants' ? initialPosition.afterTenantId : null
  const pendingTenants: string[] = initialPosition.phase === 'tenants' && initialPosition.currentTenantId
    ? [initialPosition.currentTenantId]
    : []
  let lastDiscoveredTenantId: string | null = initialPosition.phase === 'tenants'
    ? (initialPosition.currentTenantId ?? initialPosition.afterTenantId ?? null)
    : null
  let tenantDiscoveryExhausted = initialPosition.phase === 'tenantless'
  let currentRowCursor: ActionLogPruneScanCursor | null = initialPosition.rowCursor ?? null

  let latestContinuationCursor: AuditLogsRetentionCursor | null = null
  let skippedTenants = 0
  let tenantErrors = 0
  let runDeadlineMs: number | null = null

  const buildCurrentCursor = (): AuditLogsRetentionCursor => {
    if (phase === 'tenantless') {
      return currentRowCursor
        ? { phase: 'tenantless', rowCursor: currentRowCursor }
        : { phase: 'tenantless' }
    }
    const activeTenantId = pendingTenants[0] ?? null
    if (activeTenantId && currentRowCursor) {
      return {
        phase: 'tenants',
        afterTenantId,
        currentTenantId: activeTenantId,
        rowCursor: currentRowCursor,
      }
    }
    return {
      phase: 'tenants',
      afterTenantId,
    }
  }

  const continuation = options.continuationQueue
    ? {
        queue: options.continuationQueue,
        payload: (): AuditLogsRetentionPrunePayload => ({
          module: AUDIT_LOGS_MODULE_ID,
          ...(latestContinuationCursor ? { cursor: latestContinuationCursor } : {}),
        }),
        coalesceKey: retentionPruneCoalesceKey({ module: AUDIT_LOGS_MODULE_ID }) ?? undefined,
      }
    : undefined

  const pruneResult = await runRetentionModulePrune<EntityManager, AuditLogsRetentionPrunePayload, string>({
    moduleId: AUDIT_LOGS_MODULE_ID,
    em: options.em,
    now,
    budgetMs,
    clock: activeClock,
    continuation,
    logger: activeLogger,
    logReport: options.logReport,
    rules: [
      {
        table: ACTION_LOGS_TABLE,
        action: 'delete',
        windowDays,
        batchSize,
        maxBatches: options.maxBatches,
        transactional: false,
        initialCursor: initialCursorToken,
        runBatch: async ({ batchSize: limit, cutoff, remainingBudgetMs }) => {
          if (!cutoff) {
            latestContinuationCursor = null
            return { affected: 0, scanned: 0, hasMore: false, nextCursor: null }
          }

          if (runDeadlineMs === null) {
            runDeadlineMs = activeClock() + remainingBudgetMs
          }

          let didWorkInBatch = false
          let batchScanned = 0

          for (;;) {
            if (didWorkInBatch && activeClock() >= runDeadlineMs) {
              const resumeCursor = buildCurrentCursor()
              latestContinuationCursor = resumeCursor
              activeLogger.warn('Pausing action_logs retention scan after time budget exhausted; continuing from cursor', {
                moduleId: AUDIT_LOGS_MODULE_ID,
                phase: resumeCursor.phase,
                afterTenantId: resumeCursor.phase === 'tenants' ? resumeCursor.afterTenantId : null,
                currentTenantId: resumeCursor.phase === 'tenants' ? (resumeCursor.currentTenantId ?? null) : null,
              })
              return {
                affected: 0,
                scanned: batchScanned,
                hasMore: true,
                nextCursor: serializeAuditLogsRetentionCursor(resumeCursor),
              }
            }

            if (phase === 'tenants') {
              if (pendingTenants.length === 0) {
                if (!tenantDiscoveryExhausted) {
                  const page = await listCandidateActionLogTenantIdsPage(options.em, cutoff, {
                    afterTenantId: lastDiscoveredTenantId,
                    limit: tenantPageSize,
                  })
                  if (page.tenantIds.length > 0) {
                    pendingTenants.push(...page.tenantIds)
                    lastDiscoveredTenantId = page.tenantIds[page.tenantIds.length - 1]
                  }
                  if (!page.hasMore || page.tenantIds.length === 0) {
                    tenantDiscoveryExhausted = true
                  }
                }

                if (pendingTenants.length === 0) {
                  phase = 'tenantless'
                  currentRowCursor = null
                  continue
                }
              }

              const tenantId = pendingTenants[0]
              const activeRowCursor = currentRowCursor
              didWorkInBatch = true

              try {
                const fenced = await runInFencedTenantTransaction(options.em, tenantId, async (txEm) => {
                  const decision = await resolveTenantActionLogRetentionOverride(
                    options.container,
                    tenantId,
                    activeLogger,
                    txEm,
                  )
                  if (decision !== 'inherit') {
                    return { decision, outcome: null }
                  }
                  const pruner = getPrunerForEm(txEm)
                  const outcome = await pruner.pruneExpiredActionLogs(
                    { tenantId },
                    cutoff,
                    {
                      dryRun: false,
                      limit,
                      ...(activeRowCursor ? { cursor: activeRowCursor } : {}),
                      maxScanPages,
                      deadlineMs: runDeadlineMs ?? undefined,
                      clock: activeClock,
                    },
                  )
                  return { decision, outcome }
                })

                if (fenced.decision !== 'inherit') {
                  skippedTenants += 1
                  if (fenced.decision === 'error') {
                    tenantErrors += 1
                  }
                  pendingTenants.shift()
                  afterTenantId = tenantId
                  currentRowCursor = null
                  batchScanned += 1
                  if (pendingTenants.length === 0 && tenantDiscoveryExhausted) {
                    phase = 'tenantless'
                  }
                  continue
                }

                const outcome = fenced.outcome!
                if (outcome.done) {
                  pendingTenants.shift()
                  afterTenantId = tenantId
                  currentRowCursor = null
                  if (pendingTenants.length === 0 && tenantDiscoveryExhausted) {
                    phase = 'tenantless'
                  }
                  if (outcome.deleted === 0) {
                    batchScanned += 1
                    continue
                  }
                  const nextCursor = buildCurrentCursor()
                  latestContinuationCursor = nextCursor
                  return {
                    affected: outcome.deleted,
                    scanned: outcome.deleted,
                    hasMore: true,
                    nextCursor: serializeAuditLogsRetentionCursor(nextCursor),
                  }
                }

                const advanced = rowCursorAdvanced(activeRowCursor, outcome.nextCursor)
                if (outcome.deleted === 0 && !advanced) {
                  activeLogger.warn('Stopping tenant action_logs prune batch after zero progress', {
                    moduleId: AUDIT_LOGS_MODULE_ID,
                    tenantId,
                  })
                  pendingTenants.shift()
                  afterTenantId = tenantId
                  currentRowCursor = null
                  batchScanned += 1
                  if (pendingTenants.length === 0 && tenantDiscoveryExhausted) {
                    phase = 'tenantless'
                  }
                  continue
                }

                currentRowCursor = outcome.nextCursor ?? null
                const resumeCursor: AuditLogsRetentionCursor = {
                  phase: 'tenants',
                  afterTenantId,
                  currentTenantId: tenantId,
                  ...(currentRowCursor ? { rowCursor: currentRowCursor } : {}),
                }
                latestContinuationCursor = resumeCursor
                return {
                  affected: outcome.deleted,
                  scanned: Math.max(outcome.deleted, 1),
                  hasMore: true,
                  nextCursor: serializeAuditLogsRetentionCursor(resumeCursor),
                }
              } catch (error) {
                tenantErrors += 1
                activeLogger.warn('Failed to prune expired action_logs for tenant; skipping tenant', {
                  moduleId: AUDIT_LOGS_MODULE_ID,
                  tenantId,
                  err: error,
                })
                reportTelemetryError(error, {
                  module: AUDIT_LOGS_MODULE_ID,
                  code: 'audit_logs.retention_tenant_prune_failed',
                })
                pendingTenants.shift()
                afterTenantId = tenantId
                currentRowCursor = null
                batchScanned += 1
                if (pendingTenants.length === 0 && tenantDiscoveryExhausted) {
                  phase = 'tenantless'
                }
                continue
              }
            }

            // Tenantless phase (last phase in a full sweep)
            const activeRowCursor = currentRowCursor
            didWorkInBatch = true
            try {
              const pruner = getPrunerForEm(options.em)
              const outcome = await pruner.pruneExpiredTenantlessActionLogs(cutoff, {
                dryRun: false,
                limit,
                ...(activeRowCursor ? { cursor: activeRowCursor } : {}),
                maxScanPages,
                deadlineMs: runDeadlineMs ?? undefined,
                clock: activeClock,
              })

              if (outcome.done) {
                currentRowCursor = null
                latestContinuationCursor = null
                return {
                  affected: outcome.deleted,
                  scanned: outcome.deleted,
                  hasMore: false,
                  nextCursor: null,
                }
              }

              const advanced = rowCursorAdvanced(activeRowCursor, outcome.nextCursor)
              if (outcome.deleted === 0 && !advanced) {
                activeLogger.warn('Stopping tenantless action_logs prune batch after zero progress', {
                  moduleId: AUDIT_LOGS_MODULE_ID,
                })
                currentRowCursor = null
                latestContinuationCursor = null
                return {
                  affected: 0,
                  scanned: batchScanned,
                  hasMore: false,
                  nextCursor: null,
                }
              }

              currentRowCursor = outcome.nextCursor ?? null
              const resumeCursor: AuditLogsRetentionCursor = currentRowCursor
                ? { phase: 'tenantless', rowCursor: currentRowCursor }
                : { phase: 'tenantless' }
              latestContinuationCursor = resumeCursor
              return {
                affected: outcome.deleted,
                scanned: Math.max(outcome.deleted, 1),
                hasMore: true,
                nextCursor: serializeAuditLogsRetentionCursor(resumeCursor),
              }
            } catch (error) {
              tenantErrors += 1
              activeLogger.warn('Failed to prune expired tenantless action_logs; skipping', {
                moduleId: AUDIT_LOGS_MODULE_ID,
                err: error,
              })
              reportTelemetryError(error, {
                module: AUDIT_LOGS_MODULE_ID,
                code: 'audit_logs.retention_tenantless_prune_failed',
              })
              currentRowCursor = null
              latestContinuationCursor = null
              return {
                affected: 0,
                scanned: batchScanned,
                hasMore: false,
                nextCursor: null,
              }
            }
          }
        },
      },
    ],
  })

  return {
    ...pruneResult,
    skippedTenants,
    tenantErrors,
    nextCursor: pruneResult.hasMore ? latestContinuationCursor : null,
  }
}

export async function registerAuditLogsRetentionSchedule(
  container: RetentionScheduleContainer | null | undefined,
  options?: RetentionScheduleTransactionOptions,
): Promise<RegisterRetentionScheduleResult> {
  const [result] = await registerModuleRetentionSchedules(
    container,
    AUDIT_LOGS_MODULE_ID,
    privacy,
    options,
  )
  return result
}

/**
 * Uniform module-level alias for `configs.register-retention-schedules`.
 */
export const registerRetentionSchedules = registerAuditLogsRetentionSchedule
