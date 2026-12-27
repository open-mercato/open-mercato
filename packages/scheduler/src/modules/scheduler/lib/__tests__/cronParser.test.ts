import { describe, it, expect, jest } from '@jest/globals'
import { CronExpressionParser } from 'cron-parser'
import {
  MAX_CRON_EXPRESSION_LENGTH,
  MAX_CRON_FIELD_LENGTH,
  MAX_CRON_FIELD_LIST_ITEMS,
  parseCronExpression,
  getNextOccurrences,
  validateCron,
  validateCronExpression,
} from '../cronParser'

describe('cronParser', () => {
  describe('parseCronExpression', () => {
    it('should parse valid cron expression', () => {
      const result = parseCronExpression('0 0 * * *')
      
      expect(result.isValid).toBe(true)
      expect(result.nextRun).toBeInstanceOf(Date)
      expect(result.error).toBeUndefined()
    })

    it('should parse cron with custom timezone', () => {
      const result = parseCronExpression('0 12 * * *', 'America/New_York')
      
      expect(result.isValid).toBe(true)
      expect(result.nextRun).toBeInstanceOf(Date)
    })

    it('should use current date as base', () => {
      const baseDate = new Date('2025-01-27T00:00:00Z')
      const result = parseCronExpression('0 1 * * *', 'UTC', baseDate)
      
      expect(result.isValid).toBe(true)
      expect(result.nextRun).toBeInstanceOf(Date)
      
      // Should be at 1:00 AM on the same day or next day
      const nextRun = result.nextRun!
      expect(nextRun.getUTCHours()).toBe(1)
      expect(nextRun.getUTCMinutes()).toBe(0)
    })

    it('should handle invalid cron expression', () => {
      const result = parseCronExpression('invalid cron')
      
      expect(result.isValid).toBe(false)
      expect(result.nextRun).toBeUndefined()
      expect(result.error).toBeDefined()
      expect(typeof result.error).toBe('string')
    })

    it('should handle empty string', () => {
      const result = parseCronExpression('')
      
      expect(result.isValid).toBe(false)
      expect(result.error).toBeDefined()
    })

    it('should parse every minute', () => {
      const result = parseCronExpression('* * * * *')
      
      expect(result.isValid).toBe(true)
      expect(result.nextRun).toBeInstanceOf(Date)
    })

    it('should parse every 5 minutes', () => {
      const result = parseCronExpression('*/5 * * * *')
      
      expect(result.isValid).toBe(true)
      expect(result.nextRun).toBeInstanceOf(Date)
    })

    it('should parse daily at midnight', () => {
      const result = parseCronExpression('0 0 * * *')
      
      expect(result.isValid).toBe(true)
      expect(result.nextRun).toBeInstanceOf(Date)
      
      const nextRun = result.nextRun!
      expect(nextRun.getUTCHours()).toBe(0)
      expect(nextRun.getUTCMinutes()).toBe(0)
    })

    it('should parse weekdays at 9 AM', () => {
      const result = parseCronExpression('0 9 * * 1-5')
      
      expect(result.isValid).toBe(true)
      expect(result.nextRun).toBeInstanceOf(Date)
    })

    it('should parse first day of month', () => {
      const result = parseCronExpression('0 0 1 * *')
      
      expect(result.isValid).toBe(true)
      expect(result.nextRun).toBeInstanceOf(Date)
      
      const nextRun = result.nextRun!
      expect(nextRun.getUTCDate()).toBe(1)
    })

    it('should handle non-Error exceptions', () => {
      // This tests the fallback error message
      const result = parseCronExpression('999 999 999 999 999')
      
      expect(result.isValid).toBe(false)
      expect(result.error).toBeDefined()
    })
  })

  describe('getNextOccurrences', () => {
    it('should return multiple occurrences', () => {
      const occurrences = getNextOccurrences('0 * * * *', 3)
      
      expect(occurrences).toHaveLength(3)
      expect(occurrences[0]).toBeInstanceOf(Date)
      expect(occurrences[1]).toBeInstanceOf(Date)
      expect(occurrences[2]).toBeInstanceOf(Date)
    })

    it('should return occurrences in chronological order', () => {
      const occurrences = getNextOccurrences('0 * * * *', 3)
      
      expect(occurrences[0].getTime()).toBeLessThan(occurrences[1].getTime())
      expect(occurrences[1].getTime()).toBeLessThan(occurrences[2].getTime())
    })

    it('should respect timezone', () => {
      const occurrences = getNextOccurrences('0 12 * * *', 2, 'America/New_York')
      
      expect(occurrences).toHaveLength(2)
      expect(occurrences[0]).toBeInstanceOf(Date)
    })

    it('should use custom base date', () => {
      const baseDate = new Date('2025-01-27T00:00:00Z')
      const occurrences = getNextOccurrences('0 1 * * *', 2, 'UTC', baseDate)
      
      expect(occurrences).toHaveLength(2)
      
      // First occurrence should be at 1:00 AM
      expect(occurrences[0].getUTCHours()).toBe(1)
      
      // Second occurrence should be 24 hours later
      const diff = occurrences[1].getTime() - occurrences[0].getTime()
      expect(diff).toBe(24 * 60 * 60 * 1000)
    })

    it('should return empty array for invalid cron', () => {
      const occurrences = getNextOccurrences('invalid cron', 3)
      
      expect(occurrences).toEqual([])
    })

    it('should handle zero count', () => {
      const occurrences = getNextOccurrences('0 * * * *', 0)
      
      expect(occurrences).toHaveLength(0)
    })

    it('should handle large count', () => {
      const occurrences = getNextOccurrences('0 * * * *', 24)
      
      expect(occurrences).toHaveLength(24)
      
      // Should span 24 hours (hourly schedule)
      const diff = occurrences[23].getTime() - occurrences[0].getTime()
      expect(diff).toBe(23 * 60 * 60 * 1000)
    })

    it('should handle every minute schedule', () => {
      const occurrences = getNextOccurrences('* * * * *', 5)
      
      expect(occurrences).toHaveLength(5)
      
      // Each occurrence should be 1 minute apart
      for (let i = 1; i < occurrences.length; i++) {
        const diff = occurrences[i].getTime() - occurrences[i - 1].getTime()
        expect(diff).toBe(60 * 1000) // 1 minute in ms
      }
    })
  })

  describe('validateCron', () => {
    it('should return true for valid cron expressions', () => {
      expect(validateCron('0 0 * * *')).toBe(true)
      expect(validateCron('* * * * *')).toBe(true)
      expect(validateCron('*/5 * * * *')).toBe(true)
      expect(validateCron('0 9-17 * * 1-5')).toBe(true)
      expect(validateCron('0 0 1 * *')).toBe(true)
    })

    it('should return false for invalid cron expressions', () => {
      expect(validateCron('invalid')).toBe(false)
      expect(validateCron('')).toBe(false)
      expect(validateCron('999 999 999 999 999')).toBe(false)
      expect(validateCron('* * * *')).toBe(false) // Missing field
      expect(validateCron('0 0 * * * *')).toBe(false) // Too many fields (seconds not supported by default)
    })

    it('should handle special characters', () => {
      expect(validateCron('0 0 * * *')).toBe(true)
      expect(validateCron('0 0 1,15 * *')).toBe(true) // 1st and 15th
      expect(validateCron('0 0 * * 0,6')).toBe(true) // Weekend
      expect(validateCron('0 */4 * * *')).toBe(true) // Every 4 hours
    })

    it('should validate range expressions', () => {
      expect(validateCron('0 9-17 * * *')).toBe(true)
      expect(validateCron('0 0 1-7 * *')).toBe(true)
      expect(validateCron('0 0 * 1-6 *')).toBe(true)
      expect(validateCron('0 0 * * 1-5')).toBe(true)
    })

    it('should validate step expressions', () => {
      expect(validateCron('*/15 * * * *')).toBe(true)
      expect(validateCron('0 */2 * * *')).toBe(true)
      expect(validateCron('0 0 */3 * *')).toBe(true)
    })
  })

  describe('edge cases', () => {
    it('should handle leap year dates', () => {
      const baseDate = new Date('2024-02-28T00:00:00Z') // 2024 is a leap year
      const result = parseCronExpression('0 0 29 2 *', 'UTC', baseDate)
      
      expect(result.isValid).toBe(true)
      expect(result.nextRun).toBeInstanceOf(Date)
      expect(result.nextRun!.getUTCDate()).toBe(29)
      expect(result.nextRun!.getUTCMonth()).toBe(1) // February (0-indexed)
    })

    it('should handle end of month correctly', () => {
      const baseDate = new Date('2025-01-31T00:00:00Z')
      const result = parseCronExpression('0 0 31 * *', 'UTC', baseDate)
      
      expect(result.isValid).toBe(true)
      expect(result.nextRun).toBeInstanceOf(Date)
    })

    it('should handle year boundaries', () => {
      const baseDate = new Date('2025-12-31T23:00:00Z')
      const result = parseCronExpression('0 0 * * *', 'UTC', baseDate)
      
      expect(result.isValid).toBe(true)
      expect(result.nextRun).toBeInstanceOf(Date)
      
      // Next run should be on January 1st
      const nextRun = result.nextRun!
      expect(nextRun.getUTCMonth()).toBe(0) // January
      expect(nextRun.getUTCDate()).toBe(1)
    })
  })

  describe('validateCronExpression', () => {
    it('returns ok with three upcoming runs by default for a valid expression', () => {
      const result = validateCronExpression('0 7 * * 1')

      expect(result.ok).toBe(true)
      expect(result.error).toBeUndefined()
      expect(result.nextRuns).toHaveLength(3)
      for (const run of result.nextRuns!) {
        expect(run).toBeInstanceOf(Date)
      }
      expect(result.nextRuns![0].getTime()).toBeLessThan(result.nextRuns![1].getTime())
      expect(result.nextRuns![1].getTime()).toBeLessThan(result.nextRuns![2].getTime())
    })

    it('rejects shape-valid garbage that token-count regexes accept', () => {
      const result = validateCronExpression('foo bar baz qux quux')

      expect(result.ok).toBe(false)
      expect(result.nextRuns).toBeUndefined()
      expect(result.error).toBeTruthy()
    })

    it('rejects empty input', () => {
      expect(validateCronExpression('').ok).toBe(false)
      expect(validateCronExpression('   ').ok).toBe(false)
    })

    it('honors a custom count (clamped to 1..10)', () => {
      expect(validateCronExpression('*/5 * * * *', { count: 5 }).nextRuns).toHaveLength(5)
      expect(validateCronExpression('*/5 * * * *', { count: 0 }).nextRuns).toHaveLength(1)
      expect(validateCronExpression('*/5 * * * *', { count: 99 }).nextRuns).toHaveLength(10)
    })

    it('computes occurrences in the requested timezone from a fixed date', () => {
      const currentDate = new Date('2026-01-01T00:00:00Z')
      const result = validateCronExpression('0 12 * * *', { timezone: 'America/New_York', currentDate, count: 1 })

      expect(result.ok).toBe(true)
      // Noon in New York (EST, UTC-5) is 17:00 UTC.
      expect(result.nextRuns![0].toISOString()).toBe('2026-01-01T17:00:00.000Z')
    })

    it('accepts 6-field (seconds) expressions that cron-parser schedules', () => {
      const result = validateCronExpression('*/30 * * * * *', { count: 2 })

      expect(result.ok).toBe(true)
      expect(result.nextRuns).toHaveLength(2)
    })
  })

  describe('bounds and DoS hardening (#13917)', () => {
    it('rejects oversized expressions before invoking cron-parser', () => {
      const parseSpy = jest.spyOn(CronExpressionParser, 'parse')
      try {
        const tenKbRepeatedList = `${'*,'.repeat(5000)}* * * * *`
        const paddedWhitespace = `${' '.repeat(10_000)}0 0 * * *`
        const overMaxBoundary = `${' '.repeat(MAX_CRON_EXPRESSION_LENGTH - 8)}0 0 * * *`
        expect(overMaxBoundary.length).toBe(MAX_CRON_EXPRESSION_LENGTH + 1)

        for (const payload of [tenKbRepeatedList, paddedWhitespace, overMaxBoundary]) {
          expect(validateCron(payload)).toBe(false)

          const parsed = parseCronExpression(payload)
          expect(parsed.isValid).toBe(false)
          expect(parsed.error).toMatch(/maximum length/i)

          expect(getNextOccurrences(payload, 3)).toEqual([])

          const validated = validateCronExpression(payload)
          expect(validated.ok).toBe(false)
          expect(validated.error).toMatch(/maximum length/i)
        }

        expect(parseSpy).not.toHaveBeenCalled()
      } finally {
        parseSpy.mockRestore()
      }
    })

    it('rejects fields exceeding the per-field list-item limit before invoking cron-parser', () => {
      const parseSpy = jest.spyOn(CronExpressionParser, 'parse')
      try {
        const sixtyOneItems = `${'*,'.repeat(MAX_CRON_FIELD_LIST_ITEMS)}* * * * *`
        expect(sixtyOneItems.length).toBeLessThanOrEqual(MAX_CRON_EXPRESSION_LENGTH)

        expect(validateCron(sixtyOneItems)).toBe(false)

        const parsed = parseCronExpression(sixtyOneItems)
        expect(parsed.isValid).toBe(false)
        expect(parsed.error).toMatch(/list items/i)

        expect(getNextOccurrences(sixtyOneItems, 3)).toEqual([])

        const validated = validateCronExpression(sixtyOneItems)
        expect(validated.ok).toBe(false)
        expect(validated.error).toMatch(/list items/i)

        expect(parseSpy).not.toHaveBeenCalled()
      } finally {
        parseSpy.mockRestore()
      }
    })

    it('rejects a single field exceeding MAX_CRON_FIELD_LENGTH before invoking cron-parser', () => {
      const parseSpy = jest.spyOn(CronExpressionParser, 'parse')
      try {
        const overFieldLen = `${'1'.repeat(MAX_CRON_FIELD_LENGTH + 1)} * * * *`
        expect(overFieldLen.length).toBeLessThanOrEqual(MAX_CRON_EXPRESSION_LENGTH)

        expect(validateCron(overFieldLen)).toBe(false)
        expect(parseCronExpression(overFieldLen).isValid).toBe(false)
        expect(getNextOccurrences(overFieldLen, 2)).toEqual([])
        expect(validateCronExpression(overFieldLen).ok).toBe(false)

        expect(parseSpy).not.toHaveBeenCalled()
      } finally {
        parseSpy.mockRestore()
      }
    })

    it('rejects an 80 KB repeated-list payload in milliseconds without stalling the event loop', () => {
      const eightyKbPayload = `${'*,'.repeat(40_000)}* * * * *`
      const start = performance.now()
      expect(validateCron(eightyKbPayload)).toBe(false)
      expect(parseCronExpression(eightyKbPayload).isValid).toBe(false)
      expect(getNextOccurrences(eightyKbPayload, 3)).toEqual([])
      expect(validateCronExpression(eightyKbPayload).ok).toBe(false)
      const elapsedMs = performance.now() - start
      expect(elapsedMs).toBeLessThan(100)
    })

    it('still accepts legitimate complex cron expressions up to the documented bounds', () => {
      const allSixtyMinutes = `${Array.from({ length: 60 }, (_, i) => i).join(',')} * * * *`
      expect(allSixtyMinutes.length).toBeLessThanOrEqual(MAX_CRON_EXPRESSION_LENGTH)
      expect(validateCron(allSixtyMinutes)).toBe(true)
      expect(parseCronExpression(allSixtyMinutes).isValid).toBe(true)
      expect(getNextOccurrences(allSixtyMinutes, 2)).toHaveLength(2)
      expect(validateCronExpression(allSixtyMinutes, { count: 2 }).ok).toBe(true)

      const complexNamed = '0,15,30,45 0,2,4,6,8,10,12,14,16,18,20,22 1,15 JAN,APR,JUL,OCT MON-FRI'
      expect(validateCron(complexNamed)).toBe(true)
      expect(parseCronExpression(complexNamed).isValid).toBe(true)
      expect(validateCronExpression(complexNamed, { count: 2 }).ok).toBe(true)

      const exactMaxBoundary = `${' '.repeat(MAX_CRON_EXPRESSION_LENGTH - 9)}0 0 * * *`
      expect(exactMaxBoundary.length).toBe(MAX_CRON_EXPRESSION_LENGTH)
      expect(validateCron(exactMaxBoundary)).toBe(true)
      expect(parseCronExpression(exactMaxBoundary).isValid).toBe(true)

      expect(parseCronExpression('@daily').isValid).toBe(true)
      expect(validateCronExpression('@hourly', { count: 2 }).ok).toBe(true)
      expect(getNextOccurrences('@weekly', 2)).toHaveLength(2)
      expect(validateCron('@daily')).toBe(false)
    })
  })
})
