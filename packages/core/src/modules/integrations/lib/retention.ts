import type { EntityManager } from '@mikro-orm/postgresql'
import { createRoutedQueueProducer, type Queue } from '@open-mercato/queue'
import { createLogger } from '@open-mercato/shared/lib/logger'
import {
  DEFAULT_RETENTION_BATCH_SIZE,
  DEFAULT_RETENTION_BUDGET_MS,
  extractAffectedRowCount,
  pruneInBatches,
  retentionContinuationCoalesceKey,
  type PruneInBatchesResult,
  type RetentionContinuationQueue,
  type RetentionMutationResult,
  type RetentionPruneLogger,
} from '@open-mercato/shared/lib/retention/prune'
import {
  registerModuleRetentionSchedules,
  type RegisterRetentionScheduleResult,
  type RetentionScheduleContainer,
  type RetentionScheduleTransactionOptions,
} from '@open-mercato/shared/lib/retention/schedule'
import privacy from '../privacy'
import {
  computeRetentionCutoff,
  computeRetentionCutoffHours,
  DAY_MS,
  readRetentionDays,
  readRetentionHours,
  type ReadRetentionWindowOptions,
} from '@open-mercato/shared/lib/retention/windows'
import type { IntegrationScope } from '@open-mercato/shared/modules/integrations/types'
import { z } from 'zod'
import type { CredentialsService } from './credentials-service'

export const INTEGRATIONS_MODULE_ID = 'integrations'
export const INTEGRATION_LOGS_TABLE = 'integration_logs'
export const INTEGRATION_CREDENTIALS_TABLE = 'integration_credentials'
export const INTEGRATION_LOG_PRUNER_QUEUE = 'integration-log-pruner'
export const INTEGRATION_LOG_PRUNER_WORKER_ID = 'integrations:log-pruner'
export const INTEGRATION_LOG_PRUNER_SCHEDULE_KEY = 'integrations:log-pruner'
export const INTEGRATION_LOGS_RETENTION_ENV_VAR = 'OM_INTEGRATIONS_INTEGRATION_LOGS_RETENTION_DAYS'
export const DEFAULT_INTEGRATION_LOGS_RETENTION_DAYS = 30

export const INTEGRATION_CREDENTIALS_PRUNER_QUEUE = 'integration-credentials-pruner'
export const INTEGRATION_CREDENTIALS_PRUNER_WORKER_ID = 'integrations:credentials-pruner'
export const INTEGRATION_CREDENTIALS_PRUNER_SCHEDULE_KEY = 'integrations:credentials-pruner'
export const INTEGRATION_CREDENTIALS_RETENTION_ENV_VAR = 'OM_INTEGRATIONS_ORPHANED_CREDENTIALS_RETENTION_HOURS'
export const DEFAULT_INTEGRATION_CREDENTIALS_RETENTION_HOURS = 1

const MAX_RETENTION_OFFSET_MS = 8.6e15
const logger = createLogger(INTEGRATIONS_MODULE_ID).child({ component: 'retention' })

const nonEmptyScopeIdSchema = z.string().trim().min(1)

export const integrationLogPrunerScopeSchema = z.object({
  organizationId: nonEmptyScopeIdSchema,
  tenantId: nonEmptyScopeIdSchema,
}).strict()

/**
 * Scheduled system ticks receive either `{}` directly or `{}` wrapped by
 * `buildQueueTargetPayload` (`tenantId: null`, `organizationId: null`, `_idempotencyKey`).
 */
export const integrationLogPrunerSystemPayloadSchema = z.object({
  tenantId: z.null().optional(),
  organizationId: z.null().optional(),
  _idempotencyKey: z.string().optional(),
}).strict()

/**
 * Legacy per-tenant payload `{ retentionDays, scope }` preserved for backward compatibility.
 * Rejects partial scopes (missing `organizationId` or `tenantId`) and non-positive windows.
 */
