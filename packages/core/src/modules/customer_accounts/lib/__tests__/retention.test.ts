import type { EntityManager } from '@mikro-orm/postgresql'
import type { JobContext, QueuedJob } from '@open-mercato/queue'
import {
  DEFAULT_RETENTION_BATCH_SIZE,
  DEFAULT_RETENTION_BUDGET_MS,
  retentionContinuationCoalesceKey,
} from '@open-mercato/shared/lib/retention/prune'
import {
  stableScheduleUuid,
  type RetentionScheduleContainer,
  type RetentionScheduleRegistration,
} from '@open-mercato/shared/lib/retention/schedule'
import { resetRetentionWindowWarnings } from '@open-mercato/shared/lib/retention/windows'
import {
  createCustomerAccountsContinuationConfig,
  CUSTOMER_ACCOUNTS_CLEANUP_SESSIONS_QUEUE,
  CUSTOMER_ACCOUNTS_CLEANUP_SESSIONS_SCHEDULE_KEY,
  CUSTOMER_ACCOUNTS_CLEANUP_TOKENS_QUEUE,
  CUSTOMER_ACCOUNTS_CLEANUP_TOKENS_SCHEDULE_KEY,
  CUSTOMER_USER_EMAIL_VERIFICATIONS_RETENTION_ENV,
  CUSTOMER_USER_INVITATIONS_RETENTION_ENV,
  CUSTOMER_USER_PASSWORD_RESETS_RETENTION_ENV,
  CUSTOMER_USER_SESSIONS_RETENTION_ENV,
  DEFAULT_CUSTOMER_ACCOUNTS_RETENTION_DAYS,
  isValidCustomerAccountsCleanupPayload,
  readCustomerEmailVerificationsRetentionDays,
  readCustomerInvitationsRetentionDays,
  readCustomerPasswordResetsRetentionDays,
  readCustomerSessionsRetentionDays,
  registerCustomerAccountsRetentionSchedules,
  registerRetentionSchedules,
  runCustomerSessionsRetentionPrune,
  runCustomerTokensRetentionPrune,
} from '../retention'
import { setup } from '../../setup'
import sessionsWorker, { metadata as sessionsMetadata } from '../../workers/cleanupExpiredSessions'
import tokensWorker, { metadata as tokensMetadata } from '../../workers/cleanupExpiredTokens'

function createMockEm(executeImpl: jest.Mock) {
  const transactional = jest.fn(async <T>(cb: (txEm: EntityManager) => Promise<T>): Promise<T> => {
    const txEm = {
      getConnection: () => ({ execute: executeImpl }),
    } as unknown as EntityManager
    return cb(txEm)
  })
  const em = {
    fork: jest.fn(() => em),
    transactional,
    getConnection: () => ({ execute: executeImpl }),
  } as unknown as EntityManager & { fork: jest.Mock; transactional: jest.Mock }
  return { em, transactional }
}

function createMockLogger() {
  return {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  }
}

