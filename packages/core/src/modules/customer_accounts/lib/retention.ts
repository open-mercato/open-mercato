import type { EntityManager } from '@mikro-orm/postgresql'
import { createModuleQueue, type Queue } from '@open-mercato/queue'
import { createLogger, type Logger } from '@open-mercato/shared/lib/logger'
import {
  DEFAULT_RETENTION_BATCH_SIZE,
  DEFAULT_RETENTION_BUDGET_MS,
  enqueueRetentionContinuation,
  extractAffectedRowCount,
  pruneInBatches,
  retentionContinuationCoalesceKey,
  runRetentionModulePrune,
  type PruneInBatchesResult,
  type RetentionBudget,
  type RetentionContinuationConfig,
  type RetentionContinuationQueue,
  type RetentionMutationResult,
  type RetentionPruneLogger,
  type RunRetentionModulePruneResult,
} from '@open-mercato/shared/lib/retention/prune'
import {
  registerRetentionSchedule,
  type RegisterRetentionScheduleOptions,
  type RegisterRetentionScheduleResult,
  type RetentionScheduleContainer,
  type RetentionScheduleTransactionOptions,
} from '@open-mercato/shared/lib/retention/schedule'
import {
  readRetentionDays,
  type ReadRetentionWindowOptions,
} from '@open-mercato/shared/lib/retention/windows'
import { z } from 'zod'
import { pendingSignup, signupExpiryCutoff } from './pendingSignup'

export const CUSTOMER_ACCOUNTS_MODULE_ID = 'customer_accounts'

export const CUSTOMER_ACCOUNTS_CLEANUP_SESSIONS_QUEUE = 'customer-accounts-cleanup-sessions'
export const CUSTOMER_ACCOUNTS_CLEANUP_TOKENS_QUEUE = 'customer-accounts-cleanup-tokens'

export const CUSTOMER_ACCOUNTS_CLEANUP_SESSIONS_SCHEDULE_KEY = 'customer_accounts:cleanup-sessions'
export const CUSTOMER_ACCOUNTS_CLEANUP_TOKENS_SCHEDULE_KEY = 'customer_accounts:cleanup-tokens'

export const CUSTOMER_USER_SESSIONS_RETENTION_ENV =
  'OM_CUSTOMER_ACCOUNTS_CUSTOMER_USER_SESSIONS_RETENTION_DAYS'
export const CUSTOMER_USER_EMAIL_VERIFICATIONS_RETENTION_ENV =
  'OM_CUSTOMER_ACCOUNTS_CUSTOMER_USER_EMAIL_VERIFICATIONS_RETENTION_DAYS'
export const CUSTOMER_USER_PASSWORD_RESETS_RETENTION_ENV =
  'OM_CUSTOMER_ACCOUNTS_CUSTOMER_USER_PASSWORD_RESETS_RETENTION_DAYS'
export const CUSTOMER_USER_INVITATIONS_RETENTION_ENV =
  'OM_CUSTOMER_ACCOUNTS_CUSTOMER_USER_INVITATIONS_RETENTION_DAYS'

export const DEFAULT_CUSTOMER_ACCOUNTS_RETENTION_DAYS = 1

export type CustomerAccountsCleanupContinuationPayload = Record<string, never>

/**
 * Accepts the scheduled `{}` system payload as well as `undefined`, `null`, or
 * legacy object payloads without letting payload fields override runtime scope.
 */
export const customerAccountsCleanupPayloadSchema = z.union([
  z.undefined(),
  z.null(),
  z.record(z.string(), z.unknown()),
])

export function isValidCustomerAccountsCleanupPayload(payload: unknown): boolean {
  return customerAccountsCleanupPayloadSchema.safeParse(payload).success
}

