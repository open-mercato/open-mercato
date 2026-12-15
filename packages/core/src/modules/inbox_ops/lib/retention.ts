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

export const INBOX_OPS_MODULE_ID = 'inbox_ops'
export const INBOX_EMAILS_TABLE = 'inbox_emails'
export const INBOX_OPS_RETENTION_WORKER_ID = 'inbox_ops:retention-prune'
export const INBOX_OPS_RETENTION_SCHEDULE_KEY = 'inbox_ops:retention-prune'

export const INBOX_EMAILS_RETENTION_ENV_VAR = 'OM_INBOX_OPS_INBOX_EMAILS_RETENTION_DAYS'
export const DEFAULT_INBOX_EMAILS_RETENTION_DAYS = 90

export const TERMINAL_INBOX_EMAIL_STATUSES = ['processed', 'failed'] as const
export const OPEN_INBOX_PROPOSAL_STATUSES = ['pending', 'partial'] as const
export const INBOX_EMAIL_RETENTION_CLEAR_COLUMNS = [
  'raw_text',
  'raw_html',
  'cleaned_text',
  'thread_messages',
] as const

const logger = createLogger(INBOX_OPS_MODULE_ID).child({ component: 'retention' })

export function readInboxEmailsRetentionDays(
  options?: ReadRetentionWindowOptions,
): number | null {
  return readRetentionDays(
    INBOX_EMAILS_RETENTION_ENV_VAR,
    DEFAULT_INBOX_EMAILS_RETENTION_DAYS,
    {
      logger,
      ...options,
    },
  )
}

type InboxOpsRetentionContinuationProducer = Pick<Queue<RetentionPrunePayload>, 'name' | 'enqueue'>

let continuationQueue: InboxOpsRetentionContinuationProducer | null = null

export function getInboxOpsRetentionContinuationQueue(): InboxOpsRetentionContinuationProducer {
  continuationQueue ??= createRoutedQueueProducer<RetentionPrunePayload>(
    RETENTION_PRUNE_QUEUE,
    {
      concurrency: 1,
      coalesceBy: retentionPruneCoalesceKey,
    },
  )
  return continuationQueue
}

export function resetInboxOpsRetentionContinuationQueueForTests(): void {
  continuationQueue = null
}

/**
 * Clears raw email content columns (`raw_text`, `raw_html`, `cleaned_text`,
 * `thread_messages`) in one bounded batch for `processed` or `failed` inbox
 * emails whose `updated_at` timestamp is strictly older than `cutoff` and that
 * have no active `pending` or `partial` proposal.
 *
 * Rows remain in place with deduplication keys (`message_id`, `content_hash`),
 * header/relationship metadata, status, and all other fields intact. Active
 * parsing/retry/review statuses (`received`, `processing`, `needs_review`) and
 * emails with open proposals are preserved. The full eligibility predicate —
 * including the `is not null` content check and open-proposal exclusion — is
 * repeated on the outer UPDATE so concurrent state transitions (such as a
 * reprocess or new pending proposal) are never clobbered and repeat runs are
 * strictly idempotent.
 */
export async function clearEligibleInboxEmailPayloadsBatch(
  em: EntityManager,
  options: {
    cutoff: Date
    batchSize: number
  },
): Promise<number> {
  const { cutoff, batchSize } = options
  const result = await em.execute(
    `update inbox_emails
     set raw_text = null,
         raw_html = null,
         cleaned_text = null,
         thread_messages = null
     where id in (
       select e.id
       from inbox_emails e
       where e.status in ('processed', 'failed')
         and e.updated_at < ?
         and (
           e.raw_text is not null
           or e.raw_html is not null
           or e.cleaned_text is not null
           or e.thread_messages is not null
         )
         and not exists (
           select 1
           from inbox_proposals p
           where p.inbox_email_id = e.id
             and p.status in ('pending', 'partial')
             and p.is_active = true
             and p.deleted_at is null
         )
       limit ?
     )
       and status in ('processed', 'failed')
       and updated_at < ?
       and (
         raw_text is not null
         or raw_html is not null
         or cleaned_text is not null
         or thread_messages is not null
       )
       and not exists (
         select 1
         from inbox_proposals p
         where p.inbox_email_id = inbox_emails.id
           and p.status in ('pending', 'partial')
           and p.is_active = true
           and p.deleted_at is null
       )`,
    [cutoff, batchSize, cutoff],
    'run',
  )
  return extractAffectedRowCount(result as RetentionMutationResult)
}

export interface PruneInboxOpsOperationalDataOptions {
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

export async function pruneInboxOpsOperationalData(
  options: PruneInboxOpsOperationalDataOptions,
): Promise<RunRetentionModulePruneResult> {
  const now = options.now ?? new Date()
  const activeLogger = options.logger ?? logger
  const batchSize = options.batchSize ?? DEFAULT_RETENTION_BATCH_SIZE

  const windowDays = readInboxEmailsRetentionDays({
    env: options.env,
    logger: activeLogger,
  })

  const continuation = options.continuationQueue
    ? {
        queue: options.continuationQueue,
        payload: { module: INBOX_OPS_MODULE_ID },
        coalesceKey: retentionPruneCoalesceKey({ module: INBOX_OPS_MODULE_ID }) ?? undefined,
      }
    : undefined

  return runRetentionModulePrune({
    moduleId: INBOX_OPS_MODULE_ID,
    em: options.em,
    now,
    budgetMs: options.budgetMs ?? DEFAULT_RETENTION_BUDGET_MS,
    clock: options.clock,
    continuation,
    logger: activeLogger,
    logReport: options.logReport,
    rules: [
      {
        table: INBOX_EMAILS_TABLE,
        action: 'clear',
        windowDays,
        batchSize,
        maxBatches: options.maxBatches,
        runBatch: async ({ em: txEm, batchSize: limit, cutoff }) => {
          if (!cutoff) return 0
          return clearEligibleInboxEmailPayloadsBatch(txEm, { cutoff, batchSize: limit })
        },
      },
    ],
  })
}

export async function registerInboxOpsRetentionSchedule(
  container: RetentionScheduleContainer | null | undefined,
  options?: RetentionScheduleTransactionOptions,
): Promise<RegisterRetentionScheduleResult> {
  return registerRetentionSchedule(
    container,
    {
      moduleId: INBOX_OPS_MODULE_ID,
      queue: RETENTION_PRUNE_QUEUE,
      key: INBOX_OPS_RETENTION_SCHEDULE_KEY,
      name: 'Inbox ops email payload retention prune',
      description:
        'Clears raw email payloads on aged processed or failed inbox emails without open proposals on an installation-wide daily schedule.',
    },
    options,
  )
}
