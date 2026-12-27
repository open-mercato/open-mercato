import { CronExpressionParser } from 'cron-parser'

<<<<<<< HEAD
const parseExpression = CronExpressionParser.parse.bind(CronExpressionParser)
=======
/**
 * Upper bounds checked before invoking `cron-parser` so oversized or
 * repeated-list cron expressions fail in O(1) time without blocking the event
 * loop or allocating large parser structures (#13917, GHSA-r9w7-75q6-r884).
 */
export const MAX_CRON_EXPRESSION_LENGTH = 256
export const MAX_CRON_FIELD_LENGTH = 180
export const MAX_CRON_FIELD_LIST_ITEMS = 60
export const MAX_TIMEZONE_LENGTH = 100

/**
 * Validate an IANA timezone identifier (or UTC) with bounded length.
 */
export function isValidTimezone(timezone: string): boolean {
  if (typeof timezone !== 'string') return false
  const trimmed = timezone.trim()
  if (trimmed.length === 0 || trimmed.length > MAX_TIMEZONE_LENGTH || trimmed !== timezone) {
    return false
  }
  try {
    Intl.DateTimeFormat(undefined, { timeZone: timezone })
    return true
  } catch {
    return false
  }
}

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
>>>>>>> 0789c404de (fix(automation): isolate organization data and preserve workflow and delivery state (#14401) (#14415))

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
  // Explicitly reject empty strings
  if (!cronExpression || cronExpression.trim() === '') {
    return {
      isValid: false,
      error: 'Cron expression cannot be empty',
    }
  }
<<<<<<< HEAD
  
=======
  if (!isValidTimezone(timezone)) {
    return {
      isValid: false,
      error: 'Invalid timezone',
    }
  }

>>>>>>> 0789c404de (fix(automation): isolate organization data and preserve workflow and delivery state (#14401) (#14415))
  try {
    const interval = parseExpression(cronExpression, {
      currentDate: currentDate || new Date(),
      tz: timezone,
    })
    
    const nextRun = interval.next().toDate()
<<<<<<< HEAD
    
=======
    if (Number.isNaN(nextRun.getTime())) {
      return {
        isValid: false,
        error: 'Cron expression produced an invalid next run date',
      }
    }

>>>>>>> 0789c404de (fix(automation): isolate organization data and preserve workflow and delivery state (#14401) (#14415))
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
  try {
    const interval = parseExpression(cronExpression, {
      currentDate: currentDate || new Date(),
      tz: timezone,
    })
    
    const occurrences: Date[] = []
    for (let i = 0; i < count; i++) {
      occurrences.push(interval.next().toDate())
    }
    
    return occurrences
  } catch (error) {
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
  if (!cronExpression || cronExpression.trim() === '') {
    return { ok: false, error: 'Cron expression cannot be empty' }
  }
  const count = Math.max(1, Math.min(options.count ?? 3, 10))
  try {
    const interval = parseExpression(cronExpression, {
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
 * and verifies that a real upcoming run date exists in the requested timezone.
 */
<<<<<<< HEAD
export function validateCron(cronExpression: string): boolean {
  // Explicitly reject empty strings
  if (!cronExpression || cronExpression.trim() === '') {
    return false
  }
  
  // Check for exactly 5 fields (standard cron format)
  // Split by whitespace and filter out empty strings
  const fields = cronExpression.trim().split(/\s+/).filter(f => f.length > 0)
  if (fields.length !== 5) {
    return false
  }
  
  try {
    parseExpression(cronExpression)
    return true
=======
export function validateCron(cronExpression: string, timezone: string = 'UTC'): boolean {
  const bounds = checkCronExpressionBounds(cronExpression, { requireFiveFields: true })
  if (bounds.error || !bounds.trimmed) {
    return false
  }
  if (!isValidTimezone(timezone)) {
    return false
  }

  try {
    const interval = CronExpressionParser.parse(bounds.trimmed, { tz: timezone })
    const nextRun = interval.next().toDate()
    return !Number.isNaN(nextRun.getTime())
>>>>>>> 0789c404de (fix(automation): isolate organization data and preserve workflow and delivery state (#14401) (#14415))
  } catch {
    return false
  }
}
