import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { hasErrorLabel } from './labels'

export const CONTACTS_IMPORT_UI_ERROR_CODE = 'channel_ms365.contacts_import_ui_failed'

export type ContactsImportUiOperation =
  | 'status_load'
  | 'contacts_load'
  | 'import_refresh'
  | 'import_restore'
  | 'import_start'
  | 'import_cancel'
  | 'organization_lookup'
  | 'summary_load'

export function guardBlockMessage(error: unknown): string | null {
  if (!(error instanceof Error) || error.constructor !== Error) return null
  const message = error.message.trim()
  if (!message || message.startsWith('[internal]')) return null
  return message
}

function isAbortError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'name' in error && error.name === 'AbortError'
}

function errorStatus(error: unknown): number | null {
  if (typeof error !== 'object' || error === null || !('status' in error)) return null
  return typeof error.status === 'number' ? error.status : null
}

function errorCode(error: unknown): string | null {
  if (typeof error !== 'object' || error === null || !('code' in error)) return null
  return typeof error.code === 'string' ? error.code : null
}

export function isUnexpectedUiError(error: unknown): boolean {
  if (isAbortError(error) || guardBlockMessage(error) !== null) return false
  const status = errorStatus(error)
  if (status !== null && status < 400) return true
  if (hasErrorLabel(errorCode(error))) return false
  return status === null || status >= 500
}

export function reportContactsImportUiError(error: unknown, operation: ContactsImportUiOperation): void {
  if (!isUnexpectedUiError(error)) return
  reportTelemetryError(error, {
    module: 'channel_ms365',
    code: CONTACTS_IMPORT_UI_ERROR_CODE,
    attributes: { operation },
  })
}
