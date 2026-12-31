import type { EntityManager } from '@mikro-orm/postgresql'
import type { Queue } from '@open-mercato/queue'
import { createLogger } from '@open-mercato/shared/lib/logger'
import {
  DEFAULT_RETENTION_BATCH_SIZE,
  DEFAULT_RETENTION_BUDGET_MS,
  extractAffectedRowCount,
  pruneInBatches,
  RETENTION_PRUNE_QUEUE,
  retentionPruneCoalesceKey,
  runRetentionModulePrune,
  type PruneInBatchesResult,
  type RetentionContinuationQueue,
  type RetentionMutationResult,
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
import privacy from '../privacy'
import {
  readRetentionDays,
  type ReadRetentionWindowOptions,
} from '@open-mercato/shared/lib/retention/windows'
import { runWithFreshDatabaseExecutionContext } from '@open-mercato/shared/lib/db/runtime'

export const ONBOARDING_MODULE_ID = 'onboarding'
export const ONBOARDING_REQUESTS_TABLE = 'onboarding_requests'
export const ONBOARDING_EXISTING_ACCOUNT_NOTICES_TABLE = 'onboarding_existing_account_notices'
export const ONBOARDING_RETENTION_QUEUE = RETENTION_PRUNE_QUEUE
export const ONBOARDING_RETENTION_WORKER_ID = 'onboarding:retention-prune'
export const ONBOARDING_RETENTION_SCHEDULE_KEY = 'onboarding:retention-prune'
export const ONBOARDING_REQUESTS_RETENTION_ENV_VAR = 'OM_ONBOARDING_ONBOARDING_REQUESTS_RETENTION_DAYS'
export const DEFAULT_ONBOARDING_REQUESTS_RETENTION_DAYS = 7
export const ONBOARDING_EXISTING_ACCOUNT_NOTICES_RETENTION_ENV_VAR =
  'OM_ONBOARDING_ONBOARDING_EXISTING_ACCOUNT_NOTICES_RETENTION_DAYS'
export const DEFAULT_ONBOARDING_EXISTING_ACCOUNT_NOTICES_RETENTION_DAYS = 1
export const ONBOARDING_RETENTION_ELIGIBLE_STATUSES = ['pending', 'expired'] as const

const logger = createLogger(ONBOARDING_MODULE_ID).child({ component: 'retention' })

export function readOnboardingRequestsRetentionDays(
  options?: ReadRetentionWindowOptions,
): number | null {
  return readRetentionDays(
    ONBOARDING_REQUESTS_RETENTION_ENV_VAR,
    DEFAULT_ONBOARDING_REQUESTS_RETENTION_DAYS,
    {
      logger,
      ...options,
    },
  )
}

export function readOnboardingExistingAccountNoticesRetentionDays(
  options?: ReadRetentionWindowOptions,
): number | null {
  return readRetentionDays(
    ONBOARDING_EXISTING_ACCOUNT_NOTICES_RETENTION_ENV_VAR,
    DEFAULT_ONBOARDING_EXISTING_ACCOUNT_NOTICES_RETENTION_DAYS,
    {
      logger,
      ...options,
    },
  )
}

type OnboardingRetentionContinuationProducer = Pick<Queue<RetentionPrunePayload>, 'name' | 'enqueue'>

let continuationQueue: OnboardingRetentionContinuationProducer | null = null

export async function getOnboardingRetentionContinuationQueue(): Promise<OnboardingRetentionContinuationProducer> {
  if (continuationQueue) return continuationQueue
  const { createRoutedQueueProducer } = await import('@open-mercato/queue')
  continuationQueue ??= createRoutedQueueProducer<RetentionPrunePayload>(
    ONBOARDING_RETENTION_QUEUE,
    {
      concurrency: 1,
      coalesceBy: retentionPruneCoalesceKey,
    },
  )
  return continuationQueue
}

export function resetOnboardingRetentionContinuationQueueForTests(): void {
  continuationQueue = null
}

export async function deleteExpiredOnboardingRequestsBatch(
  em: EntityManager,
  options: {
    cutoff: Date
    batchSize: number
  },
): Promise<number> {
  const { cutoff, batchSize } = options
  const result = await em.execute(
    `delete from onboarding_requests
     where id in (
       select id from onboarding_requests
       where status in ('pending', 'expired')
         and expires_at < ?
       limit ?
     )
       and status in ('pending', 'expired')
       and expires_at < ?`,
    [cutoff, batchSize, cutoff],
    'run',
  )
  return extractAffectedRowCount(result as RetentionMutationResult)
}

export interface PruneOnboardingRequestsOptions {
  em: EntityManager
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

export async function pruneOnboardingRequests(
  options: PruneOnboardingRequestsOptions,
): Promise<PruneInBatchesResult> {
  const now = options.now ?? new Date()
  const activeLogger = options.logger ?? logger
  const windowDays = readOnboardingRequestsRetentionDays({
    env: options.env,
    logger: activeLogger,
  })

  const continuationPayload: RetentionPrunePayload = { module: ONBOARDING_MODULE_ID }
  const continuation = options.continuationQueue
    ? {
        queue: options.continuationQueue,
        payload: continuationPayload,
        coalesceKey: retentionPruneCoalesceKey(continuationPayload) ?? undefined,
      }
    : undefined

  return runWithFreshDatabaseExecutionContext(
    { kind: 'identity', tenantId: null, source: 'identity', operation: 'onboarding-retention' },
    () =>
      pruneInBatches({
        moduleId: ONBOARDING_MODULE_ID,
        table: ONBOARDING_REQUESTS_TABLE,
        action: 'delete',
        em: options.em,
        windowDays,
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
          return deleteExpiredOnboardingRequestsBatch(txEm, { cutoff, batchSize })
        },
      }),
  )
}

export async function deleteStaleExistingAccountNoticesBatch(
  em: EntityManager,
  options: {
    cutoff: Date
    batchSize: number
  },
): Promise<number> {
  const { cutoff, batchSize } = options
  const result = await em.execute(
    `delete from onboarding_existing_account_notices
     where id in (
       select id from onboarding_existing_account_notices
       where created_at < ?
         and (updated_at is null or updated_at < ?)
         and (last_notice_sent_at is null or last_notice_sent_at < ?)
       limit ?
     )
       and created_at < ?
       and (updated_at is null or updated_at < ?)
       and (last_notice_sent_at is null or last_notice_sent_at < ?)`,
    [cutoff, cutoff, cutoff, batchSize, cutoff, cutoff, cutoff],
    'run',
  )
  return extractAffectedRowCount(result as RetentionMutationResult)
}

export async function pruneOnboardingExistingAccountNotices(
  options: PruneOnboardingRequestsOptions,
): Promise<PruneInBatchesResult> {
  const now = options.now ?? new Date()
  const activeLogger = options.logger ?? logger
  const windowDays = readOnboardingExistingAccountNoticesRetentionDays({
    env: options.env,
    logger: activeLogger,
  })

  const continuationPayload: RetentionPrunePayload = { module: ONBOARDING_MODULE_ID }
  const continuation = options.continuationQueue
    ? {
        queue: options.continuationQueue,
        payload: continuationPayload,
        coalesceKey: retentionPruneCoalesceKey(continuationPayload) ?? undefined,
      }
    : undefined

  return runWithFreshDatabaseExecutionContext(
    { kind: 'identity', tenantId: null, source: 'identity', operation: 'onboarding-retention' },
    () =>
      pruneInBatches({
        moduleId: ONBOARDING_MODULE_ID,
        table: ONBOARDING_EXISTING_ACCOUNT_NOTICES_TABLE,
        action: 'delete',
        em: options.em,
        windowDays,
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
          return deleteStaleExistingAccountNoticesBatch(txEm, { cutoff, batchSize })
        },
      }),
  )
}

