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

export const AUTH_MODULE_ID = 'auth'
export const AUTH_SESSIONS_TABLE = 'sessions'
export const AUTH_PASSWORD_RESETS_TABLE = 'password_resets'
export const AUTH_LOGIN_TOKENS_TABLE = 'login_tokens'
export const AUTH_EMAIL_CHANGE_REQUESTS_TABLE = 'email_change_requests'
export const AUTH_RETENTION_WORKER_ID = 'auth:retention-prune'
export const AUTH_RETENTION_SCHEDULE_KEY = 'auth:retention-prune'

export const AUTH_SESSIONS_RETENTION_ENV_VAR = 'OM_AUTH_SESSIONS_RETENTION_DAYS'
export const DEFAULT_AUTH_SESSIONS_RETENTION_DAYS = 1

export const AUTH_PASSWORD_RESETS_RETENTION_ENV_VAR = 'OM_AUTH_PASSWORD_RESETS_RETENTION_DAYS'
export const DEFAULT_AUTH_PASSWORD_RESETS_RETENTION_DAYS = 1

export const AUTH_LOGIN_TOKENS_RETENTION_ENV_VAR = 'OM_AUTH_LOGIN_TOKENS_RETENTION_DAYS'
export const DEFAULT_AUTH_LOGIN_TOKENS_RETENTION_DAYS = 1

export const AUTH_EMAIL_CHANGE_REQUESTS_RETENTION_ENV_VAR = 'OM_AUTH_EMAIL_CHANGE_REQUESTS_RETENTION_DAYS'
export const DEFAULT_AUTH_EMAIL_CHANGE_REQUESTS_RETENTION_DAYS = 1

const logger = createLogger(AUTH_MODULE_ID).child({ component: 'retention' })

export function readAuthSessionsRetentionDays(
  options?: ReadRetentionWindowOptions,
): number | null {
  return readRetentionDays(
    AUTH_SESSIONS_RETENTION_ENV_VAR,
    DEFAULT_AUTH_SESSIONS_RETENTION_DAYS,
    {
      logger,
      ...options,
    },
  )
}

export function readAuthPasswordResetsRetentionDays(
  options?: ReadRetentionWindowOptions,
): number | null {
  return readRetentionDays(
    AUTH_PASSWORD_RESETS_RETENTION_ENV_VAR,
    DEFAULT_AUTH_PASSWORD_RESETS_RETENTION_DAYS,
    {
      logger,
      ...options,
    },
  )
}

export function readAuthLoginTokensRetentionDays(
  options?: ReadRetentionWindowOptions,
): number | null {
  return readRetentionDays(
    AUTH_LOGIN_TOKENS_RETENTION_ENV_VAR,
    DEFAULT_AUTH_LOGIN_TOKENS_RETENTION_DAYS,
    {
      logger,
      ...options,
    },
  )
}

export function readAuthEmailChangeRequestsRetentionDays(
  options?: ReadRetentionWindowOptions,
): number | null {
  return readRetentionDays(
    AUTH_EMAIL_CHANGE_REQUESTS_RETENTION_ENV_VAR,
    DEFAULT_AUTH_EMAIL_CHANGE_REQUESTS_RETENTION_DAYS,
    {
      logger,
      ...options,
    },
  )
}

type AuthRetentionContinuationProducer = Pick<Queue<RetentionPrunePayload>, 'name' | 'enqueue'>

let continuationQueue: AuthRetentionContinuationProducer | null = null

export function getAuthRetentionContinuationQueue(): AuthRetentionContinuationProducer {
  continuationQueue ??= createRoutedQueueProducer<RetentionPrunePayload>(
    RETENTION_PRUNE_QUEUE,
    {
      concurrency: 1,
      coalesceBy: retentionPruneCoalesceKey,
    },
  )
  return continuationQueue
}

export function resetAuthRetentionContinuationQueueForTests(): void {
  continuationQueue = null
}

/**
 * Deletes one bounded batch of expired or revoked staff sessions whose age anchor
 * (`expires_at` or `deleted_at`) is strictly older than `cutoff`.
 *
 * The full eligibility predicate is repeated on the outer DELETE so a row whose
 * state changed concurrently after selection is left alone.
 */
export async function deleteExpiredOrRevokedSessionsBatch(
  em: EntityManager,
  options: {
    cutoff: Date
    batchSize: number
  },
): Promise<number> {
  const { cutoff, batchSize } = options
  const result = await em.execute(
    `delete from sessions
     where id in (
       select id from sessions
       where (expires_at < ? or (deleted_at is not null and deleted_at < ?))
       limit ?
     )
       and (expires_at < ? or (deleted_at is not null and deleted_at < ?))`,
    [cutoff, cutoff, batchSize, cutoff, cutoff],
    'run',
  )
  return extractAffectedRowCount(result as RetentionMutationResult)
}

/**
 * Deletes one bounded batch of used, expired, or soft-deleted staff password reset
 * tokens whose age anchor (`used_at` when used, else `expires_at`, or `deleted_at`
 * when soft-deleted) is strictly older than `cutoff`.
 *
 * Active, unused, non-deleted reset links with `expires_at >= cutoff` are preserved.
 * The full eligibility predicate is repeated on the outer DELETE so a row whose
 * state changed concurrently after selection is left alone.
 */
export async function deleteStalePasswordResetsBatch(
  em: EntityManager,
  options: {
    cutoff: Date
    batchSize: number
  },
): Promise<number> {
  const { cutoff, batchSize } = options
  const result = await em.execute(
    `delete from password_resets
     where id in (
       select id from password_resets
       where (
         (used_at is not null and used_at < ?)
         or (used_at is null and expires_at < ?)
         or (deleted_at is not null and deleted_at < ?)
       )
       limit ?
     )
       and (
         (used_at is not null and used_at < ?)
         or (used_at is null and expires_at < ?)
         or (deleted_at is not null and deleted_at < ?)
       )`,
    [cutoff, cutoff, cutoff, batchSize, cutoff, cutoff, cutoff],
    'run',
  )
  return extractAffectedRowCount(result as RetentionMutationResult)
}

