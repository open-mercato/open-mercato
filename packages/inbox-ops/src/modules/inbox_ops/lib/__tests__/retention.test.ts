import type { EntityManager } from '@mikro-orm/postgresql'
import {
  DEFAULT_RETENTION_BATCH_SIZE,
  RETENTION_PRUNE_QUEUE,
} from '@open-mercato/shared/lib/retention/prune'
import { stableScheduleUuid } from '@open-mercato/shared/lib/retention/schedule'
import {
  DAY_MS,
  resetRetentionWindowWarnings,
} from '@open-mercato/shared/lib/retention/windows'
import {
  clearEligibleInboxEmailPayloadsBatch,
  DEFAULT_INBOX_EMAILS_RETENTION_DAYS,
  INBOX_EMAIL_RETENTION_CLEAR_COLUMNS,
  INBOX_EMAILS_RETENTION_ENV_VAR,
  INBOX_EMAILS_TABLE,
  INBOX_OPS_MODULE_ID,
  INBOX_OPS_RETENTION_SCHEDULE_KEY,
  pruneInboxOpsOperationalData,
  readInboxEmailsRetentionDays,
  registerInboxOpsRetentionSchedule,
  resetInboxOpsRetentionContinuationQueueForTests,
} from '../retention'

function createMockLogger() {
  return {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  }
}

function createMockEm(executeImpl: jest.Mock) {
  const txEm = { execute: executeImpl } as unknown as EntityManager
  const transactional = jest.fn(async <T>(cb: (em: EntityManager) => Promise<T>) => cb(txEm))
  const em = { transactional, execute: executeImpl } as unknown as EntityManager
  return { em, txEm, transactional }
}

