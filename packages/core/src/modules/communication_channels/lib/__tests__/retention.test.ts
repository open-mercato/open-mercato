import type { EntityManager } from '@mikro-orm/postgresql'
import {
  DEFAULT_RETENTION_BATCH_SIZE,
  RETENTION_PRUNE_QUEUE,
  type RetentionPrunePayload,
} from '@open-mercato/shared/lib/retention/prune'
import { stableScheduleUuid } from '@open-mercato/shared/lib/retention/schedule'
import {
  DAY_MS,
  resetRetentionWindowWarnings,
} from '@open-mercato/shared/lib/retention/windows'
import {
  CHANNEL_INGEST_DEAD_LETTERS_RETENTION_ENV_VAR,
  CHANNEL_INGEST_DEAD_LETTERS_TABLE,
  clearExpiredMessageChannelLinkPayloadsBatch,
  COMMUNICATION_CHANNELS_MODULE_ID,
  COMMUNICATION_CHANNELS_RETENTION_SCHEDULE_KEY,
  DEFAULT_CHANNEL_INGEST_DEAD_LETTERS_RETENTION_DAYS,
  DEFAULT_MESSAGE_CHANNEL_LINKS_RETENTION_DAYS,
  deleteExpiredChannelIngestDeadLettersBatch,
  MESSAGE_CHANNEL_LINKS_RETENTION_ENV_VAR,
  MESSAGE_CHANNEL_LINKS_TABLE,
  pruneCommunicationChannelsOperationalData,
  readChannelIngestDeadLettersRetentionDays,
  readMessageChannelLinksRetentionDays,
  registerCommunicationChannelsRetentionSchedule,
  resetCommunicationChannelsRetentionContinuationQueueForTests,
} from '../retention'

function createMockEm(execute: jest.Mock) {
  const transactional = jest.fn(async <T>(cb: (txEm: EntityManager) => Promise<T>) =>
    cb({ execute } as unknown as EntityManager),
  )
  return {
    em: {
      execute,
      transactional,
    } as unknown as EntityManager,
    transactional,
  }
}