export const integrationLogPrunerScopedPayloadSchema = z.object({
  retentionDays: z
    .number()
    .finite()
    .positive()
    .refine(
      (days) => days * DAY_MS <= MAX_RETENTION_OFFSET_MS,
      'retentionDays exceeds supported date range',
    ),
  scope: integrationLogPrunerScopeSchema,
  tenantId: z.string().nullable().optional(),
  organizationId: z.string().nullable().optional(),
  _idempotencyKey: z.string().optional(),
}).strict()

export const integrationLogPrunerPayloadSchema = z.union([
  integrationLogPrunerSystemPayloadSchema,
  integrationLogPrunerScopedPayloadSchema,
])

export type IntegrationLogPrunerScope = z.infer<typeof integrationLogPrunerScopeSchema>
export type IntegrationLogPrunerSystemPayload = z.infer<typeof integrationLogPrunerSystemPayloadSchema>
export type IntegrationLogPrunerScopedPayload = z.infer<typeof integrationLogPrunerScopedPayloadSchema>
export type IntegrationLogPrunerPayload = z.infer<typeof integrationLogPrunerPayloadSchema>

export type ParsedIntegrationLogPrunerPayload =
  | { kind: 'system' }
  | { kind: 'scoped'; retentionDays: number; scope: IntegrationScope }

export function parseIntegrationLogPrunerPayload(
  payload: unknown,
): ParsedIntegrationLogPrunerPayload {
  const parsed = integrationLogPrunerPayloadSchema.parse(payload)
  if ('scope' in parsed) {
    return {
      kind: 'scoped',
      retentionDays: parsed.retentionDays,
      scope: {
        organizationId: parsed.scope.organizationId,
        tenantId: parsed.scope.tenantId,
      },
    }
  }
  return { kind: 'system' }
}

export function readIntegrationLogsRetentionDays(
  options?: ReadRetentionWindowOptions,
): number | null {
  return readRetentionDays(
    INTEGRATION_LOGS_RETENTION_ENV_VAR,
    DEFAULT_INTEGRATION_LOGS_RETENTION_DAYS,
    {
      logger,
      ...options,
    },
  )
}

export function integrationLogPrunerCoalesceKey(
  payload: IntegrationLogPrunerPayload | null | undefined,
): string | null {
  if (!payload || typeof payload !== 'object') return null
  const parsed = integrationLogPrunerPayloadSchema.safeParse(payload)
  if (!parsed.success) return null
  if ('scope' in parsed.data) {
    return retentionContinuationCoalesceKey(
      INTEGRATION_LOG_PRUNER_QUEUE,
      `${parsed.data.scope.tenantId}:${parsed.data.scope.organizationId}:${parsed.data.retentionDays}`,
    )
  }
  return retentionContinuationCoalesceKey(INTEGRATION_LOG_PRUNER_QUEUE)
}

type IntegrationLogPrunerContinuationProducer = Pick<Queue<IntegrationLogPrunerPayload>, 'name' | 'enqueue'>

let continuationQueue: IntegrationLogPrunerContinuationProducer | null = null

export function getIntegrationLogPrunerContinuationQueue(): IntegrationLogPrunerContinuationProducer {
  continuationQueue ??= createRoutedQueueProducer<IntegrationLogPrunerPayload>(
    INTEGRATION_LOG_PRUNER_QUEUE,
    {
      concurrency: 1,
      coalesceBy: integrationLogPrunerCoalesceKey,
    },
  )
  return continuationQueue
}

export function resetIntegrationLogPrunerContinuationQueueForTests(): void {
  continuationQueue = null
}

export type IntegrationCredentialsPrunerPayload = IntegrationLogPrunerSystemPayload

