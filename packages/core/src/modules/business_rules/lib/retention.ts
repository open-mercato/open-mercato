import type { EntityManager } from '@mikro-orm/postgresql'
import { createRoutedQueueProducer, type Queue } from '@open-mercato/queue'
import { createLogger } from '@open-mercato/shared/lib/logger'
import {
  DEFAULT_RETENTION_BATCH_SIZE,
  DEFAULT_RETENTION_BUDGET_MS,
  extractAffectedRowCount,
  RETENTION_PRUNE_QUEUE,
  retentionPruneCoalesceKey,
  runRetentionModulePrune,
  type RetentionContinuationQueue,
  type RetentionMutationResult,
  type RetentionPruneLogger,
  type RetentionPrunePayload,
  type RunRetentionModulePruneResult,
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

export const BUSINESS_RULES_MODULE_ID = 'business_rules'
export const RULE_EXECUTION_LOGS_TABLE = 'rule_execution_logs'
export const BUSINESS_RULES_RETENTION_WORKER_ID = 'business_rules:retention-prune'
export const BUSINESS_RULES_RETENTION_SCHEDULE_KEY = 'business_rules:retention-prune'

export const RULE_EXECUTION_LOGS_RETENTION_ENV_VAR =
  'OM_BUSINESS_RULES_RULE_EXECUTION_LOGS_RETENTION_DAYS'
export const DEFAULT_RULE_EXECUTION_LOGS_RETENTION_DAYS = 30

const logger = createLogger(BUSINESS_RULES_MODULE_ID).child({ component: 'retention' })

export function readRuleExecutionLogsRetentionDays(
  options?: ReadRetentionWindowOptions,
): number | null {
  return readRetentionDays(
    RULE_EXECUTION_LOGS_RETENTION_ENV_VAR,
    DEFAULT_RULE_EXECUTION_LOGS_RETENTION_DAYS,
    {
      logger,
      ...options,
    },
  )
}

type BusinessRulesRetentionContinuationProducer = Pick<
  Queue<RetentionPrunePayload>,
  'name' | 'enqueue'
>

let continuationQueue: BusinessRulesRetentionContinuationProducer | null = null

export function getBusinessRulesRetentionContinuationQueue(): BusinessRulesRetentionContinuationProducer {
  continuationQueue ??= createRoutedQueueProducer<RetentionPrunePayload>(
    RETENTION_PRUNE_QUEUE,
    {
      concurrency: 1,
      coalesceBy: retentionPruneCoalesceKey,
    },
  )
  return continuationQueue
}

export function resetBusinessRulesRetentionContinuationQueueForTests(): void {
  continuationQueue = null
}

/**
 * Deletes one bounded batch of business rule execution logs whose `executed_at`
 * timestamp is strictly older than `cutoff`.
 *
 * All evaluation history rows (`SUCCESS`, `FAILURE`, `ERROR`) older than the
 * retention window are eligible regardless of tenant or optional organization
 * scope, while rule definitions (`business_rules`), rule sets (`rule_sets`),
 * and rule set memberships (`rule_set_members`) are never touched.
 *
 * The full age predicate is repeated on the outer DELETE so any row modified
 * concurrently after selection is left alone.
 */
export async function deleteExpiredRuleExecutionLogsBatch(
  em: EntityManager,
  options: {
    cutoff: Date
    batchSize: number
  },
): Promise<number> {
  const { cutoff, batchSize } = options
  const result = await em.execute(
    `delete from rule_execution_logs
     where id in (
       select id from rule_execution_logs
       where executed_at < ?
       limit ?
     )
       and executed_at < ?`,
    [cutoff, batchSize, cutoff],
    'run',
  )
  return extractAffectedRowCount(result as RetentionMutationResult)
}

export interface PruneBusinessRulesOperationalDataOptions {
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

export async function pruneBusinessRulesOperationalData(
  options: PruneBusinessRulesOperationalDataOptions,
): Promise<RunRetentionModulePruneResult> {
  const now = options.now ?? new Date()
  const activeLogger = options.logger ?? logger
  const batchSize = options.batchSize ?? DEFAULT_RETENTION_BATCH_SIZE

  const windowDays = readRuleExecutionLogsRetentionDays({
    env: options.env,
    logger: activeLogger,
  })

  const continuation = options.continuationQueue
    ? {
        queue: options.continuationQueue,
        payload: { module: BUSINESS_RULES_MODULE_ID },
        coalesceKey: retentionPruneCoalesceKey({ module: BUSINESS_RULES_MODULE_ID }) ?? undefined,
      }
    : undefined

  return runRetentionModulePrune({
    moduleId: BUSINESS_RULES_MODULE_ID,
    em: options.em,
    now,
    budgetMs: options.budgetMs ?? DEFAULT_RETENTION_BUDGET_MS,
    clock: options.clock,
    continuation,
    logger: activeLogger,
    logReport: options.logReport,
    rules: [
      {
        table: RULE_EXECUTION_LOGS_TABLE,
        action: 'delete',
        windowDays,
        batchSize,
        maxBatches: options.maxBatches,
        runBatch: async ({ em: txEm, batchSize: limit, cutoff }) => {
          if (!cutoff) return 0
          return deleteExpiredRuleExecutionLogsBatch(txEm, { cutoff, batchSize: limit })
        },
      },
    ],
  })
}

export async function registerBusinessRulesRetentionSchedule(
  container: RetentionScheduleContainer | null | undefined,
  options?: RetentionScheduleTransactionOptions,
): Promise<RegisterRetentionScheduleResult> {
  return registerRetentionSchedule(
    container,
    {
      moduleId: BUSINESS_RULES_MODULE_ID,
      queue: RETENTION_PRUNE_QUEUE,
      key: BUSINESS_RULES_RETENTION_SCHEDULE_KEY,
      name: 'Business rules execution log retention prune',
      description:
        'Prunes business rule execution logs past their retention window on an installation-wide daily schedule.',
    },
    options,
  )
}
