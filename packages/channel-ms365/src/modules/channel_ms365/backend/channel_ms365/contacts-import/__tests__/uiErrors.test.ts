import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { ContactsImportApiError } from '../api'
import { guardBlockMessage, isUnexpectedUiError, reportContactsImportUiError } from '../uiErrors'

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({ reportTelemetryError: jest.fn() }))

describe('contacts import UI error helpers', () => {
  beforeEach(() => { jest.mocked(reportTelemetryError).mockClear() })

  it('reads the message of a mutation-guard block but not of other errors', () => {
    expect(guardBlockMessage(new Error('Blocked by the record lock'))).toBe('Blocked by the record lock')
    expect(guardBlockMessage(new Error('[internal] boom'))).toBeNull()
    expect(guardBlockMessage(new Error('  '))).toBeNull()
    expect(guardBlockMessage(new TypeError('Failed to fetch'))).toBeNull()
    expect(guardBlockMessage(new ContactsImportApiError(409, { error: 'conflict' }))).toBeNull()
    expect(guardBlockMessage('nope')).toBeNull()
  })

  it('treats network failures and server errors as unexpected, and API 4xx, guard blocks and aborts as expected', () => {
    expect(isUnexpectedUiError(new TypeError('Failed to fetch'))).toBe(true)
    expect(isUnexpectedUiError(new ContactsImportApiError(500, null))).toBe(true)
    expect(isUnexpectedUiError(new ContactsImportApiError(500, { error: 'Internal server error' }))).toBe(true)
    expect(isUnexpectedUiError(new ContactsImportApiError(502, { code: 'something_new' }))).toBe(true)
    expect(isUnexpectedUiError(new ContactsImportApiError(409, { code: 'import_in_progress' }))).toBe(false)
    expect(isUnexpectedUiError(new ContactsImportApiError(429, { code: 'rate_limited' }))).toBe(false)
    expect(isUnexpectedUiError(new Error('Blocked by the record lock'))).toBe(false)
    expect(isUnexpectedUiError(new DOMException('aborted', 'AbortError'))).toBe(false)
  })

  it('treats a successful response without a usable body as unexpected', () => {
    expect(isUnexpectedUiError(new ContactsImportApiError(200, null))).toBe(true)
    expect(isUnexpectedUiError(new ContactsImportApiError(204, null))).toBe(true)
    expect(isUnexpectedUiError(new ContactsImportApiError(200, { code: 'rate_limited' }))).toBe(true)

    const failure = new ContactsImportApiError(200, null)
    reportContactsImportUiError(failure, 'status_load')
    expect(reportTelemetryError).toHaveBeenCalledWith(failure, {
      module: 'channel_ms365',
      code: 'channel_ms365.contacts_import_ui_failed',
      attributes: { operation: 'status_load' },
    })
  })

  it('treats server errors with a known contacts import code as expected', () => {
    expect(isUnexpectedUiError(new ContactsImportApiError(503, { code: 'provider_unavailable' }))).toBe(false)
    expect(isUnexpectedUiError(new ContactsImportApiError(503, { code: 'progress_unavailable' }))).toBe(false)
    expect(isUnexpectedUiError(new ContactsImportApiError(503, { code: 'enqueue_failed' }))).toBe(false)

    reportContactsImportUiError(new ContactsImportApiError(503, { code: 'enqueue_failed' }), 'import_start')
    expect(reportTelemetryError).not.toHaveBeenCalled()
  })

  it('reports only unexpected errors under the contacts import UI code', () => {
    const failure = new ContactsImportApiError(502, null)
    reportContactsImportUiError(failure, 'contacts_load')
    reportContactsImportUiError(new ContactsImportApiError(400, { code: 'validation_failed' }), 'import_start')

    expect(reportTelemetryError).toHaveBeenCalledTimes(1)
    expect(reportTelemetryError).toHaveBeenCalledWith(failure, {
      module: 'channel_ms365',
      code: 'channel_ms365.contacts_import_ui_failed',
      attributes: { operation: 'contacts_load' },
    })
  })
})
