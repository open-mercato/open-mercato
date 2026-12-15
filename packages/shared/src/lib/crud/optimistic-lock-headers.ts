/**
 * Wire constants for the OSS opt-in optimistic-locking guard.
 *
 * The header name follows the project's extension-header convention
 * (`x-om-ext-<moduleId>-<key>`, see `umes/extension-headers.ts`). The
 * module id used by env opt-in is `optimistic_lock` (snake_case), but
 * the HTTP header itself uses dash-separated `optimistic-lock` because
 * many HTTP intermediaries (nginx, some fetch implementations) strip
 * underscored header names — see RFC 7230 §3.2.6.
 *
 * Spec: .ai/specs/implemented/2026-05-25-oss-optimistic-locking.md §3.2
 */
export const OPTIMISTIC_LOCK_MODULE_ID = 'optimistic_lock'

export const OPTIMISTIC_LOCK_HEADER_NAME = 'x-om-ext-optimistic-lock-expected-updated-at'

export const OPTIMISTIC_LOCK_RESPONSE_HEADER_NAME = 'x-om-optimistic-lock-updated-at'

export const OPTIMISTIC_LOCK_CONFLICT_CODE = 'optimistic_lock_conflict'

/**
 * The enterprise `record_locks` 409 conflict code. Defined alongside the OSS
 * wire constants so shared server helpers and client UI helpers share one
 * source of truth without importing from `@open-mercato/enterprise`.
 */
export const RECORD_LOCK_CONFLICT_CODE = 'record_lock_conflict' as const

export const OPTIMISTIC_LOCK_CONFLICT_ERROR = 'record_modified'

export const OPTIMISTIC_LOCK_ENV_VAR = 'OM_OPTIMISTIC_LOCK'

export const OPTIMISTIC_LOCK_DEFAULT_PRIORITY = 50

/**
 * Reserved "version zero": the expected version a page sends for a record that
 * is created by its first save (settings, preferences, overrides) while no row
 * exists yet. No real row carries this `updated_at`, so once another admin has
 * created the row, a stale first save fails the version check (409) instead of
 * silently overwriting it. Servers that see this token against a missing row
 * treat it as "expected absent" and create the row.
 *
 * Spec: .ai/specs/2026-12-05-optimistic-lock-not-yet-saved-version.md
 */
export const OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION = '1970-01-01T00:00:00.000Z'

/**
 * `true` only when `expected` normalizes to {@link OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION}
 * (any equivalent ISO spelling of the epoch, or a `Date` at epoch).
 */
export function isNotYetSavedVersion(expected: string | Date | null | undefined): boolean {
  if (expected == null) return false
  const ms = expected instanceof Date ? expected.getTime() : Date.parse(String(expected).trim())
  if (!Number.isFinite(ms)) return false
  return new Date(ms).toISOString() === OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION
}

export type OptimisticLockConflictBody = {
  error: typeof OPTIMISTIC_LOCK_CONFLICT_ERROR
  code: typeof OPTIMISTIC_LOCK_CONFLICT_CODE
  currentUpdatedAt: string
  expectedUpdatedAt: string
}
