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
import { ActionLogService } from '../services/actionLogService'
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

type AuditLogsRetentionContinuationProducer = Pick<Queue<RetentionPrunePayload>, 'name' | 'enqueue'>

let continuationQueue: AuditLogsRetentionContinuationProducer | null = null

export function getAuditLogsRetentionContinuationQueue(): AuditLogsRetentionContinuationProducer {
  continuationQueue ??= createRoutedQueueProducer<RetentionPrunePayload>(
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
  ) => Promise<ModuleConfigRecordLike[]>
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
      records = await configService.getTenantRecords(tenantId, ACTION_LOG_TENANT_CONFIG_KEYS)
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

export async function listCandidateActionLogTenantIds(
  em: EntityManager,
  cutoff: Date,
): Promise<string[]> {
  const rawRows = await em.execute(
    `select distinct tenant_id
     from action_logs
     where tenant_id is not null
       and created_at < ?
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
     order by tenant_id asc`,
    [cutoff],
    'all',
  )
  const rows = Array.isArray(rawRows)
    ? (rawRows as Array<{ tenant_id?: unknown }>)
    : []
  const ids: string[] = []
  for (const row of rows) {
    if (typeof row.tenant_id !== 'string') continue
    const trimmed = row.tenant_id.trim()
    if (trimmed.length > 0) ids.push(trimmed)
  }
  return ids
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
  clock?: () => number
  env?: ReadRetentionWindowOptions['env']
  continuationQueue?: RetentionContinuationQueue<RetentionPrunePayload> | null
  logger?: RetentionPruneLogger
  logReport?: boolean
}

export interface PruneAuditLogsOperationalDataResult extends RunRetentionModulePruneResult {
  skippedTenants: number
  tenantErrors: number
}

type PruneTarget =
  | { kind: 'tenant'; tenantId: string }
  | { kind: 'tenantless' }

export async function pruneAuditLogsOperationalData(
  options: PruneAuditLogsOperationalDataOptions,
): Promise<PruneAuditLogsOperationalDataResult> {
  const now = options.now ?? new Date()
  const activeLogger = options.logger ?? logger
  const batchSize = options.batchSize ?? DEFAULT_RETENTION_BATCH_SIZE
  const budgetMs = options.budgetMs ?? DEFAULT_RETENTION_BUDGET_MS
  const activeClock = options.clock ?? Date.now
  const startedAt = activeClock()

  const windowDays = readActionLogsRetentionDays({
    env: options.env,
    logger: activeLogger,
  })

  const continuation = options.continuationQueue
    ? {
        queue: options.continuationQueue,
        payload: { module: AUDIT_LOGS_MODULE_ID },
        coalesceKey: retentionPruneCoalesceKey({ module: AUDIT_LOGS_MODULE_ID }) ?? undefined,
      }
    : undefined

  let resolvedPruner: AuditLogsActionLogPruner | null = options.actionLogService ?? null
  const getPruner = (): AuditLogsActionLogPruner => {
    if (resolvedPruner) return resolvedPruner
    let encryptionService = options.tenantEncryptionService ?? undefined
    if (encryptionService === undefined && options.container) {
      try {
        encryptionService = tryResolve<TenantDataEncryptionService>(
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
    resolvedPruner = new ActionLogService(options.em, encryptionService ?? undefined)
    return resolvedPruner
  }

  let targets: PruneTarget[] | null = null
  let targetIndex = 0
  const overrideDecisions = new Map<string, TenantActionLogRetentionOverrideState>()
  let skippedTenants = 0
  let tenantErrors = 0

  const pruneResult = await runRetentionModulePrune({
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
        runBatch: async ({ batchSize: limit, cutoff }) => {
          if (!cutoff) return { affected: 0, scanned: 0, hasMore: false }

          if (targets === null) {
            const tenantIds = await listCandidateActionLogTenantIds(options.em, cutoff)
            targets = [
              ...tenantIds.map((tenantId): PruneTarget => ({ kind: 'tenant', tenantId })),
              { kind: 'tenantless' },
            ]
          }

          const pruner = getPruner()

          while (targetIndex < targets.length) {
            if (activeClock() - startedAt >= budgetMs) {
              activeLogger.warn('Stopping action_logs retention target scan after time budget exhausted', {
                moduleId: AUDIT_LOGS_MODULE_ID,
                remainingTargets: targets.length - targetIndex,
              })
              return { affected: 0, scanned: 0, hasMore: false }
            }

            const target = targets[targetIndex]

            if (target.kind === 'tenant') {
              let decision = overrideDecisions.get(target.tenantId)
              if (decision === undefined) {
                decision = await resolveTenantActionLogRetentionOverride(
                  options.container,
                  target.tenantId,
                  activeLogger,
                )
                overrideDecisions.set(target.tenantId, decision)
                if (decision !== 'inherit') {
                  skippedTenants += 1
                }
                if (decision === 'error') {
                  tenantErrors += 1
                }
              }

              if (decision !== 'inherit') {
                targetIndex += 1
                continue
              }

              try {
                const outcome = await pruner.pruneExpiredActionLogs(
                  { tenantId: target.tenantId },
                  cutoff,
                  { dryRun: false, limit },
                )
                if (outcome.done || outcome.deleted === 0) {
                  if (!outcome.done && outcome.deleted === 0) {
                    activeLogger.warn('Stopping tenant action_logs prune batch after zero progress', {
                      moduleId: AUDIT_LOGS_MODULE_ID,
                      tenantId: target.tenantId,
                    })
                  }
                  targetIndex += 1
                }
                if (outcome.deleted === 0) {
                  continue
                }
                return {
                  affected: outcome.deleted,
                  scanned: outcome.deleted,
                  hasMore: targetIndex < targets.length,
                }
              } catch (error) {
                tenantErrors += 1
                activeLogger.warn('Failed to prune expired action_logs for tenant; skipping tenant', {
                  moduleId: AUDIT_LOGS_MODULE_ID,
                  tenantId: target.tenantId,
                  err: error,
                })
                reportTelemetryError(error, {
                  module: AUDIT_LOGS_MODULE_ID,
                  code: 'audit_logs.retention_tenant_prune_failed',
                })
                targetIndex += 1
                continue
              }
            }

            try {
              const outcome = await pruner.pruneExpiredTenantlessActionLogs(cutoff, {
                dryRun: false,
                limit,
              })
              if (outcome.done || outcome.deleted === 0) {
                if (!outcome.done && outcome.deleted === 0) {
                  activeLogger.warn('Stopping tenantless action_logs prune batch after zero progress', {
                    moduleId: AUDIT_LOGS_MODULE_ID,
                  })
                }
                targetIndex += 1
              }
              if (outcome.deleted === 0) {
                continue
              }
              return {
                affected: outcome.deleted,
                scanned: outcome.deleted,
                hasMore: targetIndex < targets.length,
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
              targetIndex += 1
              continue
            }
          }

          return { affected: 0, scanned: 0, hasMore: false }
        },
      },
    ],
  })

  return {
    ...pruneResult,
    skippedTenants,
    tenantErrors,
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