describe('communication_channels retention library', () => {
  beforeEach(() => {
    resetRetentionWindowWarnings()
    resetCommunicationChannelsRetentionContinuationQueueForTests()
  })

  describe('environment window parsing', () => {
    it('defaults dead letters to 30 days and message channel links to 90 days when unset or blank', () => {
      expect(readChannelIngestDeadLettersRetentionDays({ env: {} })).toBe(
        DEFAULT_CHANNEL_INGEST_DEAD_LETTERS_RETENTION_DAYS,
      )
      expect(
        readChannelIngestDeadLettersRetentionDays({
          env: { [CHANNEL_INGEST_DEAD_LETTERS_RETENTION_ENV_VAR]: '   ' },
        }),
      ).toBe(30)
      expect(readMessageChannelLinksRetentionDays({ env: {} })).toBe(
        DEFAULT_MESSAGE_CHANNEL_LINKS_RETENTION_DAYS,
      )
      expect(
        readMessageChannelLinksRetentionDays({
          env: { [MESSAGE_CHANNEL_LINKS_RETENTION_ENV_VAR]: '' },
        }),
      ).toBe(90)
    })

    it('accepts positive integer windows and disables each rule independently on 0', () => {
      expect(
        readChannelIngestDeadLettersRetentionDays({
          env: { [CHANNEL_INGEST_DEAD_LETTERS_RETENTION_ENV_VAR]: '14' },
        }),
      ).toBe(14)
      expect(
        readChannelIngestDeadLettersRetentionDays({
          env: { [CHANNEL_INGEST_DEAD_LETTERS_RETENTION_ENV_VAR]: '0' },
        }),
      ).toBeNull()
      expect(
        readMessageChannelLinksRetentionDays({
          env: { [MESSAGE_CHANNEL_LINKS_RETENTION_ENV_VAR]: '45' },
        }),
      ).toBe(45)
      expect(
        readMessageChannelLinksRetentionDays({
          env: { [MESSAGE_CHANNEL_LINKS_RETENTION_ENV_VAR]: '0' },
        }),
      ).toBeNull()
    })

    it('falls back to default and warns once per variable without logging raw env values', () => {
      const warn = jest.fn()
      const logger = { warn }
      const rawBadValue = 'secret-not-a-number-xyz'

      expect(
        readChannelIngestDeadLettersRetentionDays({
          env: { [CHANNEL_INGEST_DEAD_LETTERS_RETENTION_ENV_VAR]: rawBadValue },
          logger,
        }),
      ).toBe(30)
      expect(
        readChannelIngestDeadLettersRetentionDays({
          env: { [CHANNEL_INGEST_DEAD_LETTERS_RETENTION_ENV_VAR]: '-5' },
          logger,
        }),
      ).toBe(30)
      expect(
        readMessageChannelLinksRetentionDays({
          env: { [MESSAGE_CHANNEL_LINKS_RETENTION_ENV_VAR]: '90.5' },
          logger,
        }),
      ).toBe(90)
      expect(
        readMessageChannelLinksRetentionDays({
          env: { [MESSAGE_CHANNEL_LINKS_RETENTION_ENV_VAR]: 'bad-again' },
          logger,
        }),
      ).toBe(90)

      expect(warn).toHaveBeenCalledTimes(2)
      const serializedCalls = JSON.stringify(warn.mock.calls)
      expect(serializedCalls).toContain(CHANNEL_INGEST_DEAD_LETTERS_RETENTION_ENV_VAR)
      expect(serializedCalls).toContain(MESSAGE_CHANNEL_LINKS_RETENTION_ENV_VAR)
      expect(serializedCalls).not.toContain(rawBadValue)
    })
  })

  describe('bounded batch SQL builders', () => {
    it('deletes channel_ingest_dead_letters older than cutoff and repeats the age predicate on outer DELETE', async () => {
      const execute = jest.fn().mockResolvedValue({ affectedRows: 12 })
      const cutoff = new Date('2026-11-14T00:00:00.000Z')

      const deleted = await deleteExpiredChannelIngestDeadLettersBatch(
        { execute } as unknown as EntityManager,
        { cutoff, batchSize: 500 },
      )

      expect(deleted).toBe(12)
      expect(execute).toHaveBeenCalledTimes(1)
      const [sql, params, mode] = execute.mock.calls[0] as [string, unknown[], string]
      expect(mode).toBe('run')
      expect(sql).toMatch(/delete from channel_ingest_dead_letters/i)
      expect(sql).toMatch(/select id from channel_ingest_dead_letters/i)
      expect(sql).toMatch(/limit \?/i)
      const agePredicates = sql.match(/created_at < \?/gi) ?? []
      expect(agePredicates).toHaveLength(2)
      expect(params).toEqual([cutoff, 500, cutoff])
    })

    it('clears only channel_payload on aged inbound or non-pending/queued outbound links and repeats the full predicate', async () => {
      const execute = jest.fn().mockResolvedValue({ affectedRows: 9 })
      const cutoff = new Date('2026-09-15T00:00:00.000Z')

      const cleared = await clearExpiredMessageChannelLinkPayloadsBatch(
        { execute } as unknown as EntityManager,
        { cutoff, batchSize: 250 },
      )

      expect(cleared).toBe(9)
      expect(execute).toHaveBeenCalledTimes(1)
      const [sql, params, mode] = execute.mock.calls[0] as [string, unknown[], string]
      expect(mode).toBe('run')
      expect(sql).toMatch(/update message_channel_links\s+set channel_payload = null/i)
      expect(sql).toMatch(/select id from message_channel_links/i)
      expect(sql).toMatch(/limit \?/i)
      expect(sql.match(/created_at < \?/gi) ?? []).toHaveLength(2)
      expect(sql.match(/channel_payload is not null/gi) ?? []).toHaveLength(2)
      expect(
        sql.match(/direction = 'inbound'/gi) ?? [],
      ).toHaveLength(2)
      expect(
        sql.match(/direction = 'outbound' and delivery_status not in \('pending', 'queued'\)/gi) ?? [],
      ).toHaveLength(2)
      expect(sql).not.toMatch(/channel_metadata/i)
      expect(sql).not.toMatch(/interactive_state/i)
      expect(sql).not.toMatch(/channel_content_type/i)
      expect(params).toEqual([cutoff, 250, cutoff])
    })
  })

  describe('pruneCommunicationChannelsOperationalData', () => {
    it('runs both table rules with 30d/90d defaults, 500-row batches, and logs summary without ids or payloads', async () => {
      const execute = jest
        .fn()
        .mockResolvedValueOnce({ affectedRows: 4 })
        .mockResolvedValueOnce({ affectedRows: 3 })
      const { em, transactional } = createMockEm(execute)
      const now = new Date('2026-12-14T03:00:00.000Z')
      const expectedDeadLettersCutoff = new Date(now.getTime() - 30 * DAY_MS)
      const expectedLinksCutoff = new Date(now.getTime() - 90 * DAY_MS)
      const info = jest.fn()
      const warn = jest.fn()
      const error = jest.fn()

      const result = await pruneCommunicationChannelsOperationalData({
        em,
        now,
        env: {},
        continuationQueue: null,
        logger: { info, warn, error },
      })

      expect(result.moduleId).toBe(COMMUNICATION_CHANNELS_MODULE_ID)
      expect(result.totalAffected).toBe(7)
      expect(result.errors).toEqual([])
      expect(result.hasMore).toBe(false)
      expect(result.continuationQueued).toBe(false)
      expect(transactional).toHaveBeenCalledTimes(2)
      expect(execute).toHaveBeenNthCalledWith(
        1,
        expect.stringContaining('delete from channel_ingest_dead_letters'),
        [expectedDeadLettersCutoff, DEFAULT_RETENTION_BATCH_SIZE, expectedDeadLettersCutoff],
        'run',
      )
      expect(execute).toHaveBeenNthCalledWith(
        2,
        expect.stringContaining('update message_channel_links'),
        [expectedLinksCutoff, DEFAULT_RETENTION_BATCH_SIZE, expectedLinksCutoff],
        'run',
      )
      expect(result.results).toEqual([
        expect.objectContaining({
          table: CHANNEL_INGEST_DEAD_LETTERS_TABLE,
          action: 'delete',
          windowDays: 30,
          affected: 4,
          disabled: false,
        }),
        expect.objectContaining({
          table: MESSAGE_CHANNEL_LINKS_TABLE,
          action: 'clear',
          windowDays: 90,
          affected: 3,
          disabled: false,
        }),
      ])
      expect(info).toHaveBeenCalledTimes(2)
    })

    it('honors 0 opt-off independently per table without opening transactions for disabled rules', async () => {
      const execute = jest.fn().mockResolvedValueOnce({ affectedRows: 2 })
      const { em, transactional } = createMockEm(execute)
      const now = new Date('2026-12-14T03:00:00.000Z')

      const result = await pruneCommunicationChannelsOperationalData({
        em,
        now,
        env: {
          [CHANNEL_INGEST_DEAD_LETTERS_RETENTION_ENV_VAR]: '0',
          [MESSAGE_CHANNEL_LINKS_RETENTION_ENV_VAR]: '90',
        },
        continuationQueue: null,
        logReport: false,
      })

      expect(transactional).toHaveBeenCalledTimes(1)
      expect(execute).toHaveBeenCalledTimes(1)
      expect(execute.mock.calls[0]?.[0]).toContain('update message_channel_links')
      expect(result.results[0]).toMatchObject({
        table: CHANNEL_INGEST_DEAD_LETTERS_TABLE,
        disabled: true,
        windowDays: null,
        affected: 0,
        batches: 0,
      })
      expect(result.results[1]).toMatchObject({
        table: MESSAGE_CHANNEL_LINKS_TABLE,
        disabled: false,
        windowDays: 90,
        affected: 2,
        batches: 1,
      })
    })

    it('stops on budget exhaustion and enqueues one coalesced continuation payload for communication_channels', async () => {
      let tick = 10_000
      const clock = () => tick
      const execute = jest.fn().mockImplementation(async () => {
        tick += 20_000
        return { affectedRows: 5 }
      })
      const { em } = createMockEm(execute)
      const enqueue = jest.fn(async (_payload: RetentionPrunePayload) => 'cont-job-1')

      const result = await pruneCommunicationChannelsOperationalData({
        em,
        now: new Date('2026-12-14T03:00:00.000Z'),
        batchSize: 5,
        budgetMs: 15_000,
        clock,
        env: {},
        continuationQueue: { enqueue },
        logReport: false,
      })

      expect(result.hasMore).toBe(true)
      expect(result.continuationQueued).toBe(true)
      expect(enqueue).toHaveBeenCalledTimes(1)
      expect(enqueue).toHaveBeenCalledWith(
        { module: COMMUNICATION_CHANNELS_MODULE_ID },
        { coalesce: { key: `${RETENTION_PRUNE_QUEUE}:${COMMUNICATION_CHANNELS_MODULE_ID}` } },
      )
    })

    it('isolates per-table failures so the second rule still runs', async () => {
      const execute = jest
        .fn()
        .mockRejectedValueOnce(new Error('dead letter table unavailable'))
        .mockResolvedValueOnce({ affectedRows: 6 })
      const { em } = createMockEm(execute)
      const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() }

      const result = await pruneCommunicationChannelsOperationalData({
        em,
        now: new Date('2026-12-14T03:00:00.000Z'),
        env: {},
        continuationQueue: null,
        logger,
        logReport: false,
      })

      expect(result.errors).toHaveLength(1)
      expect(result.errors[0]?.table).toBe(CHANNEL_INGEST_DEAD_LETTERS_TABLE)
      expect(result.results).toHaveLength(1)
      expect(result.results[0]).toMatchObject({
        table: MESSAGE_CHANNEL_LINKS_TABLE,
        affected: 6,
      })
    })
  })

  describe('registerCommunicationChannelsRetentionSchedule', () => {
    it('registers a daily UTC system cron schedule omitting isEnabled and forwards tx options', async () => {
      const register = jest.fn(async () => undefined)
      const container = {
        hasRegistration: (name: string) => name === 'schedulerService',
        resolve: <T = unknown>(name: string) => {
          if (name === 'schedulerService') return { register } as unknown as T
          throw new Error(`unexpected resolve(${name})`)
        },
      }
      const txOptions = {
        em: {} as EntityManager,
        afterCommit: jest.fn(),
      }

      const result = await registerCommunicationChannelsRetentionSchedule(container, txOptions)

      expect(result).toEqual({
        registered: true,
        scheduleId: stableScheduleUuid(COMMUNICATION_CHANNELS_RETENTION_SCHEDULE_KEY),
        key: COMMUNICATION_CHANNELS_RETENTION_SCHEDULE_KEY,
        queue: RETENTION_PRUNE_QUEUE,
      })
      expect(register).toHaveBeenCalledTimes(1)
      const [registration, forwardedTx] = register.mock.calls[0] as [
        Record<string, unknown>,
        unknown,
      ]
      expect(registration).toMatchObject({
        id: stableScheduleUuid(COMMUNICATION_CHANNELS_RETENTION_SCHEDULE_KEY),
        scopeType: 'system',
        scheduleType: 'cron',
        scheduleValue: '0 3 * * *',
        timezone: 'UTC',
        targetType: 'queue',
        targetQueue: RETENTION_PRUNE_QUEUE,
        targetPayload: { module: COMMUNICATION_CHANNELS_MODULE_ID },
        sourceType: 'module',
        sourceModule: COMMUNICATION_CHANNELS_MODULE_ID,
      })
      expect('isEnabled' in registration).toBe(false)
      expect(forwardedTx).toBe(txOptions)
    })

    it('returns scheduler_unavailable without resolving when schedulerService is absent', async () => {
      const resolve = jest.fn()
      const result = await registerCommunicationChannelsRetentionSchedule({
        hasRegistration: () => false,
        resolve,
      })

      expect(result).toEqual({
        registered: false,
        scheduleId: stableScheduleUuid(COMMUNICATION_CHANNELS_RETENTION_SCHEDULE_KEY),
        key: COMMUNICATION_CHANNELS_RETENTION_SCHEDULE_KEY,
        queue: RETENTION_PRUNE_QUEUE,
        reason: 'scheduler_unavailable',
      })
      expect(resolve).not.toHaveBeenCalled()
    })
  })
})