export const CUSTOMER_ACCOUNTS_RETENTION_SCHEDULES: readonly RegisterRetentionScheduleOptions[] = [
  {
    moduleId: CUSTOMER_ACCOUNTS_MODULE_ID,
    queue: CUSTOMER_ACCOUNTS_CLEANUP_SESSIONS_QUEUE,
    key: CUSTOMER_ACCOUNTS_CLEANUP_SESSIONS_SCHEDULE_KEY,
    name: 'Customer portal expired sessions cleanup',
    description: 'Prunes expired and revoked customer_user_sessions rows past the retention window.',
  },
  {
    moduleId: CUSTOMER_ACCOUNTS_MODULE_ID,
    queue: CUSTOMER_ACCOUNTS_CLEANUP_TOKENS_QUEUE,
    key: CUSTOMER_ACCOUNTS_CLEANUP_TOKENS_SCHEDULE_KEY,
    name: 'Customer portal expired tokens cleanup',
    description:
      'Retires expired pending signups and prunes settled or expired customer_user_email_verifications, customer_user_password_resets, and customer_user_invitations rows past the retention window.',
  },
] as const

const defaultLogger: Logger = createLogger(CUSTOMER_ACCOUNTS_MODULE_ID).child({
  component: 'retention',
})

const continuationQueues = new Map<string, Queue<CustomerAccountsCleanupContinuationPayload>>()

function getContinuationQueue(queueName: string): Queue<CustomerAccountsCleanupContinuationPayload> {
  const existing = continuationQueues.get(queueName)
  if (existing) return existing
  const coalesceKey = retentionContinuationCoalesceKey(queueName)
  const created = createModuleQueue<CustomerAccountsCleanupContinuationPayload>(queueName, {
    concurrency: 1,
    coalesceBy: () => coalesceKey,
  })
  continuationQueues.set(queueName, created)
  return created
}

export function createCustomerAccountsContinuationConfig(
  queueName:
    | typeof CUSTOMER_ACCOUNTS_CLEANUP_SESSIONS_QUEUE
    | typeof CUSTOMER_ACCOUNTS_CLEANUP_TOKENS_QUEUE,
  queueOverride?: RetentionContinuationQueue<CustomerAccountsCleanupContinuationPayload>,
): RetentionContinuationConfig<CustomerAccountsCleanupContinuationPayload> {
  const queue: RetentionContinuationQueue<CustomerAccountsCleanupContinuationPayload> =
    queueOverride ?? {
      enqueue: (payload, options) => getContinuationQueue(queueName).enqueue(payload, options),
    }
  return {
    queue,
    payload: {},
    coalesceKey: retentionContinuationCoalesceKey(queueName),
  }
}

export async function enqueueCustomerAccountsRetentionContinuation(
  queueName:
    | typeof CUSTOMER_ACCOUNTS_CLEANUP_SESSIONS_QUEUE
    | typeof CUSTOMER_ACCOUNTS_CLEANUP_TOKENS_QUEUE,
  queueOverride?: RetentionContinuationQueue<CustomerAccountsCleanupContinuationPayload>,
): Promise<boolean> {
  return enqueueRetentionContinuation(createCustomerAccountsContinuationConfig(queueName, queueOverride))
}

export function readCustomerSessionsRetentionDays(
  options?: ReadRetentionWindowOptions,
): number | null {
  return readRetentionDays(
    CUSTOMER_USER_SESSIONS_RETENTION_ENV,
    DEFAULT_CUSTOMER_ACCOUNTS_RETENTION_DAYS,
    options,
  )
}

export function readCustomerEmailVerificationsRetentionDays(
  options?: ReadRetentionWindowOptions,
): number | null {
  return readRetentionDays(
    CUSTOMER_USER_EMAIL_VERIFICATIONS_RETENTION_ENV,
    DEFAULT_CUSTOMER_ACCOUNTS_RETENTION_DAYS,
    options,
  )
}

export function readCustomerPasswordResetsRetentionDays(
  options?: ReadRetentionWindowOptions,
): number | null {
  return readRetentionDays(
    CUSTOMER_USER_PASSWORD_RESETS_RETENTION_ENV,
    DEFAULT_CUSTOMER_ACCOUNTS_RETENTION_DAYS,
    options,
  )
}

