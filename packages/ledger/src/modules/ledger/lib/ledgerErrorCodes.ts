import type { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'

/**
 * Machine-readable codes of the posting and reversal errors a route maps to
 * its own response (`POST /api/ledger/journal-entries/:id/reverse`). Added
 * next to the existing localized `error` message, never instead of it: the
 * status and the message of every error stay as they were.
 */
export const LEDGER_ERROR_CODES = {
  journalEntryNotFound: 'journal_entry_not_found',
  cannotReverseReversal: 'cannot_reverse_reversal',
  journalEntryAlreadyReversed: 'journal_entry_already_reversed',
  reversalDateBeforeOriginal: 'reversal_date_before_original',
  noFiscalPeriod: 'no_fiscal_period',
  fiscalPeriodLocked: 'fiscal_period_locked',
} as const

export type LedgerErrorCode = (typeof LEDGER_ERROR_CODES)[keyof typeof LEDGER_ERROR_CODES]

/** Adds `code` to the error body and returns the same error, for `throw withErrorCode(conflict(...), ...)`. */
export function withErrorCode(error: CrudHttpError, code: LedgerErrorCode): CrudHttpError {
  error.body = { ...error.body, code }
  return error
}

/** The code of a ledger error body, or `null` when it carries none. */
export function ledgerErrorCodeOf(body: unknown): LedgerErrorCode | null {
  if (!body || typeof body !== 'object') return null
  const code = (body as { code?: unknown }).code
  const known = Object.values(LEDGER_ERROR_CODES) as string[]
  return typeof code === 'string' && known.includes(code) ? (code as LedgerErrorCode) : null
}