/**
 * Deletes one bounded batch of used or expired staff login tokens whose age anchor
 * (`used_at` when used, else `expires_at`) is strictly older than `cutoff`.
 */
export async function deleteStaleLoginTokensBatch(
  em: EntityManager,
  options: {
    cutoff: Date
    batchSize: number
  },
): Promise<number> {
  const { cutoff, batchSize } = options
  const result = await em.execute(
    `delete from login_tokens
     where id in (
       select id from login_tokens
       where (
         (used_at is not null and used_at < ?)
         or (used_at is null and expires_at < ?)
       )
       limit ?
     )
       and (
         (used_at is not null and used_at < ?)
         or (used_at is null and expires_at < ?)
       )`,
    [cutoff, cutoff, batchSize, cutoff, cutoff],
    'run',
  )
  return extractAffectedRowCount(result as RetentionMutationResult)
}

/**
 * Deletes one bounded batch of used or expired staff email-change requests whose
 * age anchor (`used_at` when used/superseded, else `expires_at`) is strictly older
 * than `cutoff`.
 */
export async function deleteStaleEmailChangeRequestsBatch(
  em: EntityManager,
  options: {
    cutoff: Date
    batchSize: number
  },
): Promise<number> {
  const { cutoff, batchSize } = options
  const result = await em.execute(
    `delete from email_change_requests
     where id in (
       select id from email_change_requests
       where (
         (used_at is not null and used_at < ?)
         or (used_at is null and expires_at < ?)
       )
       limit ?
     )
       and (
         (used_at is not null and used_at < ?)
         or (used_at is null and expires_at < ?)
       )`,
    [cutoff, cutoff, batchSize, cutoff, cutoff],
    'run',
  )
  return extractAffectedRowCount(result as RetentionMutationResult)
}

export interface PruneAuthOperationalDataOptions {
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

export async function pruneAuthOperationalData(
  options: PruneAuthOperationalDataOptions,
): Promise<RunRetentionModulePruneResult> {
  const now = options.now ?? new Date()
  const activeLogger = options.logger ?? logger
  const batchSize = options.batchSize ?? DEFAULT_RETENTION_BATCH_SIZE

  const sessionsWindowDays = readAuthSessionsRetentionDays({
    env: options.env,
    logger: activeLogger,
  })
  const passwordResetsWindowDays = readAuthPasswordResetsRetentionDays({
    env: options.env,
    logger: activeLogger,
  })
  const loginTokensWindowDays = readAuthLoginTokensRetentionDays({
    env: options.env,
    logger: activeLogger,
  })
  const emailChangeRequestsWindowDays = readAuthEmailChangeRequestsRetentionDays({
    env: options.env,
    logger: activeLogger,
  })

  const continuation = options.continuationQueue
    ? {
        queue: options.continuationQueue,
        payload: { module: AUTH_MODULE_ID },
        coalesceKey: retentionPruneCoalesceKey({ module: AUTH_MODULE_ID }) ?? undefined,
      }
    : undefined

  return runRetentionModulePrune({
    moduleId: AUTH_MODULE_ID,
    em: options.em,
    now,
    budgetMs: options.budgetMs ?? DEFAULT_RETENTION_BUDGET_MS,
    clock: options.clock,
    continuation,
    logger: activeLogger,
    logReport: options.logReport,
    rules: [
      {
        table: AUTH_SESSIONS_TABLE,
        action: 'delete',
        windowDays: sessionsWindowDays,
        batchSize,
        maxBatches: options.maxBatches,
        runBatch: async ({ em: txEm, batchSize: limit, cutoff }) => {
          if (!cutoff) return 0
          return deleteExpiredOrRevokedSessionsBatch(txEm, { cutoff, batchSize: limit })
        },
      },
      {
        table: AUTH_PASSWORD_RESETS_TABLE,
        action: 'delete',
        windowDays: passwordResetsWindowDays,
        batchSize,
        maxBatches: options.maxBatches,
        runBatch: async ({ em: txEm, batchSize: limit, cutoff }) => {
          if (!cutoff) return 0
          return deleteStalePasswordResetsBatch(txEm, { cutoff, batchSize: limit })
        },
      },
      {
        table: AUTH_LOGIN_TOKENS_TABLE,
        action: 'delete',
        windowDays: loginTokensWindowDays,
        batchSize,
        maxBatches: options.maxBatches,
        runBatch: async ({ em: txEm, batchSize: limit, cutoff }) => {
          if (!cutoff) return 0
          return deleteStaleLoginTokensBatch(txEm, { cutoff, batchSize: limit })
        },
      },
      {
        table: AUTH_EMAIL_CHANGE_REQUESTS_TABLE,
        action: 'delete',
        windowDays: emailChangeRequestsWindowDays,
        batchSize,
        maxBatches: options.maxBatches,
        runBatch: async ({ em: txEm, batchSize: limit, cutoff }) => {
          if (!cutoff) return 0
          return deleteStaleEmailChangeRequestsBatch(txEm, { cutoff, batchSize: limit })
        },
      },
    ],
  })
}

export async function registerAuthRetentionSchedule(
  container: RetentionScheduleContainer | null | undefined,
  options?: RetentionScheduleTransactionOptions,
): Promise<RegisterRetentionScheduleResult> {
  const [result] = await registerModuleRetentionSchedules(
    container,
    AUTH_MODULE_ID,
    privacy,
    options,
  )
  return result
}
