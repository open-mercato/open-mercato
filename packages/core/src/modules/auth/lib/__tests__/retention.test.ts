import type { EntityManager } from '@mikro-orm/postgresql'
import {
  RETENTION_PRUNE_QUEUE,
  type RetentionContinuationQueue,
  type RetentionPrunePayload,
} from '@open-mercato/shared/lib/retention/prune'
import { stableScheduleUuid } from '@open-mercato/shared/lib/retention/schedule'
import { DAY_MS, resetRetentionWindowWarnings } from '@open-mercato/shared/lib/retention/windows'
import {
  AUTH_EMAIL_CHANGE_REQUESTS_RETENTION_ENV_VAR,
  AUTH_EMAIL_CHANGE_REQUESTS_TABLE,
  AUTH_LOGIN_TOKENS_RETENTION_ENV_VAR,
  AUTH_LOGIN_TOKENS_TABLE,
  AUTH_MODULE_ID,
  AUTH_PASSWORD_RESETS_RETENTION_ENV_VAR,
  AUTH_PASSWORD_RESETS_TABLE,
  AUTH_RETENTION_SCHEDULE_KEY,
  AUTH_SESSIONS_RETENTION_ENV_VAR,
  AUTH_SESSIONS_TABLE,
  DEFAULT_AUTH_EMAIL_CHANGE_REQUESTS_RETENTION_DAYS,
  DEFAULT_AUTH_LOGIN_TOKENS_RETENTION_DAYS,
  DEFAULT_AUTH_PASSWORD_RESETS_RETENTION_DAYS,
  DEFAULT_AUTH_SESSIONS_RETENTION_DAYS,
  deleteExpiredOrRevokedSessionsBatch,
  deleteStaleEmailChangeRequestsBatch,
  deleteStaleLoginTokensBatch,
  deleteStalePasswordResetsBatch,
  pruneAuthOperationalData,
  readAuthEmailChangeRequestsRetentionDays,
  readAuthLoginTokensRetentionDays,
  readAuthPasswordResetsRetentionDays,
  readAuthSessionsRetentionDays,
  registerAuthRetentionSchedule,
} from '../retention'

function createMockEm(executeImpl: jest.Mock) {
  const txEm = { execute: executeImpl } as unknown as EntityManager
  const transactional = jest.fn(async <T>(cb: (em: EntityManager) => Promise<T>) => cb(txEm))
  const em = {
    execute: executeImpl,
    transactional,
  } as unknown as EntityManager
  return { em, txEm, transactional }
}

function createSilentLogger() {
  return {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  }
}

