import {
  calendarDateToDate,
  dateToCalendarDate,
  manualEntryIdempotencyMessage,
  mapManualEntryErrors,
} from '../journalEntryFormErrors'
import { IDEMPOTENCY_ERROR_CODES } from '../idempotencyKey'

const t = (key: string, fallback?: string) => `${key}|${fallback ?? ''}`

describe('mapManualEntryErrors', () => {
  it('puts header details next to their fields and line details on the sent line', () => {
    const errors = mapManualEntryErrors(
      400,
      {
        error: 'Invalid entry',
        details: [
          { path: ['description'], message: 'Enter a description' },
          { path: ['lines', 1, 'debit'], message: 'Too large' },
          { path: ['lines', 1, 'credit'], message: 'Too large' },
        ],
      },
      ['k1', 'k3'],
      t,
    )
    expect(errors.header).toEqual({ description: 'Enter a description' })
    expect(errors.lines).toEqual({ k3: ['Too large'] })
    expect(errors.form).toBeNull()
  })

  it('shows the balance refusal at path lines as one form message', () => {
    const errors = mapManualEntryErrors(
      400,
      { error: 'Invalid entry', details: [{ path: ['lines'], message: 'Debits must equal credits' }] },
      ['k1', 'k2'],
      t,
    )
    expect(errors.form).toBe('Debits must equal credits')
    expect(errors.lines).toEqual({})
  })

  it('falls back to the form message for a line index the form did not send', () => {
    const errors = mapManualEntryErrors(400, { details: [{ path: ['lines', 5, 'accountId'], message: 'Unknown' }] }, ['k1'], t)
    expect(errors.form).toBe('Unknown')
  })

  it('shows the server text of a 422 refusal', () => {
    const errors = mapManualEntryErrors(422, { error: 'The fiscal period is locked' }, ['k1', 'k2'], t)
    expect(errors).toEqual({ header: {}, lines: {}, form: 'The fiscal period is locked' })
  })

  it('maps 403 to the permission message', () => {
    expect(mapManualEntryErrors(403, { error: 'Forbidden' }, [], t).form).toMatch(/^ledger\.journal_entries\.create\.error\.forbidden\|/)
  })

  it('maps every idempotency code to an entry-specific message, not the chart-of-accounts one', () => {
    for (const code of IDEMPOTENCY_ERROR_CODES) {
      const errors = mapManualEntryErrors(409, { error: code }, [], t)
      expect(errors.form).toBe(manualEntryIdempotencyMessage(code, t))
      expect(errors.form).toMatch(/^ledger\.journal_entries\.create\.idempotency\./)
    }
  })

  it('uses the generic message when the body has nothing readable', () => {
    expect(mapManualEntryErrors(500, null, [], t).form).toMatch(/^ledger\.journal_entries\.create\.error\.generic\|/)
  })
})

describe('calendar dates', () => {
  it('round-trips a calendar date without a time-zone shift', () => {
    expect(dateToCalendarDate(calendarDateToDate('2026-12-31'))).toBe('2026-12-31')
    expect(dateToCalendarDate(calendarDateToDate('2026-01-01'))).toBe('2026-01-01')
  })

  it('treats empty and malformed values as no date', () => {
    expect(calendarDateToDate('')).toBeNull()
    expect(calendarDateToDate('31.12.2026')).toBeNull()
    expect(dateToCalendarDate(null)).toBe('')
  })
})
