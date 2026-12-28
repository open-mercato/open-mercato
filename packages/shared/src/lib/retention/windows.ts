import { createLogger, type Logger } from '../logger'

export const DAY_MS = 86_400_000
export const HOUR_MS = 3_600_000

/**
 * Keeps `now.getTime() - window * unitMs` safely inside JavaScript's Date range
 * (±8.64e15 ms) for any modern wall-clock timestamp.
 */
const MAX_RETENTION_OFFSET_MS = 8.6e15

const NON_NEGATIVE_INTEGER_PATTERN = /^\d+$/

/**
 * Process-wide deduplication store for invalid retention window env var warnings.
 * Lives on `globalThis` so duplicated module instances (dev HMR, standalone chunks)
 * still log each invalid variable name at most once per process.
 */
const GLOBAL_WARNED_VARS_KEY = Symbol.for('@open-mercato/shared.retentionInvalidEnvWarnings.v1')

const defaultLogger = createLogger('shared').child({ component: 'retention' })

export type RetentionEnv = Readonly<Record<string, string | undefined>>

export type RetentionWindowLogger = Pick<Logger, 'warn'>

export interface ReadRetentionWindowOptions {
  /** Override environment source (defaults to `process.env`). */
  env?: RetentionEnv
  /** Override logger for invalid-value warnings. */
  logger?: RetentionWindowLogger
}

function getWarnedVariableSet(): Set<string> {
  const globals = globalThis as unknown as Record<symbol, Set<string> | undefined>
  let existing = globals[GLOBAL_WARNED_VARS_KEY]
  if (!(existing instanceof Set)) {
    existing = new Set<string>()
    globals[GLOBAL_WARNED_VARS_KEY] = existing
  }
  return existing
}

function assertPositiveInteger(value: number, label: string, unitMs: number): void {
  if (!Number.isSafeInteger(value) || value <= 0 || value * unitMs > MAX_RETENTION_OFFSET_MS) {
    throw new Error(`[internal] Retention ${label} must be a positive safe integer`)
  }
}

function readRetentionIntegerWindow(
  name: string,
  defaultValue: number,
  unit: 'days' | 'hours',
  unitMs: number,
  options?: ReadRetentionWindowOptions,
): number | null {
  const varName = name.trim()
  if (!varName) {
    throw new Error('[internal] Retention environment variable name must be non-empty')
  }
  assertPositiveInteger(defaultValue, unit === 'days' ? 'defaultDays' : 'defaultHours', unitMs)

  const envSource = options?.env ?? (typeof process !== 'undefined' ? process.env : {})
  const raw = envSource[varName]
  if (raw === undefined) return defaultValue

  const trimmed = raw.trim()
  if (trimmed === '') return defaultValue

  if (NON_NEGATIVE_INTEGER_PATTERN.test(trimmed)) {
    const parsed = Number(trimmed)
    if (parsed === 0) return null
    if (Number.isSafeInteger(parsed) && parsed > 0 && parsed * unitMs <= MAX_RETENTION_OFFSET_MS) {
      return parsed
    }
  }

  const warned = getWarnedVariableSet()
  if (!warned.has(varName)) {
    warned.add(varName)
    const logger = options?.logger ?? defaultLogger
    // Log only the variable name and fallback default — never log the raw env value.
    logger.warn('Invalid retention window environment variable; using default', {
      envVar: varName,
      defaultValue,
      unit,
    })
  }

  return defaultValue
}

/**
 * Reads an operational retention window in days from an environment variable.
 *
 * - Unset or blank -> `defaultDays`
 * - `'0'` -> `null` (explicit opt-off: rule is disabled)
 * - Positive integer -> that integer
 * - Any other value -> falls back to `defaultDays` and logs the variable name
 *   at most once per process without logging its value.
 */
export function readRetentionDays(
  name: string,
  defaultDays: number,
  options?: ReadRetentionWindowOptions,
): number | null {
  return readRetentionIntegerWindow(name, defaultDays, 'days', DAY_MS, options)
}

/**
 * Reads an operational retention window in hours from an environment variable
 * (for example `QUEUE_FAILED_JOB_RETENTION_HOURS`).
 *
 * Follows the same unset / `0` opt-off / warn-once fallback semantics as
 * {@link readRetentionDays}.
 */
export function readRetentionHours(
  name: string,
  defaultHours: number,
  options?: ReadRetentionWindowOptions,
): number | null {
  return readRetentionIntegerWindow(name, defaultHours, 'hours', HOUR_MS, options)
}

/**
 * Computes the UTC cutoff timestamp `now - days * DAY_MS` without mutating `now`.
 */
export function computeRetentionCutoff(days: number, now: Date = new Date()): Date {
  assertPositiveInteger(days, 'days', DAY_MS)
  const timestamp = now.getTime()
  if (!Number.isFinite(timestamp)) {
    throw new Error('[internal] Retention reference date must be valid')
  }
  return new Date(timestamp - days * DAY_MS)
}

/**
 * Computes the UTC cutoff timestamp `now - hours * HOUR_MS` without mutating `now`.
 */
export function computeRetentionCutoffHours(hours: number, now: Date = new Date()): Date {
  assertPositiveInteger(hours, 'hours', HOUR_MS)
  const timestamp = now.getTime()
  if (!Number.isFinite(timestamp)) {
    throw new Error('[internal] Retention reference date must be valid')
  }
  return new Date(timestamp - hours * HOUR_MS)
}

/**
 * Test-only: clears the process-wide invalid-variable warning cache.
 */
export function resetRetentionWindowWarnings(): void {
  getWarnedVariableSet().clear()
}