export type PruneOnboardingOperationalDataOptions = PruneOnboardingRequestsOptions

export async function pruneOnboardingOperationalData(
  options: PruneOnboardingOperationalDataOptions,
): Promise<RunRetentionModulePruneResult> {
  const now = options.now ?? new Date()
  const activeLogger = options.logger ?? logger
  const batchSize = options.batchSize ?? DEFAULT_RETENTION_BATCH_SIZE

  const requestsWindowDays = readOnboardingRequestsRetentionDays({
    env: options.env,
    logger: activeLogger,
  })
  const noticesWindowDays = readOnboardingExistingAccountNoticesRetentionDays({
    env: options.env,
    logger: activeLogger,
  })

  const continuationPayload: RetentionPrunePayload = { module: ONBOARDING_MODULE_ID }
  const continuation = options.continuationQueue
    ? {
        queue: options.continuationQueue,
        payload: continuationPayload,
        coalesceKey: retentionPruneCoalesceKey(continuationPayload) ?? undefined,
      }
    : undefined

  return runWithFreshDatabaseExecutionContext(
    { kind: 'identity', tenantId: null, source: 'identity', operation: 'onboarding-retention' },
    () =>
      runRetentionModulePrune({
        moduleId: ONBOARDING_MODULE_ID,
        em: options.em,
        now,
        budgetMs: options.budgetMs ?? DEFAULT_RETENTION_BUDGET_MS,
        clock: options.clock,
        continuation,
        logger: activeLogger,
        logReport: options.logReport,
        rules: [
          {
            table: ONBOARDING_REQUESTS_TABLE,
            action: 'delete',
            windowDays: requestsWindowDays,
            batchSize,
            maxBatches: options.maxBatches,
            runBatch: async ({ em: txEm, batchSize: limit, cutoff }) => {
              if (!cutoff) {
                return 0
              }
              return deleteExpiredOnboardingRequestsBatch(txEm, { cutoff, batchSize: limit })
            },
          },
          {
            table: ONBOARDING_EXISTING_ACCOUNT_NOTICES_TABLE,
            action: 'delete',
            windowDays: noticesWindowDays,
            batchSize,
            maxBatches: options.maxBatches,
            runBatch: async ({ em: txEm, batchSize: limit, cutoff }) => {
              if (!cutoff) {
                return 0
              }
              return deleteStaleExistingAccountNoticesBatch(txEm, { cutoff, batchSize: limit })
            },
          },
        ],
      }),
  )
}

export async function registerOnboardingRetentionSchedule(
  container: RetentionScheduleContainer | null | undefined,
  options?: RetentionScheduleTransactionOptions,
): Promise<RegisterRetentionScheduleResult> {
  const [result] = await registerModuleRetentionSchedules(
    container,
    ONBOARDING_MODULE_ID,
    privacy,
    options,
  )
  return result
}