export function readIntegrationCredentialsRetentionHours(
  options?: ReadRetentionWindowOptions,
): number | null {
  return readRetentionHours(
    INTEGRATION_CREDENTIALS_RETENTION_ENV_VAR,
    DEFAULT_INTEGRATION_CREDENTIALS_RETENTION_HOURS,
    {
      logger,
      ...options,
    },
  )
}

export function integrationCredentialsPrunerCoalesceKey(
  payload: IntegrationCredentialsPrunerPayload | null | undefined,
): string | null {
  if (!payload || typeof payload !== 'object') return null
  const parsed = integrationLogPrunerSystemPayloadSchema.safeParse(payload)
  if (!parsed.success) return null
  return retentionContinuationCoalesceKey(INTEGRATION_CREDENTIALS_PRUNER_QUEUE)
}

type IntegrationCredentialsPrunerContinuationProducer = Pick<
  Queue<IntegrationCredentialsPrunerPayload>,
  'name' | 'enqueue'
>

let credentialsContinuationQueue: IntegrationCredentialsPrunerContinuationProducer | null = null

export function getIntegrationCredentialsPrunerContinuationQueue(): IntegrationCredentialsPrunerContinuationProducer {
  credentialsContinuationQueue ??= createRoutedQueueProducer<IntegrationCredentialsPrunerPayload>(
    INTEGRATION_CREDENTIALS_PRUNER_QUEUE,
    {
      concurrency: 1,
      coalesceBy: integrationCredentialsPrunerCoalesceKey,
    },
  )
  return credentialsContinuationQueue
}

export function resetIntegrationCredentialsPrunerContinuationQueueForTests(): void {
  credentialsContinuationQueue = null
}

export interface OrphanedChannelCredentialsCursor {
  updatedAt: string
  id: string
}

export type OrphanedChannelCredentialsPurgeResult =
  | number
  | {
      affected: number
      scanned: number
      hasMore: boolean
      nextCursor?: OrphanedChannelCredentialsCursor | null
    }

export type OrphanedChannelCredentialsPurger = (options: {
  em: EntityManager
  cutoff: Date
  batchSize: number
  now: Date
  cursor?: OrphanedChannelCredentialsCursor | null
  remainingBudgetMs?: number
  clock?: () => number
  credentialsService?: CredentialsService | null
}) => Promise<OrphanedChannelCredentialsPurgeResult>

export async function deleteSoftDeletedIntegrationCredentialsBatch(
  em: EntityManager,
  options: {
    cutoff: Date
    batchSize: number
  },
): Promise<number> {
  const { cutoff, batchSize } = options
  const result = await em.execute(
    `delete from integration_credentials
     where id in (
       select id from integration_credentials
       where deleted_at is not null
         and deleted_at < ?
       limit ?
     )
       and deleted_at is not null
       and deleted_at < ?`,
    [cutoff, batchSize, cutoff],
    'run',
  )
  return extractAffectedRowCount(result as RetentionMutationResult)
}

export interface PruneOrphanedIntegrationCredentialsOptions {
  em: EntityManager
  credentialsService?: CredentialsService | null
  purgeOrphanedChannelCredentials?: OrphanedChannelCredentialsPurger | null
  retentionHours?: number
  now?: Date
  batchSize?: number
  budgetMs?: number
  maxBatches?: number
  clock?: () => number
  env?: ReadRetentionWindowOptions['env']
  continuationQueue?: RetentionContinuationQueue<IntegrationCredentialsPrunerPayload> | null
  logger?: RetentionPruneLogger
  logReport?: boolean
}