describe('inbox_ops operational retention library', () => {
  beforeEach(() => {
    resetRetentionWindowWarnings()
    resetInboxOpsRetentionContinuationQueueForTests()
  })

  describe('readInboxEmailsRetentionDays', () => {
    it('defaults to 90 days when unset or blank', () => {
      const logger = createMockLogger()
      expect(readInboxEmailsRetentionDays({ env: {}, logger })).toBe(DEFAULT_INBOX_EMAILS_RETENTION_DAYS)
      expect(readInboxEmailsRetentionDays({ env: { [INBOX_EMAILS_RETENTION_ENV_VAR]: '   ' }, logger })).toBe(90)
      expect(logger.warn).not.toHaveBeenCalled()
    })

    it('returns null when explicitly set to 0 (opt-off)', () => {
      const logger = createMockLogger()
      expect(readInboxEmailsRetentionDays({ env: { [INBOX_EMAILS_RETENTION_ENV_VAR]: '0' }, logger })).toBeNull()
      expect(logger.warn).not.toHaveBeenCalled()
    })

    it('accepts a positive integer override', () => {
      const logger = createMockLogger()
      expect(readInboxEmailsRetentionDays({ env: { [INBOX_EMAILS_RETENTION_ENV_VAR]: '45' }, logger })).toBe(45)
      expect(logger.warn).not.toHaveBeenCalled()
    })

    it('falls back to 90 days on invalid values and logs only the variable name once', () => {
      const logger = createMockLogger()
      const badValue = 'secret-bad-retention-value'

      expect(readInboxEmailsRetentionDays({ env: { [INBOX_EMAILS_RETENTION_ENV_VAR]: badValue }, logger })).toBe(90)
      expect(readInboxEmailsRetentionDays({ env: { [INBOX_EMAILS_RETENTION_ENV_VAR]: '-5' }, logger })).toBe(90)

      expect(logger.warn).toHaveBeenCalledTimes(1)
      const [message, meta] = logger.warn.mock.calls[0]
      expect(String(message)).toContain('Invalid retention window')
      expect(meta).toMatchObject({
        envVar: INBOX_EMAILS_RETENTION_ENV_VAR,
        defaultValue: 90,
        unit: 'days',
      })
      expect(JSON.stringify(meta)).not.toContain(badValue)
    })
  })

  describe('clearEligibleInboxEmailPayloadsBatch', () => {
    it('issues a bounded UPDATE clearing only the 4 content columns and repeating the full rule', async () => {
      const execute = jest.fn().mockResolvedValue({ affectedRows: 12 })
      const em = { execute } as unknown as EntityManager
      const cutoff = new Date('2026-09-15T00:00:00.000Z')

      const cleared = await clearEligibleInboxEmailPayloadsBatch(em, { cutoff, batchSize: 250 })
      expect(cleared).toBe(12)
      expect(execute).toHaveBeenCalledTimes(1)

      const [sql, params, method] = execute.mock.calls[0] as [string, unknown[], string]
      expect(method).toBe('run')
      expect(params).toEqual([cutoff, 250, cutoff])

      const normalized = sql.replace(/\s+/g, ' ').trim().toLowerCase()
      expect(normalized).toContain('update inbox_emails set raw_text = null, raw_html = null, cleaned_text = null, thread_messages = null')
      for (const col of INBOX_EMAIL_RETENTION_CLEAR_COLUMNS) {
        expect(normalized).toContain(`${col} = null`)
        expect(normalized).toContain(`${col} is not null`)
      }
      expect(normalized).not.toContain('content_hash = null')
      expect(normalized).not.toContain('message_id = null')
      expect(normalized).not.toContain('metadata = null')
      expect(normalized).not.toContain('delete from inbox_emails')

      // Inner and outer predicates both guard status, updated_at, non-null payload, and open proposals.
      expect(normalized.match(/status in \('processed', 'failed'\)/g)).toHaveLength(2)
      expect(normalized.match(/updated_at < \?/g)).toHaveLength(2)
      expect(normalized.match(/not exists \( select 1 from inbox_proposals p/g)).toHaveLength(2)
      expect(normalized.match(/p\.status in \('pending', 'partial'\)/g)).toHaveLength(2)
      expect(normalized.match(/p\.is_active = true/g)).toHaveLength(2)
      expect(normalized.match(/p\.deleted_at is null/g)).toHaveLength(2)
      expect(normalized).toContain('limit ?')
    })
  })

  describe('pruneInboxOpsOperationalData', () => {
    it('runs the clear rule with a 90-day cutoff and emits one summary report without row ids or payloads', async () => {
      const execute = jest.fn().mockResolvedValue({ affectedRows: 4 })
      const { em, transactional } = createMockEm(execute)
      const logger = createMockLogger()
      const now = new Date('2026-12-14T12:00:00.000Z')

      const result = await pruneInboxOpsOperationalData({
        em,
        now,
        env: {},
        logger,
      })

      expect(transactional).toHaveBeenCalledTimes(1)
      expect(execute).toHaveBeenCalledTimes(1)
      const [, params] = execute.mock.calls[0] as [string, unknown[]]
      expect(params).toEqual([
        new Date(now.getTime() - 90 * DAY_MS),
        DEFAULT_RETENTION_BATCH_SIZE,
        new Date(now.getTime() - 90 * DAY_MS),
      ])

      expect(result.moduleId).toBe(INBOX_OPS_MODULE_ID)
      expect(result.totalAffected).toBe(4)
      expect(result.errors).toEqual([])
      expect(result.results).toHaveLength(1)
      expect(result.results[0]).toMatchObject({
        moduleId: INBOX_OPS_MODULE_ID,
        table: INBOX_EMAILS_TABLE,
        action: 'clear',
        windowDays: 90,
        disabled: false,
        affected: 4,
        hasMore: false,
        continuationQueued: false,
      })

      expect(logger.info).toHaveBeenCalledTimes(1)
      const [, reportMeta] = logger.info.mock.calls[0]
      expect(reportMeta).toMatchObject({
        moduleId: INBOX_OPS_MODULE_ID,
        table: INBOX_EMAILS_TABLE,
        action: 'clear',
        windowDays: 90,
        affected: 4,
        continuationQueued: false,
      })
      expect('ids' in reportMeta).toBe(false)
      expect('payload' in reportMeta).toBe(false)
    })

    it('skips DB work completely when OM_INBOX_OPS_INBOX_EMAILS_RETENTION_DAYS=0', async () => {
      const execute = jest.fn()
      const { em, transactional } = createMockEm(execute)
      const logger = createMockLogger()
      const enqueue = jest.fn()

      const result = await pruneInboxOpsOperationalData({
        em,
        env: { [INBOX_EMAILS_RETENTION_ENV_VAR]: '0' },
        continuationQueue: { enqueue },
        logger,
      })

      expect(transactional).not.toHaveBeenCalled()
      expect(execute).not.toHaveBeenCalled()
      expect(enqueue).not.toHaveBeenCalled()
      expect(result.totalAffected).toBe(0)
      expect(result.hasMore).toBe(false)
      expect(result.continuationQueued).toBe(false)
      expect(result.results[0]).toMatchObject({
        table: INBOX_EMAILS_TABLE,
        action: 'clear',
        windowDays: null,
        cutoff: null,
        disabled: true,
        affected: 0,
      })
    })

    it('stops when the time budget is exhausted and enqueues one coalesced continuation', async () => {
      let nowMs = 1_000
      const execute = jest.fn().mockImplementation(async () => {
        nowMs += 16_000
        return { affectedRows: DEFAULT_RETENTION_BATCH_SIZE }
      })
      const { em, transactional } = createMockEm(execute)
      const enqueue = jest.fn().mockResolvedValue('job-cont-1')
      const logger = createMockLogger()

      const result = await pruneInboxOpsOperationalData({
        em,
        env: {},
        budgetMs: 30_000,
        clock: () => nowMs,
        continuationQueue: { enqueue },
        logger,
      })

      expect(transactional).toHaveBeenCalledTimes(2)
      expect(result.totalAffected).toBe(DEFAULT_RETENTION_BATCH_SIZE * 2)
      expect(result.hasMore).toBe(true)
      expect(result.continuationQueued).toBe(true)
      expect(result.results[0]).toMatchObject({
        budgetExhausted: true,
        hasMore: true,
        continuationQueued: true,
      })
      expect(enqueue).toHaveBeenCalledTimes(1)
      expect(enqueue).toHaveBeenCalledWith(
        { module: INBOX_OPS_MODULE_ID },
        { coalesce: { key: `${RETENTION_PRUNE_QUEUE}:${INBOX_OPS_MODULE_ID}` } },
      )
    })

    it('isolates batch errors without throwing out of runRetentionModulePrune', async () => {
      const failure = new Error('transient db outage')
      const execute = jest.fn().mockRejectedValue(failure)
      const { em } = createMockEm(execute)
      const logger = createMockLogger()

      const result = await pruneInboxOpsOperationalData({
        em,
        env: {},
        logger,
      })

      expect(result.errors).toEqual([{ table: INBOX_EMAILS_TABLE, error: failure }])
      expect(result.totalAffected).toBe(0)
      expect(logger.error).toHaveBeenCalledTimes(1)
    })
  })

  describe('registerInboxOpsRetentionSchedule', () => {
    it('registers system-scoped daily UTC cron schedule omitting isEnabled and forwards tx options', async () => {
      const register = jest.fn().mockResolvedValue(undefined)
      const container = {
        hasRegistration: (name: string) => name === 'schedulerService',
        resolve: () => ({ register }),
      }
      const afterCommit = jest.fn()
      const fakeEm = {} as EntityManager

      const res = await registerInboxOpsRetentionSchedule(container, { em: fakeEm, afterCommit })

      expect(res).toEqual({
        registered: true,
        scheduleId: stableScheduleUuid(INBOX_OPS_RETENTION_SCHEDULE_KEY),
        key: INBOX_OPS_RETENTION_SCHEDULE_KEY,
        queue: RETENTION_PRUNE_QUEUE,
      })
      expect(register).toHaveBeenCalledTimes(1)
      const [registration, txOpts] = register.mock.calls[0]
      expect(registration).toMatchObject({
        id: stableScheduleUuid(INBOX_OPS_RETENTION_SCHEDULE_KEY),
        scopeType: 'system',
        scheduleType: 'cron',
        scheduleValue: '0 3 * * *',
        timezone: 'UTC',
        targetType: 'queue',
        targetQueue: RETENTION_PRUNE_QUEUE,
        targetPayload: { module: INBOX_OPS_MODULE_ID },
        sourceType: 'module',
        sourceModule: INBOX_OPS_MODULE_ID,
      })
      expect('isEnabled' in registration).toBe(false)
      expect(txOpts).toEqual({ em: fakeEm, afterCommit })
    })

    it('returns scheduler_unavailable without resolving when schedulerService is absent', async () => {
      const resolve = jest.fn()
      const container = {
        hasRegistration: () => false,
        resolve,
      }

      const res = await registerInboxOpsRetentionSchedule(container)

      expect(res).toEqual({
        registered: false,
        scheduleId: stableScheduleUuid(INBOX_OPS_RETENTION_SCHEDULE_KEY),
        key: INBOX_OPS_RETENTION_SCHEDULE_KEY,
        queue: RETENTION_PRUNE_QUEUE,
        reason: 'scheduler_unavailable',
      })
      expect(resolve).not.toHaveBeenCalled()
    })
  })
})
