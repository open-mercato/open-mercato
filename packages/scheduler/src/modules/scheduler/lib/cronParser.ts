import { CronExpressionParser } from 'cron-parser'

/**
 * Upper bounds checked before invoking `cron-parser` so oversized or
 * repeated-list cron expressions fail in O(1) time without blocking the event
 * loop or allocating large parser structures (#13917, GHSA-r9w7-75q6-r884).
 */
export const MAX_CRON_EXPRESSION_LENGTH = 256
export const MAX_CRON_FIELD_LENGTH = 180
export const MAX_CRON_FIELD_LIST_ITEMS = 60

interface CronBoundsCheckResult {
  error?: string
  trimmed?: string
}

function checkCronExpressionBounds(
  cronExpression: string,
  options: { requireFiveFields: boolean }
): CronBoundsCheckResult {
  if (typeof cronExpression !== 'string') {
    return { error: 'Cron expression cannot be empty' }
  }

  // Enforce raw length BEFORE trim/split so multi-megabyte whitespace or
  // repeated-list payloads are rejected in O(1) time and memory.
  if (cronExpression.length > MAX_CRON_EXPRESSION_LENGTH) {
    return {
      error: `Cron expression exceeds maximum length of ${MAX_CRON_EXPRESSION_LENGTH} characters`,
    }
  }

  const trimmed = cronExpression.trim()
  if (trimmed.length === 0) {
    return { error: 'Cron expression cannot be empty' }
  }

  const fields = trimmed.split(/\s+/)
  if (options.requireFiveFields) {
    if (fields.length !== 5) {
      return { error: 'Cron expression must have exactly 5 fields' }
    }
  } else {
    const isPreset = fields.length === 1 && fields[0].startsWith('@')
    if (!isPreset && fields.length !== 5 && fields.length !== 6) {
      return { error: 'Cron expression must have 5 or 6 fields' }
    }
  }

  for (const field of fields) {
    if (field.length > MAX_CRON_FIELD_LENGTH) {
      return {
        error: `Cron expression field exceeds maximum length of ${MAX_CRON_FIELD_LENGTH} characters`,
      }
    }
    if (field.split(',').length > MAX_CRON_FIELD_LIST_ITEMS) {
      return {
        error: `Cron expression field exceeds maximum of ${MAX_CRON_FIELD_LIST_ITEMS} list items`,
      }
    }
  }

  return { trimmed }
}

export interface CronParseResult {
  isValid: boolean
  nextRun?: Date
  error?: string
}

/**
 * Parse and validate a cron expression
 */
export function parseCronExpression(
  cronExpression: string,
  timezone: string = 'UTC',
  currentDate?: Date
): CronParseResult {
  const bounds = checkCronExpressionBounds(cronExpression, { requireFiveFields: false })
  if (bounds.error || !bounds.trimmed) {
    return {
      isValid: false,
      error: bounds.error ?? 'Cron expression cannot be empty',
    }
  }

  try {
    const interval = CronExpressionParser.parse(bounds.trimmed, {
      currentDate: currentDate || new Date(),
      tz: timezone,
    })

    const nextRun = interval.next().toDate()

    return {
      isValid: true,
      nextRun,
    }
  } catch (error) {
    return {
      isValid: false,
      error: error instanceof Error ? error.message : 'Invalid cron expression',
    }
  }
}

/**
 * Get the next N occurrences of a cron expression
 */
export function getNextOccurrences(
  cronExpression: string,
  count: number,
  timezone: string = 'UTC',
  currentDate?: Date
): Date[] {
  const bounds = checkCronExpressionBounds(cronExpression, { requireFiveFields: false })
  if (bounds.error || !bounds.trimmed) {
    return []
  }

  try {
    const interval = CronExpressionParser.parse(bounds.trimmed, {
      currentDate: currentDate || new Date(),
      tz: timezone,
    })

    const occurrences: Date[] = []
    for (let i = 0; i < count; i++) {
      occurrences.push(interval.next().toDate())
    }

    return occurrences
  } catch {
    return []
  }
}

export interface CronValidationResult {
  ok: boolean
  nextRuns?: Date[]
  error?: string
}

/**
 * Semantic cron validation with upcoming occurrences — the one-call helper for
 * form previews and server-side validators. Accepts anything cron-parser can
 * schedule (standard 5-field and 6-field-with-seconds expressions); a shape
 * that merely LOOKS like cron (`foo bar baz qux quux`) fails here even though
 * it passes token-count regexes.
 */
export function validateCronExpression(
  cronExpression: string,
  options: { count?: number; timezone?: string; currentDate?: Date } = {}
): CronValidationResult {
  const bounds = checkCronExpressionBounds(cronExpression, { requireFiveFields: false })
  if (bounds.error || !bounds.trimmed) {
    return { ok: false, error: bounds.error ?? 'Cron expression cannot be empty' }
  }
  const count = Math.max(1, Math.min(options.count ?? 3, 10))
  try {
    const interval = CronExpressionParser.parse(bounds.trimmed, {
      currentDate: options.currentDate || new Date(),
      tz: options.timezone ?? 'UTC',
    })
    const nextRuns: Date[] = []
    for (let i = 0; i < count; i++) {
      nextRuns.push(interval.next().toDate())
    }
    return { ok: true, nextRuns }
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : 'Invalid cron expression',
    }
  }
}

/**
 * Validate a cron expression
 * Only supports standard 5-field cron format (minute hour day month weekday)
 */
export function validateCron(cronExpression: string): boolean {
  const bounds = checkCronExpressionBounds(cronExpression, { requireFiveFields: true })
  if (bounds.error || !bounds.trimmed) {
    return false
  }

  try {
    CronExpressionParser.parse(bounds.trimmed)
    return true
  } catch {
    return false
  }
}
