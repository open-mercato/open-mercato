import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'

const CONTACTS_IMPORT_ERROR_FALLBACKS: Record<string, string> = {
  channel_not_connected: 'Your Microsoft 365 mailbox is not connected.',
  channel_without_organization:
    'Your mailbox was connected without an organization. Remove it under Profile > Communication channels and connect it again with an organization selected.',
  channel_in_other_organization: 'Your mailbox is connected in another organization. Switch to it to import contacts.',
  contacts_import_disabled: 'Contacts import is turned off for this organization.',
  reauth_required: 'Reconnect your Microsoft 365 mailbox.',
  contacts_scope_missing: 'Reconnect Microsoft 365 and grant access to your contacts.',
  provider_unavailable: 'Microsoft 365 is not responding. Try again in a moment.',
  permission_revoked: 'Your permissions changed, so the import was stopped.',
  channel_changed: 'Your Microsoft 365 mailbox changed after the import started, so it was stopped. Start it again.',
  crm_unavailable: 'The CRM is not available.',
  abandoned: 'The import stopped responding and was abandoned. Contacts imported before that are kept.',
  enqueue_failed: 'The import could not be queued. Try again.',
  progress_unavailable: 'The import could not be started because progress tracking is unavailable.',
  internal_error: 'The import stopped because of an internal error. Contacts imported before that are kept.',
  unknown: 'Something went wrong. Try again.',
}

export function contactsImportErrorFallback(code: string): string {
  return CONTACTS_IMPORT_ERROR_FALLBACKS[code] ?? CONTACTS_IMPORT_ERROR_FALLBACKS.unknown
}

export async function translateContactsImportError(code: string): Promise<string> {
  const fallback = contactsImportErrorFallback(code)
  try {
    const { translate } = await resolveTranslations()
    return translate(`channel_ms365.contactsImport.errors.${code}`, fallback)
  } catch (error) {
    getTelemetryRuntime()?.reportError(error, {
      module: 'channel_ms365',
      code: 'channel_ms365.contacts_import_translate_failed',
    })
    return fallback
  }
}
