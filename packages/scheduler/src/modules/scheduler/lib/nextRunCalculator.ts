import { isValidTimezone, parseCronExpression } from './cronParser.js'
import { calculateNextRunFromInterval, validateInterval } from './intervalParser.js'

/**
 * Calculate the next run time for a schedule
 */
export function calculateNextRun(
  scheduleType: 'cron' | 'interval',
  scheduleValue: string,
  timezone: string = 'UTC',
  fromDate?: Date
): Date | null {
  const baseDate = fromDate || new Date()
  if (Number.isNaN(baseDate.getTime())) {
    return null
  }
  
  if (scheduleType === 'cron') {
    const result = parseCronExpression(scheduleValue, timezone, baseDate)
    if (!result.isValid || !result.nextRun || Number.isNaN(result.nextRun.getTime())) {
      return null
    }
    return result.nextRun
  }
  
  if (scheduleType === 'interval') {
    try {
      const next = calculateNextRunFromInterval(scheduleValue, baseDate)
      return Number.isNaN(next.getTime()) ? null : next
    } catch {
      return null
    }
  }
  
  return null
}

export function calculateNextRunForWrite(
  scheduleType: 'cron' | 'interval',
  scheduleValue: string,
  timezone: string = 'UTC',
  fromDate?: Date,
): Date | null {
  if (!isValidTimezone(timezone)) {
    return null
  }
  if (scheduleType === 'interval' && !validateInterval(scheduleValue)) {
    return null
  }

  return calculateNextRun(scheduleType, scheduleValue, timezone, fromDate)
}

/**
 * Recalculate next run for a schedule after execution
 */
export function recalculateNextRun(
  scheduleType: 'cron' | 'interval',
  scheduleValue: string,
  timezone: string = 'UTC'
): Date | null {
  // Always calculate from current time (not from last run)
  // This prevents drift and missed executions
  return calculateNextRun(scheduleType, scheduleValue, timezone, new Date())
}
