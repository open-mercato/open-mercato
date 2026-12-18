import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { isUniqueViolation } from '@open-mercato/shared/lib/db/pg-errors'
import { OPTIMISTIC_LOCK_CONFLICT_CODE, OPTIMISTIC_LOCK_CONFLICT_ERROR } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'

/**
 * Runs a check-then-insert write and maps the unique-index violation raised when a concurrent request
 * inserted the same natural key first to `toError` (a 409), instead of surfacing a raw driver error as 500.
 */
export async function withUniqueViolationAs<T>(
  operation: () => Promise<T>,
  toError: () => Promise<CrudHttpError> | CrudHttpError,
): Promise<T> {
  try {
    return await operation()
  } catch (error) {
    if (isUniqueViolation(error)) throw await toError()
    throw error
  }
}

/** The standard optimistic-lock 409 for a create that lost a race against a concurrent create of the same key. */
export function concurrentCreateConflict(): CrudHttpError {
  return new CrudHttpError(409, { error: OPTIMISTIC_LOCK_CONFLICT_ERROR, code: OPTIMISTIC_LOCK_CONFLICT_CODE })
}
