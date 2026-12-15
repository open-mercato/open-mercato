import {
  readRetentionHours,
  type ReadRetentionWindowOptions,
} from '@open-mercato/shared/lib/retention/windows'

/** Environment variable controlling failed queue job and quarantine retention window in hours. */
export const QUEUE_FAILED_JOB_RETENTION_HOURS_ENV = 'QUEUE_FAILED_JOB_RETENTION_HOURS'

/** Default retention window for failed queue jobs and local quarantine files (7 days). */
export const DEFAULT_FAILED_JOB_RETENTION_HOURS = 168

/** Maximum number of failed jobs retained by count policy in the async (BullMQ) strategy. */
export const FAILED_JOB_RETENTION_COUNT = 1000

/** Interval between background failed-job / quarantine retention sweeps (1 hour). */
export const FAILED_JOB_SWEEP_INTERVAL_MS = 60 * 60 * 1000

/** Default upper bound on candidates inspected in a single prune sweep. */
export const DEFAULT_FAILED_JOB_PRUNE_MAX_SCAN = 5000

/** Default wall-clock budget in ms for a single prune sweep. */
export const DEFAULT_FAILED_JOB_PRUNE_TIME_BUDGET_MS = 30_000

const OWNED_LOCAL_QUARANTINE_FILE_PATTERN = /^queue\.corrupted\.[A-Za-z0-9._-]+\.json$/

/**
 * Resolves `QUEUE_FAILED_JOB_RETENTION_HOURS` using the shared operational retention parser:
 * - Unset or blank -> `168` (7 days)
 * - `'0'` -> `null` (count-only / age pruning disabled)
 * - Positive integer -> that integer in hours
 * - Invalid value -> falls back to `168` and logs the variable name once without its raw value
 */
export function resolveFailedJobRetentionHours(options?: ReadRetentionWindowOptions): number | null {
  return readRetentionHours(
    QUEUE_FAILED_JOB_RETENTION_HOURS_ENV,
    DEFAULT_FAILED_JOB_RETENTION_HOURS,
    options,
  )
}

/**
 * Resolves the effective retention window for an explicit `pruneFailed` call,
 * allowing callers to override with a positive integer or `0` / `null` (disable),
 * or omit to read `QUEUE_FAILED_JOB_RETENTION_HOURS`.
 */
export function resolvePruneFailedRetentionHours(
  override?: number | null,
  options?: ReadRetentionWindowOptions,
): number | null {
  if (override === undefined) {
    return resolveFailedJobRetentionHours(options)
  }
  if (override === null || override === 0) {
    return null
  }
  if (!Number.isSafeInteger(override) || override < 0) {
    throw new Error('[internal] Failed-job retentionHours must be a non-negative safe integer or null')
  }
  return override
}

/**
 * Builds the BullMQ `removeOnFail` job option from the resolved retention window:
 * - `null` (`QUEUE_FAILED_JOB_RETENTION_HOURS=0`) -> count-only `1000`
 * - Positive hours -> `{ age: hours * 3600, count: 1000 }`
 */
export function buildRemoveOnFailOption(
  retentionHours: number | null,
): number | { age: number; count: number } {
  if (retentionHours === null) {
    return FAILED_JOB_RETENTION_COUNT
  }
  return {
    age: retentionHours * 3600,
    count: FAILED_JOB_RETENTION_COUNT,
  }
}

/**
 * Returns true only for quarantine backup filenames owned by the local queue strategy
 * (`queue.corrupted.<timestamp>.<uuid>.json` and matching `queue.corrupted.*.json` backups).
 * Rejects path separators, parent traversal (`..`), and non-quarantine queue files.
 */
export function isOwnedLocalQuarantineFileName(fileName: string): boolean {
  if (!fileName || fileName.includes('..') || fileName.includes('/') || fileName.includes('\\')) {
    return false
  }
  return OWNED_LOCAL_QUARANTINE_FILE_PATTERN.test(fileName)
}

/**
 * Normalizes a positive integer sweep bound (`maxScan`, `timeBudgetMs`), falling back when unset.
 */
export function normalizePositiveBound(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error('[internal] Retention sweep bound must be a positive number')
  }
  return Math.floor(value)
}