export async function pruneOrphanedIntegrationCredentials(
  options: PruneOrphanedIntegrationCredentialsOptions,
): Promise<PruneInBatchesResult> {
  const now = options.now ?? new Date()
  const activeLogger = options.logger ?? logger
  const windowHours = options.retentionHours !== undefined
    ? options.retentionHours
    : readIntegrationCredentialsRetentionHours({
        env: options.env,
        logger: activeLogger,
      })

  const cutoff = windowHours !== null ? computeRetentionCutoffHours(windowHours, now) : null
  const continuation = options.continuationQueue
    ? {
        queue: options.continuationQueue,
        payload: {} as IntegrationCredentialsPrunerPayload,
        coalesceKey: retentionContinuationCoalesceKey(INTEGRATION_CREDENTIALS_PRUNER_QUEUE),
      }
    : undefined

  let orphanCursor: OrphanedChannelCredentialsCursor | null = null

  return pruneInBatches({
    moduleId: INTEGRATIONS_MODULE_ID,
    table: INTEGRATION_CREDENTIALS_TABLE,
    action: 'delete',
    em: options.em,
    transactional: false,
    windowDays: windowHours === null ? null : undefined,
    ...(cutoff ? { cutoff } : {}),
    now,
    batchSize: options.batchSize ?? DEFAULT_RETENTION_BATCH_SIZE,
    budgetMs: options.budgetMs ?? DEFAULT_RETENTION_BUDGET_MS,
    maxBatches: options.maxBatches,
    clock: options.clock,
    continuation,
    logger: activeLogger,
    logReport: options.logReport,
    runBatch: async ({ batchSize, cutoff: activeCutoff, remainingBudgetMs }) => {
      if (!activeCutoff) return 0
      const softDeleted = await options.em.transactional((txEm) =>
        deleteSoftDeletedIntegrationCredentialsBatch(txEm, {
          cutoff: activeCutoff,
          batchSize,
        }),
      )
      const remaining = batchSize - softDeleted
      if (remaining <= 0 || !options.purgeOrphanedChannelCredentials) {
        return {
          affected: softDeleted,
          scanned: softDeleted,
          hasMore: softDeleted >= batchSize,
        }
      }
      const previousCursor = orphanCursor
      const orphanedRaw = await options.purgeOrphanedChannelCredentials({
        em: options.em,
        cutoff: activeCutoff,
        batchSize: remaining,
        now,
        cursor: previousCursor,
        remainingBudgetMs,
        clock: options.clock,
        credentialsService: options.credentialsService ?? null,
      })
      const orphaned = typeof orphanedRaw === 'number'
        ? { affected: orphanedRaw, scanned: orphanedRaw, hasMore: orphanedRaw >= remaining, nextCursor: null }
        : orphanedRaw
      const nextCursor = orphaned.nextCursor ?? null
      const cursorAdvanced = Boolean(
        nextCursor
        && (!previousCursor || nextCursor.updatedAt !== previousCursor.updatedAt || nextCursor.id !== previousCursor.id),
      )
      orphanCursor = nextCursor
      const orphanedHasMore = orphaned.hasMore && (orphaned.affected > 0 || cursorAdvanced)
      return {
        affected: softDeleted + orphaned.affected,
        scanned: softDeleted + orphaned.scanned,
        hasMore: softDeleted >= batchSize || orphanedHasMore,
      }
    },
  })
}

function computeExplicitCutoff(days: number, now: Date): Date {
  if (!Number.isFinite(days) || days <= 0 || days * DAY_MS > MAX_RETENTION_OFFSET_MS) {
    throw new Error('[internal] Integration log retention days must be a positive finite number')
  }
  if (Number.isSafeInteger(days)) {
    return computeRetentionCutoff(days, now)
  }
  const timestamp = now.getTime()
  if (!Number.isFinite(timestamp)) {
    throw new Error('[internal] Retention reference date must be valid')
  }
  return new Date(timestamp - days * DAY_MS)
}