export function readCustomerInvitationsRetentionDays(
  options?: ReadRetentionWindowOptions,
): number | null {
  return readRetentionDays(
    CUSTOMER_USER_INVITATIONS_RETENTION_ENV,
    DEFAULT_CUSTOMER_ACCOUNTS_RETENTION_DAYS,
    options,
  )
}

/**
 * Registers both system-scoped operational retention cron schedules for
 * `customer_accounts`. Called from `setup.ts` (`seedDefaults`) and the
 * `configs.register-retention-schedules` upgrade action.
 *
 * Intentionally omits `isEnabled` via `registerRetentionSchedule` so newly
 * created schedules start enabled and operator-disabled schedules remain
 * disabled across repeated registrations.
 */
export async function registerCustomerAccountsRetentionSchedules(
  container: RetentionScheduleContainer | null | undefined,
  registrationOptions?: RetentionScheduleTransactionOptions,
): Promise<RegisterRetentionScheduleResult[]> {
  const results: RegisterRetentionScheduleResult[] = []
  for (const definition of CUSTOMER_ACCOUNTS_RETENTION_SCHEDULES) {
    results.push(await registerRetentionSchedule(container, definition, registrationOptions))
  }
  return results
}

/**
 * Uniform module-level alias for `configs.register-retention-schedules`.
 */
export const registerRetentionSchedules = registerCustomerAccountsRetentionSchedules

export interface CustomerAccountsRetentionRunOptions {
  em: EntityManager
  tenantId?: string
  now?: Date
  env?: ReadRetentionWindowOptions['env']
  batchSize?: number
  budgetMs?: number
  budget?: RetentionBudget
  maxBatches?: number
  clock?: () => number
  continuation?: RetentionContinuationConfig<CustomerAccountsCleanupContinuationPayload>
  logger?: RetentionPruneLogger
  logReport?: boolean
}

function getWorkingEm(em: EntityManager): EntityManager {
  return typeof em.fork === 'function' ? em.fork() : em
}

async function executeRetentionStatement(
  txEm: EntityManager,
  sql: string,
  params: unknown[],
  sanitizedTenantError?: string,
): Promise<number> {
  try {
    const result = (await txEm.getConnection().execute(sql, params, 'run')) as RetentionMutationResult
    return extractAffectedRowCount(result)
  } catch (error) {
    if (sanitizedTenantError) {
      throw new Error(sanitizedTenantError)
    }
    throw error
  }
}

export async function deleteExpiredCustomerSessionsBatch(
  txEm: EntityManager,
  cutoff: Date,
  batchSize: number,
  tenantId?: string,
): Promise<number> {
  if (tenantId) {
    return executeRetentionStatement(
      txEm,
      `
      delete from "customer_user_sessions"
      where "id" in (
        select s."id"
        from "customer_user_sessions" s
        inner join "customer_users" u on u."id" = s."user_id"
        where u."tenant_id" = ?
          and (
            s."expires_at" < ?
            or (s."deleted_at" is not null and s."deleted_at" < ?)
          )
        limit ?
      )
        and (
          "expires_at" < ?
          or ("deleted_at" is not null and "deleted_at" < ?)
        )
        and exists (
          select 1
          from "customer_users" u
          where u."id" = "customer_user_sessions"."user_id"
            and u."tenant_id" = ?
        )
      `,
      [tenantId, cutoff, cutoff, batchSize, cutoff, cutoff, tenantId],
      '[internal] Customer sessions cleanup batch execution failed',
    )
  }

  return executeRetentionStatement(
    txEm,
    `
    delete from "customer_user_sessions"
    where "id" in (
      select "id"
      from "customer_user_sessions"
      where "expires_at" < ?
         or ("deleted_at" is not null and "deleted_at" < ?)
      limit ?
    )
      and (
        "expires_at" < ?
        or ("deleted_at" is not null and "deleted_at" < ?)
      )
    `,
    [cutoff, cutoff, batchSize, cutoff, cutoff],
  )
}

