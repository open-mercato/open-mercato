import {
  computeRetentionCutoff,
  computeRetentionCutoffHours,
  DAY_MS,
  HOUR_MS,
  readRetentionDays,
  readRetentionHours,
  resetRetentionWindowWarnings,
} from '../windows'

describe('retention windows helpers', () => {
  beforeEach(() => {
    resetRetentionWindowWarnings()
  })

  afterEach(() => {
    resetRetentionWindowWarnings()
  })

  describe('readRetentionDays', () => {
    it('returns defaultDays when the environment variable is unset or blank', () => {
      const warn = jest.fn()

      expect(readRetentionDays('OM_AUTH_SESSIONS_RETENTION_DAYS', 1, { env: {}, logger: { warn } })).toBe(1)
      expect(readRetentionDays('OM_AUTH_SESSIONS_RETENTION_DAYS', 30, { env: { OM_AUTH_SESSIONS_RETENTION_DAYS: '' }, logger: { warn } })).toBe(30)
      expect(readRetentionDays('OM_AUTH_SESSIONS_RETENTION_DAYS', 90, { env: { OM_AUTH_SESSIONS_RETENTION_DAYS: '   ' }, logger: { warn } })).toBe(90)
      expect(warn).not.toHaveBeenCalled()
    })

    it('returns null without warning when explicitly disabled with 0', () => {
      const warn = jest.fn()

      expect(readRetentionDays('OM_AUTH_SESSIONS_RETENTION_DAYS', 30, { env: { OM_AUTH_SESSIONS_RETENTION_DAYS: '0' }, logger: { warn } })).toBeNull()
      expect(readRetentionDays('OM_AUTH_SESSIONS_RETENTION_DAYS', 30, { env: { OM_AUTH_SESSIONS_RETENTION_DAYS: ' 0 ' }, logger: { warn } })).toBeNull()
      expect(warn).not.toHaveBeenCalled()
    })

    it('parses positive integers with surrounding whitespace', () => {
      const warn = jest.fn()

      expect(readRetentionDays('OM_WEBHOOKS_WEBHOOK_DELIVERIES_RETENTION_DAYS', 30, {
        env: { OM_WEBHOOKS_WEBHOOK_DELIVERIES_RETENTION_DAYS: '14' },
        logger: { warn },
      })).toBe(14)
      expect(readRetentionDays('OM_WEBHOOKS_WEBHOOK_DELIVERIES_RETENTION_DAYS', 30, {
        env: { OM_WEBHOOKS_WEBHOOK_DELIVERIES_RETENTION_DAYS: ' 365 ' },
        logger: { warn },
      })).toBe(365)
      expect(warn).not.toHaveBeenCalled()
    })

    it.each([
      '-1',
      '-0',
      '+30',
      '12.5',
      '30d',
      '1e2',
      'NaN',
      'Infinity',
      'true',
      'secret-garbage-value',
      '99999999999999999999',
    ])('falls back to defaultDays for invalid value %j and logs the env var name once without the value', (rawValue) => {
      const warn = jest.fn()
      const envName = 'OM_TEST_GARBAGE_RETENTION_DAYS'

      expect(readRetentionDays(envName, 30, { env: { [envName]: rawValue }, logger: { warn } })).toBe(30)
      expect(readRetentionDays(envName, 30, { env: { [envName]: rawValue }, logger: { warn } })).toBe(30)

      expect(warn).toHaveBeenCalledTimes(1)
      const [message, fields] = warn.mock.calls[0]
      expect(fields).toEqual({
        envVar: envName,
        defaultValue: 30,
        unit: 'days',
      })
      const serialized = JSON.stringify({ message, fields })
      expect(serialized).not.toContain(rawValue)
    })

    it('tracks warn-once independently per environment variable name', () => {
      const warn = jest.fn()

      readRetentionDays('OM_FIRST_RETENTION_DAYS', 7, { env: { OM_FIRST_RETENTION_DAYS: 'bad' }, logger: { warn } })
      readRetentionDays('OM_SECOND_RETENTION_DAYS', 30, { env: { OM_SECOND_RETENTION_DAYS: 'bad' }, logger: { warn } })
      readRetentionDays('OM_FIRST_RETENTION_DAYS', 7, { env: { OM_FIRST_RETENTION_DAYS: 'still-bad' }, logger: { warn } })

      expect(warn).toHaveBeenCalledTimes(2)
      expect(warn.mock.calls[0][1]).toMatchObject({ envVar: 'OM_FIRST_RETENTION_DAYS' })
      expect(warn.mock.calls[1][1]).toMatchObject({ envVar: 'OM_SECOND_RETENTION_DAYS' })
    })

    it('throws an internal error for non-positive or non-integer defaultDays or empty name', () => {
      expect(() => readRetentionDays('', 30, { env: {} })).toThrow('[internal]')
      expect(() => readRetentionDays('OM_X_RETENTION_DAYS', 0, { env: {} })).toThrow('[internal]')
      expect(() => readRetentionDays('OM_X_RETENTION_DAYS', -5, { env: {} })).toThrow('[internal]')
      expect(() => readRetentionDays('OM_X_RETENTION_DAYS', 1.5, { env: {} })).toThrow('[internal]')
    })
  })

  describe('readRetentionHours', () => {
    it('handles unset, 0 opt-off, valid hours, and invalid fallback with warn-once', () => {
      const warn = jest.fn()
      const envName = 'QUEUE_FAILED_JOB_RETENTION_HOURS'

      expect(readRetentionHours(envName, 168, { env: {}, logger: { warn } })).toBe(168)
      expect(readRetentionHours(envName, 168, { env: { [envName]: '0' }, logger: { warn } })).toBeNull()
      expect(readRetentionHours(envName, 168, { env: { [envName]: '72' }, logger: { warn } })).toBe(72)
      expect(readRetentionHours(envName, 168, { env: { [envName]: '24h' }, logger: { warn } })).toBe(168)
      expect(readRetentionHours(envName, 168, { env: { [envName]: '24h' }, logger: { warn } })).toBe(168)

      expect(warn).toHaveBeenCalledTimes(1)
      expect(warn.mock.calls[0][1]).toEqual({
        envVar: envName,
        defaultValue: 168,
        unit: 'hours',
      })
      expect(JSON.stringify(warn.mock.calls[0])).not.toContain('24h')
    })
  })

  describe('cutoff helpers', () => {
    it('computes exact UTC cutoffs without mutating the reference date', () => {
      const now = new Date('2026-12-14T03:00:00.000Z')
      const originalTime = now.getTime()

      const dayCutoff = computeRetentionCutoff(30, now)
      expect(dayCutoff.getTime()).toBe(originalTime - 30 * DAY_MS)
      expect(now.getTime()).toBe(originalTime)

      const hourCutoff = computeRetentionCutoffHours(168, now)
      expect(hourCutoff.getTime()).toBe(originalTime - 168 * HOUR_MS)
      expect(now.getTime()).toBe(originalTime)
    })

    it('rejects invalid windows or invalid reference dates', () => {
      expect(() => computeRetentionCutoff(0)).toThrow('[internal]')
      expect(() => computeRetentionCutoff(-1)).toThrow('[internal]')
      expect(() => computeRetentionCutoff(7, new Date('invalid'))).toThrow('[internal]')
      expect(() => computeRetentionCutoffHours(0)).toThrow('[internal]')
      expect(() => computeRetentionCutoffHours(24, new Date('invalid'))).toThrow('[internal]')
    })
  })
})