describe('auth operational retention helpers', () => {
  beforeEach(() => {
    resetRetentionWindowWarnings()
  })

  describe('window env resolution', () => {
    it('defaults both auth retention windows to 1 day when unset or blank', () => {
      expect(readAuthSessionsRetentionDays({ env: {} })).toBe(DEFAULT_AUTH_SESSIONS_RETENTION_DAYS)
      expect(readAuthSessionsRetentionDays({ env: { [AUTH_SESSIONS_RETENTION_ENV_VAR]: '   ' } })).toBe(1)
      expect(readAuthPasswordResetsRetentionDays({ env: {} })).toBe(DEFAULT_AUTH_PASSWORD_RESETS_RETENTION_DAYS)
      expect(readAuthPasswordResetsRetentionDays({ env: { [AUTH_PASSWORD_RESETS_RETENTION_ENV_VAR]: '' } })).toBe(1)
      expect(readAuthLoginTokensRetentionDays({ env: {} })).toBe(DEFAULT_AUTH_LOGIN_TOKENS_RETENTION_DAYS)
      expect(readAuthLoginTokensRetentionDays({ env: { [AUTH_LOGIN_TOKENS_RETENTION_ENV_VAR]: '' } })).toBe(1)
      expect(readAuthEmailChangeRequestsRetentionDays({ env: {} })).toBe(DEFAULT_AUTH_EMAIL_CHANGE_REQUESTS_RETENTION_DAYS)
      expect(readAuthEmailChangeRequestsRetentionDays({ env: { [AUTH_EMAIL_CHANGE_REQUESTS_RETENTION_ENV_VAR]: '' } })).toBe(1)
    })

    it('treats 0 as explicit opt-off (null) and accepts positive integers', () => {
      expect(readAuthSessionsRetentionDays({ env: { [AUTH_SESSIONS_RETENTION_ENV_VAR]: '0' } })).toBeNull()
      expect(readAuthSessionsRetentionDays({ env: { [AUTH_SESSIONS_RETENTION_ENV_VAR]: '7' } })).toBe(7)
      expect(readAuthPasswordResetsRetentionDays({ env: { [AUTH_PASSWORD_RESETS_RETENTION_ENV_VAR]: '0' } })).toBeNull()
      expect(readAuthPasswordResetsRetentionDays({ env: { [AUTH_PASSWORD_RESETS_RETENTION_ENV_VAR]: '14' } })).toBe(14)
    })

    it('falls back to default and warns once without logging raw invalid values', () => {
      const logger = createSilentLogger()
      expect(
        readAuthSessionsRetentionDays({
          env: { [AUTH_SESSIONS_RETENTION_ENV_VAR]: 'secret-bad-val' },
          logger,
        }),
      ).toBe(1)
      expect(
        readAuthSessionsRetentionDays({
          env: { [AUTH_SESSIONS_RETENTION_ENV_VAR]: '-5' },
          logger,
        }),
      ).toBe(1)
      expect(logger.warn).toHaveBeenCalledTimes(1)
      expect(JSON.stringify(logger.warn.mock.calls)).not.toContain('secret-bad-val')
      expect(logger.warn).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ envVar: AUTH_SESSIONS_RETENTION_ENV_VAR, defaultValue: 1 }),
      )

      expect(
        readAuthPasswordResetsRetentionDays({
          env: { [AUTH_PASSWORD_RESETS_RETENTION_ENV_VAR]: 'invalid-reset-val' },
          logger,
        }),
      ).toBe(1)
      expect(logger.warn).toHaveBeenCalledTimes(2)
      expect(JSON.stringify(logger.warn.mock.calls)).not.toContain('invalid-reset-val')
    })
  })

  describe('batched delete statements', () => {
    it('repeats the full expired-or-revoked predicate on sessions delete', async () => {
      const execute = jest.fn(async () => ({ affectedRows: 4 }))
      const cutoff = new Date('2026-12-13T00:00:00.000Z')

      const affected = await deleteExpiredOrRevokedSessionsBatch(
        { execute } as unknown as EntityManager,
        { cutoff, batchSize: 500 },
      )

      expect(affected).toBe(4)
      expect(execute).toHaveBeenCalledTimes(1)
      const [sql, params, mode] = execute.mock.calls[0]
      expect(sql).toContain('delete from sessions')
      expect(sql).toContain('select id from sessions')
      expect(sql.match(/expires_at < \?/g)).toHaveLength(2)
      expect(sql.match(/deleted_at is not null and deleted_at < \?/g)).toHaveLength(2)
      expect(params).toEqual([cutoff, cutoff, 500, cutoff, cutoff])
      expect(mode).toBe('run')
    })

    it('repeats the full used/expired/deleted predicate on password_resets delete', async () => {
      const execute = jest.fn(async () => ({ rowCount: 3 }))
      const cutoff = new Date('2026-12-13T00:00:00.000Z')

      const affected = await deleteStalePasswordResetsBatch(
        { execute } as unknown as EntityManager,
        { cutoff, batchSize: 250 },
      )

      expect(affected).toBe(3)
      expect(execute).toHaveBeenCalledTimes(1)
      const [sql, params, mode] = execute.mock.calls[0]
      expect(sql).toContain('delete from password_resets')
      expect(sql).toContain('select id from password_resets')
      expect(sql.match(/used_at is not null and used_at < \?/g)).toHaveLength(2)
      expect(sql.match(/used_at is null and expires_at < \?/g)).toHaveLength(2)
      expect(sql.match(/deleted_at is not null and deleted_at < \?/g)).toHaveLength(2)
      expect(params).toEqual([cutoff, cutoff, cutoff, 250, cutoff, cutoff, cutoff])
      expect(mode).toBe('run')
    })
    it('repeats the full used/expired predicate on login_tokens delete', async () => {
      const execute = jest.fn(async () => ({ rowCount: 2 }))
      const cutoff = new Date('2026-12-13T00:00:00.000Z')

      const affected = await deleteStaleLoginTokensBatch(
        { execute } as unknown as EntityManager,
        { cutoff, batchSize: 100 },
      )

      expect(affected).toBe(2)
      expect(execute).toHaveBeenCalledTimes(1)
      const [sql, params, mode] = execute.mock.calls[0]
      expect(sql).toContain('delete from login_tokens')
      expect(sql).toContain('select id from login_tokens')
      expect(sql.match(/used_at is not null and used_at < \?/g)).toHaveLength(2)
      expect(sql.match(/used_at is null and expires_at < \?/g)).toHaveLength(2)
      expect(params).toEqual([cutoff, cutoff, 100, cutoff, cutoff])
      expect(mode).toBe('run')
    })

    it('repeats the full used/expired predicate on email_change_requests delete', async () => {
      const execute = jest.fn(async () => ({ rowCount: 2 }))
      const cutoff = new Date('2026-12-13T00:00:00.000Z')

      const affected = await deleteStaleEmailChangeRequestsBatch(
        { execute } as unknown as EntityManager,
        { cutoff, batchSize: 100 },
      )

      expect(affected).toBe(2)
      expect(execute).toHaveBeenCalledTimes(1)
      const [sql, params, mode] = execute.mock.calls[0]
      expect(sql).toContain('delete from email_change_requests')
      expect(sql).toContain('select id from email_change_requests')
      expect(sql.match(/used_at is not null and used_at < \?/g)).toHaveLength(2)
      expect(sql.match(/used_at is null and expires_at < \?/g)).toHaveLength(2)
      expect(params).toEqual([cutoff, cutoff, 100, cutoff, cutoff])
      expect(mode).toBe('run')
    })
  })

  describe('pruneAuthOperationalData', () => {
    it('prunes all four tables in bounded batches with 1-day default cutoffs', async () => {
      const now = new Date('2026-12-14T12:00:00.000Z')
      const expectedCutoff = new Date(now.getTime() - DAY_MS)
      const execute = jest
        .fn()
        .mockResolvedValueOnce({ affectedRows: 2 })
        .mockResolvedValueOnce({ affectedRows: 1 })
        .mockResolvedValueOnce({ affectedRows: 1 })
        .mockResolvedValueOnce({ affectedRows: 1 })
        .mockResolvedValueOnce({ affectedRows: 1 })
      const { em, transactional } = createMockEm(execute)
      const logger = createSilentLogger()

      const result = await pruneAuthOperationalData({
        em,
        now,
        batchSize: 2,
        env: {},
        logger,
      })

      expect(result.moduleId).toBe(AUTH_MODULE_ID)
      expect(result.errors).toEqual([])
      expect(result.totalAffected).toBe(6)
      expect(result.hasMore).toBe(false)
      expect(result.continuationQueued).toBe(false)
      expect(transactional).toHaveBeenCalledTimes(5)
      expect(result.results).toEqual([
        expect.objectContaining({
          table: AUTH_SESSIONS_TABLE,
          windowDays: 1,
          cutoff: expectedCutoff,
          affected: 3,
          batches: 2,
          disabled: false,
        }),
        expect.objectContaining({
          table: AUTH_PASSWORD_RESETS_TABLE,
          windowDays: 1,
          cutoff: expectedCutoff,
          affected: 1,
          batches: 1,
          disabled: false,
        }),
        expect.objectContaining({
          table: AUTH_LOGIN_TOKENS_TABLE,
          windowDays: 1,
          cutoff: expectedCutoff,
          affected: 1,
          batches: 1,
          disabled: false,
        }),
        expect.objectContaining({
          table: AUTH_EMAIL_CHANGE_REQUESTS_TABLE,
          windowDays: 1,
          cutoff: expectedCutoff,
          affected: 1,
          batches: 1,
          disabled: false,
        }),
      ])
    })

    it('honors independent 0 opt-off per table without opening transactions for disabled rules', async () => {
      const execute = jest.fn().mockResolvedValueOnce({ affectedRows: 2 })
      const { em, transactional } = createMockEm(execute)
      const logger = createSilentLogger()

      const result = await pruneAuthOperationalData({
        em,
        now: new Date('2026-12-14T12:00:00.000Z'),
        env: {
          [AUTH_SESSIONS_RETENTION_ENV_VAR]: '0',
          [AUTH_PASSWORD_RESETS_RETENTION_ENV_VAR]: '2',
          [AUTH_LOGIN_TOKENS_RETENTION_ENV_VAR]: '0',
          [AUTH_EMAIL_CHANGE_REQUESTS_RETENTION_ENV_VAR]: '0',
        },
        logger,
      })

      expect(transactional).toHaveBeenCalledTimes(1)
      expect(result.results[0]).toMatchObject({
        table: AUTH_SESSIONS_TABLE,
        disabled: true,
        windowDays: null,
        affected: 0,
      })
      expect(result.results[1]).toMatchObject({
        table: AUTH_PASSWORD_RESETS_TABLE,
        disabled: false,
        windowDays: 2,
        affected: 2,
      })
      expect(result.results[2]).toMatchObject({
        table: AUTH_LOGIN_TOKENS_TABLE,
        disabled: true,
        windowDays: null,
        affected: 0,
      })
      expect(result.results[3]).toMatchObject({
        table: AUTH_EMAIL_CHANGE_REQUESTS_TABLE,
        disabled: true,
        windowDays: null,
        affected: 0,
      })
    })

    it('enqueues a single coalesced continuation on retention-prune when budget or maxBatches is hit', async () => {
      const execute = jest
        .fn()
        .mockResolvedValueOnce({ affectedRows: 2 })
        .mockResolvedValueOnce({ affectedRows: 2 })
        .mockResolvedValueOnce({ affectedRows: 2 })
        .mockResolvedValueOnce({ affectedRows: 2 })
      const { em } = createMockEm(execute)
      const enqueue = jest.fn(async () => 'job-1')
      const continuationQueue: RetentionContinuationQueue<RetentionPrunePayload> = { enqueue }
      const logger = createSilentLogger()

      const result = await pruneAuthOperationalData({
        em,
        now: new Date('2026-12-14T12:00:00.000Z'),
        batchSize: 2,
        maxBatches: 1,
        env: {},
        continuationQueue,
        logger,
      })

      expect(result.hasMore).toBe(true)
      expect(result.continuationQueued).toBe(true)
      expect(enqueue).toHaveBeenCalledTimes(1)
      expect(enqueue).toHaveBeenCalledWith(
        { module: AUTH_MODULE_ID },
        { coalesce: { key: `${RETENTION_PRUNE_QUEUE}:${AUTH_MODULE_ID}` } },
      )
    })

    it('isolates per-table failures so a sessions error still allows other auth tables to prune', async () => {
      const execute = jest
        .fn()
        .mockRejectedValueOnce(new Error('transient sessions lock'))
        .mockResolvedValueOnce({ affectedRows: 5 })
        .mockResolvedValueOnce({ affectedRows: 3 })
        .mockResolvedValueOnce({ affectedRows: 2 })
      const { em } = createMockEm(execute)
      const logger = createSilentLogger()

      const result = await pruneAuthOperationalData({
        em,
        now: new Date('2026-12-14T12:00:00.000Z'),
        env: {},
        logger,
      })

      expect(result.errors).toHaveLength(1)
      expect(result.errors[0]?.table).toBe(AUTH_SESSIONS_TABLE)
      expect(result.results).toHaveLength(3)
      expect(result.results[0]).toMatchObject({
        table: AUTH_PASSWORD_RESETS_TABLE,
        affected: 5,
      })
      expect(result.results[1]).toMatchObject({
        table: AUTH_LOGIN_TOKENS_TABLE,
        affected: 3,
      })
      expect(result.results[2]).toMatchObject({
        table: AUTH_EMAIL_CHANGE_REQUESTS_TABLE,
        affected: 2,
      })
    })
  })

  describe('registerAuthRetentionSchedule', () => {
    it('registers system cron schedule on shared retention-prune queue without isEnabled', async () => {
      const register = jest.fn(async () => undefined)
      const container = {
        hasRegistration: (name: string) => name === 'schedulerService',
        resolve: () => ({ register }),
      }
      const afterCommit = jest.fn()

      const result = await registerAuthRetentionSchedule(container, { afterCommit })

      expect(result).toEqual({
        registered: true,
        scheduleId: stableScheduleUuid(AUTH_RETENTION_SCHEDULE_KEY),
        key: AUTH_RETENTION_SCHEDULE_KEY,
        queue: RETENTION_PRUNE_QUEUE,
      })
      expect(register).toHaveBeenCalledTimes(1)
      const [registration, txOptions] = register.mock.calls[0]
      expect(registration).toMatchObject({
        id: stableScheduleUuid(AUTH_RETENTION_SCHEDULE_KEY),
        scopeType: 'system',
        scheduleType: 'cron',
        scheduleValue: '0 3 * * *',
        timezone: 'UTC',
        targetType: 'queue',
        targetQueue: RETENTION_PRUNE_QUEUE,
        targetPayload: { module: AUTH_MODULE_ID },
        sourceType: 'module',
        sourceModule: AUTH_MODULE_ID,
      })
      expect('isEnabled' in registration).toBe(false)
      expect(txOptions).toEqual({ afterCommit })
    })

    it('returns scheduler_unavailable when schedulerService is absent', async () => {
      const resolve = jest.fn()
      const result = await registerAuthRetentionSchedule({
        hasRegistration: () => false,
        resolve,
      })

      expect(result).toEqual({
        registered: false,
        scheduleId: stableScheduleUuid(AUTH_RETENTION_SCHEDULE_KEY),
        key: AUTH_RETENTION_SCHEDULE_KEY,
        queue: RETENTION_PRUNE_QUEUE,
        reason: 'scheduler_unavailable',
      })
      expect(resolve).not.toHaveBeenCalled()
    })
  })
})