/**
 * Retires unverified pending signups past `signupExpiryCutoff(now)` in bounded
 * batches. Uses the exact `pendingSignup` contract (`is_active = true`,
 * `email_verified_at is null`, `last_login_at is null`, `sessions_revoked_at is null`,
 * `deleted_at is null`) so existing accounts undergoing admin email change
 * (`sessions_revoked_at is not null`) are never retired.
 */
export async function retireExpiredPendingSignupsBatch(
  txEm: EntityManager,
  now: Date,
  cutoff: Date,
  batchSize: number,
  tenantId?: string,
): Promise<number> {
  const isActive = pendingSignup.isActive
  if (tenantId) {
    return executeRetentionStatement(
      txEm,
      `
      update "customer_users"
      set "deleted_at" = ?,
          "is_active" = false,
          "password_hash" = null,
          "sessions_revoked_at" = ?
      where "id" in (
        select "id"
        from "customer_users"
        where "tenant_id" = ?
          and "is_active" = ?
          and "email_verified_at" is null
          and "last_login_at" is null
          and "sessions_revoked_at" is null
          and "deleted_at" is null
          and "created_at" <= ?
        limit ?
      )
        and "tenant_id" = ?
        and "is_active" = ?
        and "email_verified_at" is null
        and "last_login_at" is null
        and "sessions_revoked_at" is null
        and "deleted_at" is null
        and "created_at" <= ?
      `,
      [now, now, tenantId, isActive, cutoff, batchSize, tenantId, isActive, cutoff],
      '[internal] Customer pending signup retirement batch execution failed',
    )
  }

  return executeRetentionStatement(
    txEm,
    `
    update "customer_users"
    set "deleted_at" = ?,
        "is_active" = false,
        "password_hash" = null,
        "sessions_revoked_at" = ?
    where "id" in (
      select "id"
      from "customer_users"
      where "is_active" = ?
        and "email_verified_at" is null
        and "last_login_at" is null
        and "sessions_revoked_at" is null
        and "deleted_at" is null
        and "created_at" <= ?
      limit ?
    )
      and "is_active" = ?
      and "email_verified_at" is null
      and "last_login_at" is null
      and "sessions_revoked_at" is null
      and "deleted_at" is null
      and "created_at" <= ?
    `,
    [now, now, isActive, cutoff, batchSize, isActive, cutoff],
  )
}

export async function deleteExpiredEmailVerificationsBatch(
  txEm: EntityManager,
  cutoff: Date,
  batchSize: number,
  tenantId?: string,
): Promise<number> {
  if (tenantId) {
    return executeRetentionStatement(
      txEm,
      `
      delete from "customer_user_email_verifications"
      where "id" in (
        select v."id"
        from "customer_user_email_verifications" v
        inner join "customer_users" u on u."id" = v."user_id"
        where u."tenant_id" = ?
          and (
            (v."used_at" is not null and v."used_at" < ?)
            or (v."used_at" is null and v."expires_at" < ?)
          )
        limit ?
      )
        and (
          ("used_at" is not null and "used_at" < ?)
          or ("used_at" is null and "expires_at" < ?)
        )
        and exists (
          select 1
          from "customer_users" u
          where u."id" = "customer_user_email_verifications"."user_id"
            and u."tenant_id" = ?
        )
      `,
      [tenantId, cutoff, cutoff, batchSize, cutoff, cutoff, tenantId],
      '[internal] Customer email verifications cleanup batch execution failed',
    )
  }

  return executeRetentionStatement(
    txEm,
    `
    delete from "customer_user_email_verifications"
    where "id" in (
      select "id"
      from "customer_user_email_verifications"
      where ("used_at" is not null and "used_at" < ?)
         or ("used_at" is null and "expires_at" < ?)
      limit ?
    )
      and (
        ("used_at" is not null and "used_at" < ?)
        or ("used_at" is null and "expires_at" < ?)
      )
    `,
    [cutoff, cutoff, batchSize, cutoff, cutoff],
  )
}