describe('customer_accounts operational retention', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    resetRetentionWindowWarnings()
  })

  describe('worker metadata and payload compatibility', () => {
    it('preserves existing dedicated queue names, worker ids, and concurrency=1', () => {
      expect(sessionsMetadata).toEqual({
        queue: 'customer-accounts-cleanup-sessions',
        id: 'customer_accounts:cleanup-expired-sessions',
        concurrency: 1,
      })
      expect(tokensMetadata).toEqual({
        queue: 'customer-accounts-cleanup-tokens',
        id: 'customer_accounts:cleanup-expired-tokens',
        concurrency: 1,
      })
    })

    it('accepts {}, undefined, null, and legacy object payloads while rejecting non-objects', () => {
      expect(isValidCustomerAccountsCleanupPayload({})).toBe(true)
      expect(isValidCustomerAccountsCleanupPayload(undefined)).toBe(true)
      expect(isValidCustomerAccountsCleanupPayload(null)).toBe(true)
      expect(isValidCustomerAccountsCleanupPayload({ maintenance: false })).toBe(true)
      expect(isValidCustomerAccountsCleanupPayload({ triggeredBy: 'legacy-cron' })).toBe(true)

      expect(isValidCustomerAccountsCleanupPayload('invalid')).toBe(false)
      expect(isValidCustomerAccountsCleanupPayload(42)).toBe(false)
      expect(isValidCustomerAccountsCleanupPayload(['not-an-object'])).toBe(false)
    })

    it('skips DB work cleanly when a malformed non-object payload reaches either worker', async () => {
      const resolve = jest.fn()
      const ctx = { resolve } as unknown as JobContext & { resolve: <T = unknown>(name: string) => T }

      await sessionsWorker({ payload: 'bad-payload' } as unknown as QueuedJob, ctx)
      await tokensWorker({ payload: ['bad'] } as unknown as QueuedJob, ctx)

      expect(resolve).not.toHaveBeenCalled()
    })
  })

  describe('retention env windows and 0 opt-off', () => {
    it('defaults all four windows to 1 day, honors positive integers, disables on 0, and warns once on invalid input', () => {
      const logger = createMockLogger()

      expect(readCustomerSessionsRetentionDays({ env: {}, logger })).toBe(DEFAULT_CUSTOMER_ACCOUNTS_RETENTION_DAYS)
      expect(readCustomerEmailVerificationsRetentionDays({ env: {}, logger })).toBe(1)
      expect(readCustomerPasswordResetsRetentionDays({ env: {}, logger })).toBe(1)
      expect(readCustomerInvitationsRetentionDays({ env: {}, logger })).toBe(1)

      expect(readCustomerSessionsRetentionDays({
        env: { [CUSTOMER_USER_SESSIONS_RETENTION_ENV]: '7' },
        logger,
      })).toBe(7)
      expect(readCustomerEmailVerificationsRetentionDays({
        env: { [CUSTOMER_USER_EMAIL_VERIFICATIONS_RETENTION_ENV]: '0' },
        logger,
      })).toBeNull()
      expect(readCustomerPasswordResetsRetentionDays({
        env: { [CUSTOMER_USER_PASSWORD_RESETS_RETENTION_ENV]: '0' },
        logger,
      })).toBeNull()
      expect(readCustomerInvitationsRetentionDays({
        env: { [CUSTOMER_USER_INVITATIONS_RETENTION_ENV]: '0' },
        logger,
      })).toBeNull()

      const badEnv = { [CUSTOMER_USER_INVITATIONS_RETENTION_ENV]: 'secret-bad-value' }
      expect(readCustomerInvitationsRetentionDays({ env: badEnv, logger })).toBe(1)
      expect(readCustomerInvitationsRetentionDays({ env: badEnv, logger })).toBe(1)

      expect(logger.warn).toHaveBeenCalledTimes(1)
      expect(JSON.stringify(logger.warn.mock.calls[0])).toContain(CUSTOMER_USER_INVITATIONS_RETENTION_ENV)
      expect(JSON.stringify(logger.warn.mock.calls[0])).not.toContain('secret-bad-value')
    })
  })

  describe('batched pruning, 1-day grace, budget, and continuation', () => {
    it('prunes customer_user_sessions in 500-row transactions with 1-day cutoff and repeated predicate', async () => {
      const now = new Date('2026-12-14T03:00:00.000Z')
      const expectedCutoff = new Date('2026-12-13T03:00:00.000Z')
      const execute = jest.fn()
        .mockResolvedValueOnce({ affectedRows: DEFAULT_RETENTION_BATCH_SIZE })
        .mockResolvedValueOnce({ affectedRows: 12 })
      const { em, transactional } = createMockEm(execute)
      const enqueue = jest.fn()
      const logger = createMockLogger()

      const result = await runCustomerSessionsRetentionPrune({
        em,
        now,
        env: {},
        continuation: createCustomerAccountsContinuationConfig(
          CUSTOMER_ACCOUNTS_CLEANUP_SESSIONS_QUEUE,
          { enqueue },
        ),
        logger,
      })

      expect(result).toMatchObject({
        table: 'customer_user_sessions',
        windowDays: 1,
        affected: 512,
        batches: 2,
        disabled: false,
        hasMore: false,
        continuationQueued: false,
      })
      expect(transactional).toHaveBeenCalledTimes(2)
      expect(enqueue).not.toHaveBeenCalled()

      const [sql, params, method] = execute.mock.calls[0]
      expect(method).toBe('run')
      expect(sql).toContain('delete from "customer_user_sessions"')
      expect(sql).toContain('where "id" in (')
      expect(sql).toContain('limit ?')
      // Full rule repeated in both subquery and outer delete
      expect(sql.match(/"expires_at" < \?/g)).toHaveLength(2)
      expect(sql.match(/"deleted_at" is not null and "deleted_at" < \?/g)).toHaveLength(2)
      expect(params).toEqual([expectedCutoff, expectedCutoff, 500, expectedCutoff, expectedCutoff])
    })

    it('enqueues one coalesced {} continuation when the 30s time budget is exhausted', async () => {
      let timeMs = 0
      const execute = jest.fn(async () => {
        timeMs += DEFAULT_RETENTION_BUDGET_MS
        return { affectedRows: DEFAULT_RETENTION_BATCH_SIZE }
      })
      const { em } = createMockEm(execute)
      const enqueue = jest.fn().mockResolvedValue('job-cont')
      const logger = createMockLogger()

      const result = await runCustomerSessionsRetentionPrune({
        em,
        env: {},
        clock: () => timeMs,
        continuation: createCustomerAccountsContinuationConfig(
          CUSTOMER_ACCOUNTS_CLEANUP_SESSIONS_QUEUE,
          { enqueue },
        ),
        logger,
      })

      expect(result).toMatchObject({
        affected: 500,
        batches: 1,
        budgetExhausted: true,
        hasMore: true,
        continuationQueued: true,
      })
      expect(enqueue).toHaveBeenCalledTimes(1)
      expect(enqueue).toHaveBeenCalledWith(
        {},
        { coalesce: { key: retentionContinuationCoalesceKey(CUSTOMER_ACCOUNTS_CLEANUP_SESSIONS_QUEUE) } },
      )
    })

    it('skips sessions completely with 0 transactions when env var is 0', async () => {
      const execute = jest.fn()
      const { em, transactional } = createMockEm(execute)
      const enqueue = jest.fn()
      const logger = createMockLogger()

      const result = await runCustomerSessionsRetentionPrune({
        em,
        env: { [CUSTOMER_USER_SESSIONS_RETENTION_ENV]: '0' },
        continuation: createCustomerAccountsContinuationConfig(
          CUSTOMER_ACCOUNTS_CLEANUP_SESSIONS_QUEUE,
          { enqueue },
        ),
        logger,
      })

      expect(result).toMatchObject({
        disabled: true,
        windowDays: null,
        affected: 0,
        batches: 0,
        continuationQueued: false,
      })
      expect(transactional).not.toHaveBeenCalled()
      expect(execute).not.toHaveBeenCalled()
      expect(enqueue).not.toHaveBeenCalled()
    })

    it('runs tokens cleanup with 1-day grace on all three token tables, preserves WP12 pendingSignup guard, and respects per-table 0 opt-off', async () => {
      const now = new Date('2026-12-14T03:00:00.000Z')
      const execute = jest.fn().mockResolvedValue({ affectedRows: 3 })
      const { em, transactional } = createMockEm(execute)
      const enqueue = jest.fn()
      const logger = createMockLogger()

      const summary = await runCustomerTokensRetentionPrune({
        em,
        now,
        env: {
          [CUSTOMER_USER_EMAIL_VERIFICATIONS_RETENTION_ENV]: '1',
          [CUSTOMER_USER_PASSWORD_RESETS_RETENTION_ENV]: '0',
          [CUSTOMER_USER_INVITATIONS_RETENTION_ENV]: '2',
        },
        continuation: createCustomerAccountsContinuationConfig(
          CUSTOMER_ACCOUNTS_CLEANUP_TOKENS_QUEUE,
          { enqueue },
        ),
        logger,
      })

      expect(summary.errors).toEqual([])
      expect(summary.hasMore).toBe(false)
      expect(enqueue).not.toHaveBeenCalled()
      // 3 active rules (customer_users pending signups, email_verifications, invitations); password_resets disabled
      expect(transactional).toHaveBeenCalledTimes(3)
      expect(summary.results.map((r) => ({ table: r.table, disabled: r.disabled, windowDays: r.windowDays }))).toEqual([
        { table: 'customer_users', disabled: false, windowDays: null },
        { table: 'customer_user_email_verifications', disabled: false, windowDays: 1 },
        { table: 'customer_user_password_resets', disabled: true, windowDays: null },
        { table: 'customer_user_invitations', disabled: false, windowDays: 2 },
      ])

      const [pendingSql] = execute.mock.calls[0]
      expect(pendingSql).toContain('update "customer_users"')
      expect(pendingSql).toContain('"sessions_revoked_at" is null')
      expect(pendingSql).toContain('"email_verified_at" is null')

      const [emailVerifySql] = execute.mock.calls[1]
      expect(emailVerifySql).toContain('delete from "customer_user_email_verifications"')
      expect(emailVerifySql.match(/"used_at" is not null and "used_at" < \?/g)).toHaveLength(2)
      expect(emailVerifySql.match(/"used_at" is null and "expires_at" < \?/g)).toHaveLength(2)

      const [invitationsSql, invitationsParams] = execute.mock.calls[2]
      expect(invitationsSql).toContain('delete from "customer_user_invitations"')
      expect(invitationsSql.match(/"accepted_at" is not null and "accepted_at" < \?/g)).toHaveLength(2)
      expect(invitationsSql.match(/"cancelled_at" is not null and "cancelled_at" < \?/g)).toHaveLength(2)
      expect(invitationsSql.match(/"accepted_at" is null and "cancelled_at" is null and "expires_at" < \?/g)).toHaveLength(2)
      expect(invitationsParams[0]).toEqual(new Date('2026-12-12T03:00:00.000Z'))
    })

    it('shares one 30s budget across all tokens rules and enqueues at most one coalesced continuation', async () => {
      let timeMs = 0
      const execute = jest.fn(async () => {
        timeMs += DEFAULT_RETENTION_BUDGET_MS
        return { affectedRows: DEFAULT_RETENTION_BATCH_SIZE }
      })
      const { em } = createMockEm(execute)
      const enqueue = jest.fn().mockResolvedValue('job-tok-cont')
      const logger = createMockLogger()

      const summary = await runCustomerTokensRetentionPrune({
        em,
        env: {},
        clock: () => timeMs,
        continuation: createCustomerAccountsContinuationConfig(
          CUSTOMER_ACCOUNTS_CLEANUP_TOKENS_QUEUE,
          { enqueue },
        ),
        logger,
      })

      expect(summary.hasMore).toBe(true)
      expect(summary.continuationQueued).toBe(true)
      expect(enqueue).toHaveBeenCalledTimes(1)
      expect(enqueue).toHaveBeenCalledWith(
        {},
        { coalesce: { key: retentionContinuationCoalesceKey(CUSTOMER_ACCOUNTS_CLEANUP_TOKENS_QUEUE) } },
      )
    })
  })

  describe('schedule registration and setup.seedDefaults', () => {
    it('exports registerRetentionSchedules alias and registers both UTC cron schedules without isEnabled, preserving operator-disabled state', async () => {
      expect(registerRetentionSchedules).toBe(registerCustomerAccountsRetentionSchedules)

      const rows = new Map<string, RetentionScheduleRegistration & { isEnabled: boolean }>()
      const register = jest.fn(async (registration: RetentionScheduleRegistration & { isEnabled?: boolean }) => {
        const existing = rows.get(registration.id)
        const nextIsEnabled = registration.isEnabled !== undefined
          ? registration.isEnabled
          : (existing?.isEnabled ?? true)
        rows.set(registration.id, { ...registration, isEnabled: nextIsEnabled })
      })
      const container: RetentionScheduleContainer = {
        hasRegistration: (name) => name === 'schedulerService',
        resolve: () => ({ register }),
      }

      const first = await registerCustomerAccountsRetentionSchedules(container)
      expect(first).toEqual([
        {
          registered: true,
          scheduleId: stableScheduleUuid(CUSTOMER_ACCOUNTS_CLEANUP_SESSIONS_SCHEDULE_KEY),
          key: CUSTOMER_ACCOUNTS_CLEANUP_SESSIONS_SCHEDULE_KEY,
          queue: CUSTOMER_ACCOUNTS_CLEANUP_SESSIONS_QUEUE,
        },
        {
          registered: true,
          scheduleId: stableScheduleUuid(CUSTOMER_ACCOUNTS_CLEANUP_TOKENS_SCHEDULE_KEY),
          key: CUSTOMER_ACCOUNTS_CLEANUP_TOKENS_SCHEDULE_KEY,
          queue: CUSTOMER_ACCOUNTS_CLEANUP_TOKENS_QUEUE,
        },
      ])

      for (const [registration] of register.mock.calls) {
        expect(registration.scopeType).toBe('system')
        expect(registration.scheduleType).toBe('cron')
        expect(registration.scheduleValue).toBe('0 3 * * *')
        expect(registration.timezone).toBe('UTC')
        expect(registration.targetType).toBe('queue')
        expect(registration.targetPayload).toEqual({})
        expect(registration.sourceType).toBe('module')
        expect(registration.sourceModule).toBe('customer_accounts')
        expect('isEnabled' in registration).toBe(false)
      }

      const sessionsId = stableScheduleUuid(CUSTOMER_ACCOUNTS_CLEANUP_SESSIONS_SCHEDULE_KEY)
      const tokensId = stableScheduleUuid(CUSTOMER_ACCOUNTS_CLEANUP_TOKENS_SCHEDULE_KEY)
      expect(rows.get(sessionsId)?.isEnabled).toBe(true)
      expect(rows.get(tokensId)?.isEnabled).toBe(true)

      // Operator disables sessions cleanup schedule
      rows.get(sessionsId)!.isEnabled = false

      // Re-running registration (e.g. new tenant seedDefaults or upgrade action) preserves disabled state
      const em = { marker: 'upgrade-tx' } as unknown as EntityManager
      const afterCommit = jest.fn()
      await registerCustomerAccountsRetentionSchedules(container, { em, afterCommit })

      expect(rows.get(sessionsId)?.isEnabled).toBe(false)
      expect(rows.get(tokensId)?.isEnabled).toBe(true)
      expect(register).toHaveBeenLastCalledWith(expect.objectContaining({ id: tokensId }), { em, afterCommit })
    })

    it('skips resolving schedulerService when scheduler is not installed', async () => {
      const resolve = jest.fn()
      const container: RetentionScheduleContainer = {
        hasRegistration: () => false,
        resolve,
      }

      const results = await registerCustomerAccountsRetentionSchedules(container)
      expect(results).toHaveLength(2)
      expect(results.every((entry) => !entry.registered && entry.reason === 'scheduler_unavailable')).toBe(true)
      expect(resolve).not.toHaveBeenCalled()
    })

    it('registers retention schedules from setup.seedDefaults while preserving operator-disabled state', async () => {
      const rows = new Map<string, { id: string; targetQueue: string; isEnabled: boolean }>()
      const register = jest.fn(async (registration: { id: string; targetQueue: string; isEnabled?: boolean }) => {
        const existing = rows.get(registration.id)
        rows.set(registration.id, {
          id: registration.id,
          targetQueue: registration.targetQueue,
          isEnabled: registration.isEnabled !== undefined ? registration.isEnabled : (existing?.isEnabled ?? true),
        })
      })
      const mockEm = {
        transactional: jest.fn(async <T>(cb: (tx: EntityManager) => Promise<T>) => cb(mockEm)),
        execute: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
        find: jest.fn().mockResolvedValue([]),
        findOne: jest.fn().mockResolvedValue(null),
        create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({ id: 'role-id', ...data })),
        persist: jest.fn(),
        flush: jest.fn().mockResolvedValue(undefined),
      } as unknown as EntityManager
      const container = {
        hasRegistration: (name: string) => name === 'schedulerService',
        resolve: (name: string) => (name === 'schedulerService' ? { register } : undefined),
      }

      await setup.seedDefaults!({
        em: mockEm,
        tenantId: '11111111-1111-4111-8111-111111111111',
        organizationId: '22222222-2222-4222-8222-222222222222',
        container: container as never,
      })

      const sessionsId = stableScheduleUuid(CUSTOMER_ACCOUNTS_CLEANUP_SESSIONS_SCHEDULE_KEY)
      const tokensId = stableScheduleUuid(CUSTOMER_ACCOUNTS_CLEANUP_TOKENS_SCHEDULE_KEY)
      expect(rows.get(sessionsId)).toEqual({
        id: sessionsId,
        targetQueue: CUSTOMER_ACCOUNTS_CLEANUP_SESSIONS_QUEUE,
        isEnabled: true,
      })
      expect(rows.get(tokensId)).toEqual({
        id: tokensId,
        targetQueue: CUSTOMER_ACCOUNTS_CLEANUP_TOKENS_QUEUE,
        isEnabled: true,
      })

      rows.get(tokensId)!.isEnabled = false

      await setup.seedDefaults!({
        em: mockEm,
        tenantId: '33333333-3333-4333-8333-333333333333',
        organizationId: '44444444-4444-4444-8444-444444444444',
        container: container as never,
      })

      expect(rows.get(tokensId)?.isEnabled).toBe(false)
    })
  })
})
