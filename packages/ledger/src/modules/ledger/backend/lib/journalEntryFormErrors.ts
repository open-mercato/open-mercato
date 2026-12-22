import type { JournalEntryFormHeader } from './journalEntryForm'
import { readIdempotencyErrorCode, type IdempotencyErrorCode, type LedgerIdempotentIntent } from './idempotencyKey'

export const MANUAL_ENTRY_INTENT: LedgerIdempotentIntent = 'ledger.journal_entries.post'

type Translate = (key: string, fallback?: string, params?: Record<string, string | number>) => string

export type ManualEntryErrors = {
  header: Partial<Record<keyof JournalEntryFormHeader, string>>
  lines: Record<string, string[]>
  form: string | null
}

export const NO_MANUAL_ENTRY_ERRORS: ManualEntryErrors = { header: {}, lines: {}, form: null }

const HEADER_FIELDS: ReadonlyArray<keyof JournalEntryFormHeader> = [
  'operationDate',
  'documentDate',
  'documentType',
  'documentNumber',
  'description',
]

type Detail = { path: Array<string | number>; message: string }

function readDetails(body: unknown): Detail[] {
  const details = body && typeof body === 'object' ? (body as { details?: unknown }).details : null
  if (!Array.isArray(details)) return []
  return details.flatMap((item) => {
    if (!item || typeof item !== 'object') return []
    const { path, message } = item as { path?: unknown; message?: unknown }
    if (!Array.isArray(path) || typeof message !== 'string' || !message) return []
    const segments = path.filter((segment): segment is string | number => typeof segment === 'string' || typeof segment === 'number')
    return [{ path: segments, message }]
  })
}

function readErrorText(body: unknown): string | null {
  const error = body && typeof body === 'object' ? (body as { error?: unknown }).error : null
  return typeof error === 'string' && error.trim() ? error : null
}

export function manualEntryIdempotencyMessage(code: IdempotencyErrorCode, t: Translate): string {
  switch (code) {
    case 'idempotency_outcome_unknown':
      return t('ledger.journal_entries.create.idempotency.outcomeUnknown', 'The previous attempt is still being processed. Try again in a moment; it will not post the entry twice.')
    case 'idempotency_key_expired':
    case 'idempotency_key_unverifiable':
      return t('ledger.journal_entries.create.idempotency.unverifiable', 'The previous attempt could not be confirmed. Check the journal entries list before posting again.')
    case 'idempotency_key_mismatch':
      return t('ledger.journal_entries.create.idempotency.mismatch', 'The entry changed since the previous attempt. Post it again.')
    case 'idempotency_key_required':
    case 'idempotency_key_invalid':
    default:
      return t('ledger.journal_entries.create.idempotency.failed', 'The entry could not be sent safely. Reload the page and try again.')
  }
}

export function mapManualEntryErrors(status: number, body: unknown, sentLineKeys: readonly string[], t: Translate): ManualEntryErrors {
  const result: ManualEntryErrors = { header: {}, lines: {}, form: null }
  const idempotencyCode = readIdempotencyErrorCode(body)
  if (idempotencyCode) {
    result.form = manualEntryIdempotencyMessage(idempotencyCode, t)
    return result
  }
  if (status === 403) {
    result.form = t('ledger.journal_entries.create.error.forbidden', 'You do not have permission to post journal entries.')
    return result
  }
  const formMessages: string[] = []
  if (status === 400) {
    for (const detail of readDetails(body)) {
      const [first, second] = detail.path
      if (typeof first === 'string' && (HEADER_FIELDS as readonly string[]).includes(first)) {
        const field = first as keyof JournalEntryFormHeader
        if (!result.header[field]) result.header[field] = detail.message
        continue
      }
      if (first === 'lines' && typeof second === 'number' && sentLineKeys[second]) {
        const key = sentLineKeys[second]
        const messages = result.lines[key] ?? []
        if (!messages.includes(detail.message)) messages.push(detail.message)
        result.lines[key] = messages
        continue
      }
      if (!formMessages.includes(detail.message)) formMessages.push(detail.message)
    }
  }
  const hasFieldErrors = Object.keys(result.header).length > 0 || Object.keys(result.lines).length > 0
  if (formMessages.length) {
    result.form = formMessages.join(' ')
  } else if (!hasFieldErrors) {
    result.form = readErrorText(body) ?? t('ledger.journal_entries.create.error.generic', 'The journal entry could not be posted. Try again.')
  }
  return result
}

export function calendarDateToDate(value: string): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
  if (!match) return null
  const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]))
  return Number.isNaN(date.getTime()) ? null : date
}

export function dateToCalendarDate(value: Date | null): string {
  if (!value || Number.isNaN(value.getTime())) return ''
  const pad = (part: number) => String(part).padStart(2, '0')
  return `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}`
}