export async function deleteExpiredPasswordResetsBatch(
  txEm: EntityManager,
  cutoff: Date,
  batchSize: number,
  tenantId?: string,
): Promise<number> {
  if (tenantId) {
    return executeRetentionStatement(
      txEm,
      `
      delete from "customer_user_password_resets"
      where "id" in (
        select r."id"
        from "customer_user_password_resets" r
        inner join "customer_users" u on u."id" = r."user_id"
        where u."tenant_id" = ?
          and (
            (r."used_at" is not null and r."used_at" < ?)
            or (r."used_at" is null and r."expires_at" < ?)
          )
        limit ?
      )
        and (
          ("used_at" is not null and "used_at" < ?)
          or ("used_at" is null and "expires_at" < ?)
        )
        and exists (
          select 1
          from "customer_users" u
          where u."id" = "customer_user_password_resets"."user_id"
            and u."tenant_id" = ?
        )
      `,
      [tenantId, cutoff, cutoff, batchSize, cutoff, cutoff, tenantId],
      '[internal] Customer password resets cleanup batch execution failed',
    )
  }

  return executeRetentionStatement(
    txEm,
    `
    delete from "customer_user_password_resets"
    where "id" in (
      select "id"
      from "customer_user_password_resets"
      where ("used_at" is not null and "used_at" < ?)
         or ("used_at" is null and "expires_at" < ?)
      limit ?
    )
      and (
        ("used_at" is not null and "used_at" < ?)
        or ("used_at" is null and "expires_at" < ?)
      )
    `,
    [cutoff, cutoff, batchSize, cutoff, cutoff],
  )
}

export async function deleteExpiredInvitationsBatch(
  txEm: EntityManager,
  cutoff: Date,
  batchSize: number,
  tenantId?: string,
): Promise<number> {
  if (tenantId) {
    return executeRetentionStatement(
      txEm,
      `
      delete from "customer_user_invitations"
      where "id" in (
        select "id"
        from "customer_user_invitations"
        where "tenant_id" = ?
          and (
            ("accepted_at" is not null and "accepted_at" < ?)
            or ("cancelled_at" is not null and "cancelled_at" < ?)
            or ("accepted_at" is null and "cancelled_at" is null and "expires_at" < ?)
          )
        limit ?
      )
        and "tenant_id" = ?
        and (
          ("accepted_at" is not null and "accepted_at" < ?)
          or ("cancelled_at" is not null and "cancelled_at" < ?)
          or ("accepted_at" is null and "cancelled_at" is null and "expires_at" < ?)
        )
      `,
      [tenantId, cutoff, cutoff, cutoff, batchSize, tenantId, cutoff, cutoff, cutoff],
      '[internal] Customer invitations cleanup batch execution failed',
    )
  }

  return executeRetentionStatement(
    txEm,
    `
    delete from "customer_user_invitations"
    where "id" in (
      select "id"
      from "customer_user_invitations"
      where ("accepted_at" is not null and "accepted_at" < ?)
         or ("cancelled_at" is not null and "cancelled_at" < ?)
         or ("accepted_at" is null and "cancelled_at" is null and "expires_at" < ?)
      limit ?
    )
      and (
        ("accepted_at" is not null and "accepted_at" < ?)
        or ("cancelled_at" is not null and "cancelled_at" < ?)
        or ("accepted_at" is null and "cancelled_at" is null and "expires_at" < ?)
      )
    `,
    [cutoff, cutoff, cutoff, batchSize, cutoff, cutoff, cutoff],
  )
}

