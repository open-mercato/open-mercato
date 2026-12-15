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
  type PruneInBatchesResult,
  type RetentionContinuationQueue,
  type RetentionMutationResult,
  type RetentionPruneLogger,
  type RetentionPrunePayload,
} from '@open-mercato/shared/lib/retention/prune'
import {
  registerRetentionSchedule,
  type RegisterRetentionScheduleResult,
  type RetentionScheduleContainer,
  type RetentionScheduleTransactionOptions,
} from '@open-mercato/shared/lib/retention/schedule'
import {
  readRetentionDays,
  type ReadRetentionWindowOptions,
} from '@open-mercato/shared/lib/retention/windows'
import { runWithFreshDatabaseExecutionContext } from '@open-mercato/shared/lib/db/runtime'

export const ONBOARDING_MODULE_ID = 'onboarding'
export const ONBOARDING_REQUESTS_TABLE = 'onboarding_requests'
export const ONBOARDING_RETENTION_QUEUE = RETENTION_PRUNE_QUEUE
export const ONBOARDING_RETENTION_WORKER_ID = 'onboarding:retention-prune'
export const ONBOARDING_RETENTION_SCHEDULE_KEY = 'onboarding:retention-prune'
export const ONBOARDING_REQUESTS_RETENTION_ENV_VAR = 'OM_ONBOARDING_ONBOARDING_REQUESTS_RETENTION_DAYS'
export const DEFAULT_ONBOARDING_REQUESTS_RETENTION_DAYS = 7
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

export async function registerOnboardingRetentionSchedule(
  container: RetentionScheduleContainer | null | undefined,
  options?: RetentionScheduleTransactionOptions,
): Promise<RegisterRetentionScheduleResult> {
  return registerRetentionSchedule(
    container,
    {
      moduleId: ONBOARDING_MODULE_ID,
      queue: ONBOARDING_RETENTION_QUEUE,
      key: ONBOARDING_RETENTION_SCHEDULE_KEY,
      name: 'Onboarding requests retention prune',
      description: 'Prunes expired pending and expired onboarding requests on an installation-wide daily schedule.',
    },
    options,
  )
}