export async function deleteIntegrationLogsBatch(
  em: EntityManager,
  options: {
    cutoff: Date
    batchSize: number
    scope?: IntegrationScope
  },
): Promise<number> {
  const { cutoff, batchSize, scope } = options
  const result = scope
    ? await em.execute(
        `delete from integration_logs
         where id in (
           select id from integration_logs
           where organization_id = ?
             and tenant_id = ?
             and created_at < ?
           limit ?
         )
           and organization_id = ?
           and tenant_id = ?
           and created_at < ?`,
        [
          scope.organizationId,
          scope.tenantId,
          cutoff,
          batchSize,
          scope.organizationId,
          scope.tenantId,
          cutoff,
        ],
        'run',
      )
    : await em.execute(
        `delete from integration_logs
         where id in (
           select id from integration_logs
           where created_at < ?
           limit ?
         )
           and created_at < ?`,
        [cutoff, batchSize, cutoff],
        'run',
      )
  return extractAffectedRowCount(result as RetentionMutationResult)
}

export interface PruneIntegrationLogsOptions {
  em: EntityManager
  /** Supply for legacy scoped pruning; omit for installation-wide system retention. */
  scope?: IntegrationScope
  /** Explicit retention window in days (used by legacy scoped callers; overrides env var). */
  retentionDays?: number
  now?: Date
  batchSize?: number
  budgetMs?: number
  maxBatches?: number
  clock?: () => number
  env?: ReadRetentionWindowOptions['env']
  continuationQueue?: RetentionContinuationQueue<IntegrationLogPrunerPayload> | null
  logger?: RetentionPruneLogger
  logReport?: boolean
}

export async function pruneIntegrationLogs(
  options: PruneIntegrationLogsOptions,
): Promise<PruneInBatchesResult> {
  const now = options.now ?? new Date()
  const activeLogger = options.logger ?? logger
  const scope = options.scope
    ? integrationLogPrunerScopeSchema.parse(options.scope)
    : undefined

  let windowDays: number | null
  let explicitCutoff: Date | undefined

  if (options.retentionDays !== undefined) {
    explicitCutoff = computeExplicitCutoff(options.retentionDays, now)
    windowDays = options.retentionDays
  } else {
    windowDays = readIntegrationLogsRetentionDays({
      env: options.env,
      logger: activeLogger,
    })
  }

  const continuationPayload: IntegrationLogPrunerPayload = scope && windowDays !== null
    ? { retentionDays: windowDays, scope }
    : {}
  const continuationCoalesceKey = scope && windowDays !== null
    ? retentionContinuationCoalesceKey(
        INTEGRATION_LOG_PRUNER_QUEUE,
        `${scope.tenantId}:${scope.organizationId}:${windowDays}`,
      )
    : retentionContinuationCoalesceKey(INTEGRATION_LOG_PRUNER_QUEUE)

  const continuation = options.continuationQueue
    ? {
        queue: options.continuationQueue,
        payload: continuationPayload,
        coalesceKey: continuationCoalesceKey,
      }
    : undefined

  return pruneInBatches({
    moduleId: INTEGRATIONS_MODULE_ID,
    table: INTEGRATION_LOGS_TABLE,
    action: 'delete',
    em: options.em,
    windowDays,
    ...(explicitCutoff ? { cutoff: explicitCutoff } : {}),
    now,
    batchSize: options.batchSize ?? DEFAULT_RETENTION_BATCH_SIZE,
    budgetMs: options.budgetMs ?? DEFAULT_RETENTION_BUDGET_MS,
    maxBatches: options.maxBatches,
    clock: options.clock,
    continuation,
    logger: activeLogger,
    logReport: options.logReport,
    runBatch: async ({ em: txEm, batchSize, cutoff }) => {
      if (!cutoff) {
        return 0
      }
      return deleteIntegrationLogsBatch(txEm, { cutoff, batchSize, scope })
    },
  })
}

export async function registerIntegrationsRetentionSchedule(
  container: RetentionScheduleContainer | null | undefined,
  options?: RetentionScheduleTransactionOptions,
): Promise<RegisterRetentionScheduleResult> {
  const [result] = await registerModuleRetentionSchedules(
    container,
    INTEGRATIONS_MODULE_ID,
    privacy,
    options,
  )
  return result
}