export async function runCustomerSessionsRetentionPrune(
  options: CustomerAccountsRetentionRunOptions,
): Promise<PruneInBatchesResult> {
  const logger = options.logger ?? defaultLogger
  const windowDays = readCustomerSessionsRetentionDays({ env: options.env, logger })
  const now = options.now ?? new Date()
  const workingEm = getWorkingEm(options.em)

  return pruneInBatches({
    moduleId: CUSTOMER_ACCOUNTS_MODULE_ID,
    table: 'customer_user_sessions',
    action: 'delete',
    windowDays,
    now,
    em: workingEm,
    batchSize: options.batchSize ?? DEFAULT_RETENTION_BATCH_SIZE,
    budgetMs: options.budgetMs ?? DEFAULT_RETENTION_BUDGET_MS,
    budget: options.budget,
    maxBatches: options.maxBatches,
    clock: options.clock,
    continuation: options.continuation,
    logger,
    logReport: options.logReport,
    runBatch: async ({ em, batchSize, cutoff }) => {
      if (!cutoff) return 0
      return deleteExpiredCustomerSessionsBatch(em, cutoff, batchSize, options.tenantId)
    },
  })
}

export async function runCustomerTokensRetentionPrune(
  options: CustomerAccountsRetentionRunOptions,
): Promise<RunRetentionModulePruneResult> {
  const logger = options.logger ?? defaultLogger
  const now = options.now ?? new Date()
  const workingEm = getWorkingEm(options.em)
  const batchSize = options.batchSize ?? DEFAULT_RETENTION_BATCH_SIZE
  const budgetMs = options.budget
    ? Math.max(1, options.budget.remainingMs())
    : (options.budgetMs ?? DEFAULT_RETENTION_BUDGET_MS)

  const emailVerificationsWindowDays = readCustomerEmailVerificationsRetentionDays({
    env: options.env,
    logger,
  })
  const passwordResetsWindowDays = readCustomerPasswordResetsRetentionDays({
    env: options.env,
    logger,
  })
  const invitationsWindowDays = readCustomerInvitationsRetentionDays({
    env: options.env,
    logger,
  })

  return runRetentionModulePrune({
    moduleId: CUSTOMER_ACCOUNTS_MODULE_ID,
    em: workingEm,
    now,
    budgetMs,
    clock: options.clock,
    continuation: options.continuation,
    logger,
    logReport: options.logReport,
    rules: [
      {
        table: 'customer_users',
        action: 'clear',
        cutoff: signupExpiryCutoff(now),
        batchSize,
        maxBatches: options.maxBatches,
        runBatch: async ({ em, batchSize: limit, cutoff }) => {
          if (!cutoff) return 0
          return retireExpiredPendingSignupsBatch(em, now, cutoff, limit, options.tenantId)
        },
      },
      {
        table: 'customer_user_email_verifications',
        action: 'delete',
        windowDays: emailVerificationsWindowDays,
        batchSize,
        maxBatches: options.maxBatches,
        runBatch: async ({ em, batchSize: limit, cutoff }) => {
          if (!cutoff) return 0
          return deleteExpiredEmailVerificationsBatch(em, cutoff, limit, options.tenantId)
        },
      },
      {
        table: 'customer_user_password_resets',
        action: 'delete',
        windowDays: passwordResetsWindowDays,
        batchSize,
        maxBatches: options.maxBatches,
        runBatch: async ({ em, batchSize: limit, cutoff }) => {
          if (!cutoff) return 0
          return deleteExpiredPasswordResetsBatch(em, cutoff, limit, options.tenantId)
        },
      },
      {
        table: 'customer_user_invitations',
        action: 'delete',
        windowDays: invitationsWindowDays,
        batchSize,
        maxBatches: options.maxBatches,
        runBatch: async ({ em, batchSize: limit, cutoff }) => {
          if (!cutoff) return 0
          return deleteExpiredInvitationsBatch(em, cutoff, limit, options.tenantId)
        },
      },
    ],
  })
}
