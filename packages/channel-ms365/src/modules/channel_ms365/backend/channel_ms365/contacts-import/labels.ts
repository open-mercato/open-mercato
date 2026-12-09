import type { TranslateFn } from '@open-mercato/shared/lib/i18n/context'
import type { StatusBadgeVariant } from '@open-mercato/ui/primitives/status-badge'
import type { ImportStatus } from './types'

type Translate = TranslateFn

type Label = { key: string; fallback: string }

const OUTCOME_LABELS: Record<string, Label> = {
  created: { key: 'channel_ms365.contactsImport.outcomes.created', fallback: 'Imported' },
  skipped_imported: { key: 'channel_ms365.contactsImport.outcomes.skipped_imported', fallback: 'Skipped: already imported' },
  skipped_existing: { key: 'channel_ms365.contactsImport.outcomes.skipped_existing', fallback: 'Skipped: already in the CRM' },
  skipped_not_found: { key: 'channel_ms365.contactsImport.outcomes.skipped_not_found', fallback: 'Skipped: no longer in Outlook' },
  skipped_unreadable: { key: 'channel_ms365.contactsImport.outcomes.skipped_unreadable', fallback: 'Skipped: Microsoft 365 refused to return this contact' },
  skipped_policy: { key: 'channel_ms365.contactsImport.outcomes.skipped_policy', fallback: 'Skipped: not allowed by the import policy' },
  failed: { key: 'channel_ms365.contactsImport.outcomes.failed', fallback: 'Failed' },
}

const CODE_LABELS: Record<string, Label> = {
  recovered: { key: 'channel_ms365.contactsImport.codes.recovered', fallback: 'Completed from an interrupted import' },
  possible_duplicate: { key: 'channel_ms365.contactsImport.codes.possible_duplicate', fallback: 'An earlier import was interrupted for this contact. Check the CRM for a duplicate before importing it anyway.' },
  name_missing: { key: 'channel_ms365.contactsImport.codes.name_missing', fallback: 'The contact has no first and last name' },
  company_gone: { key: 'channel_ms365.contactsImport.codes.company_gone', fallback: 'The chosen company no longer exists' },
  company_domain_missing: { key: 'channel_ms365.contactsImport.codes.company_domain_missing', fallback: 'The contact no longer has a business email domain for the new company' },
  command_validation_failed: { key: 'channel_ms365.contactsImport.codes.command_validation_failed', fallback: 'The CRM rejected the contact data' },
  command_forbidden: { key: 'channel_ms365.contactsImport.codes.command_forbidden', fallback: 'You are not allowed to create this record' },
  finalize_failed: { key: 'channel_ms365.contactsImport.codes.finalize_failed', fallback: 'The result could not be confirmed. The next import checks this contact again.' },
  provider_unavailable: { key: 'channel_ms365.contactsImport.codes.provider_unavailable', fallback: 'Microsoft 365 did not respond' },
  phone_dropped: { key: 'channel_ms365.contactsImport.codes.phone_dropped', fallback: 'The phone number was not valid and was left out' },
  first_name_truncated: { key: 'channel_ms365.contactsImport.codes.first_name_truncated', fallback: 'The first name was shortened to fit' },
  last_name_truncated: { key: 'channel_ms365.contactsImport.codes.last_name_truncated', fallback: 'The last name was shortened to fit' },
  display_name_truncated: { key: 'channel_ms365.contactsImport.codes.display_name_truncated', fallback: 'The display name was shortened to fit' },
  job_title_truncated: { key: 'channel_ms365.contactsImport.codes.job_title_truncated', fallback: 'The job title was shortened to fit' },
  department_truncated: { key: 'channel_ms365.contactsImport.codes.department_truncated', fallback: 'The department was shortened to fit' },
  company_name_truncated: { key: 'channel_ms365.contactsImport.codes.company_name_truncated', fallback: 'The company name was shortened to fit' },
  email_dropped: { key: 'channel_ms365.contactsImport.codes.email_dropped', fallback: 'The email address was not valid and was left out' },
}

const COMPANY_OUTCOME_LABELS: Record<string, Label> = {
  created: { key: 'channel_ms365.contactsImport.companyOutcomes.created', fallback: 'Company created' },
  linked: { key: 'channel_ms365.contactsImport.companyOutcomes.linked', fallback: 'Linked to company' },
  reused: { key: 'channel_ms365.contactsImport.companyOutcomes.reused', fallback: 'Linked to a company created meanwhile' },
}

const STATUS_LABELS: Record<ImportStatus, Label> = {
  queued: { key: 'channel_ms365.contactsImport.importStatus.queued', fallback: 'Queued' },
  running: { key: 'channel_ms365.contactsImport.importStatus.running', fallback: 'Running' },
  completed: { key: 'channel_ms365.contactsImport.importStatus.completed', fallback: 'Completed' },
  failed: { key: 'channel_ms365.contactsImport.importStatus.failed', fallback: 'Failed' },
  cancelled: { key: 'channel_ms365.contactsImport.importStatus.cancelled', fallback: 'Cancelled' },
}

const ERROR_LABELS: Record<string, Label> = {
  channel_not_connected: { key: 'channel_ms365.contactsImport.errors.channel_not_connected', fallback: 'Your Microsoft 365 mailbox is not connected.' },
  channel_without_organization: { key: 'channel_ms365.contactsImport.errors.channel_without_organization', fallback: 'Your mailbox was connected without an organization. Remove it under Profile > Communication channels and connect it again with an organization selected.' },
  channel_in_other_organization: { key: 'channel_ms365.contactsImport.errors.channel_in_other_organization', fallback: 'Your mailbox is connected in another organization. Switch to it to import contacts.' },
  contacts_import_disabled: { key: 'channel_ms365.contactsImport.errors.contacts_import_disabled', fallback: 'Contacts import is turned off for this organization.' },
  contacts_scope_missing: { key: 'channel_ms365.contactsImport.errors.contacts_scope_missing', fallback: 'Reconnect Microsoft 365 and grant access to your contacts.' },
  reauth_required: { key: 'channel_ms365.contactsImport.errors.reauth_required', fallback: 'Reconnect your Microsoft 365 mailbox.' },
  crm_unavailable: { key: 'channel_ms365.contactsImport.errors.crm_unavailable', fallback: 'The CRM is not available.' },
  organization_scope_required: { key: 'channel_ms365.contactsImport.errors.organization_scope_required', fallback: 'Select a single organization to import contacts.' },
  provider_unavailable: { key: 'channel_ms365.contactsImport.errors.provider_unavailable', fallback: 'Microsoft 365 is not responding. Try again in a moment.' },
  import_not_found: { key: 'channel_ms365.contactsImport.errors.import_not_found', fallback: 'The import was not found.' },
  invalid_cursor: { key: 'channel_ms365.contactsImport.errors.invalid_cursor', fallback: 'The contact list changed. Showing the first page again.' },
  import_in_progress: { key: 'channel_ms365.contactsImport.errors.import_in_progress', fallback: 'You already have an import in progress. Wait for it to finish or cancel it.' },
  company_not_found: { key: 'channel_ms365.contactsImport.errors.company_not_found', fallback: 'One of the chosen companies no longer exists.' },
  folder_not_allowed: { key: 'channel_ms365.contactsImport.errors.folder_not_allowed', fallback: 'This contact folder is not allowed by the import policy.' },
  rate_limited: { key: 'channel_ms365.contactsImport.errors.rate_limited', fallback: 'Too many requests. Wait a moment and try again.' },
  permission_revoked: { key: 'channel_ms365.contactsImport.errors.permission_revoked', fallback: 'Your permissions changed, so the import was stopped.' },
  channel_changed: { key: 'channel_ms365.contactsImport.errors.channel_changed', fallback: 'Your Microsoft 365 mailbox changed after the import started, so it was stopped. Start it again.' },
  abandoned: { key: 'channel_ms365.contactsImport.errors.abandoned', fallback: 'The import stopped responding and was abandoned. Contacts imported before that are kept.' },
  progress_unavailable: { key: 'channel_ms365.contactsImport.errors.progress_unavailable', fallback: 'The import could not be started because progress tracking is unavailable.' },
  enqueue_failed: { key: 'channel_ms365.contactsImport.errors.enqueue_failed', fallback: 'The import could not be queued. Try again.' },
  internal_error: { key: 'channel_ms365.contactsImport.errors.internal_error', fallback: 'The import stopped because of an internal error. Contacts imported before that are kept.' },
  forbidden: { key: 'channel_ms365.contactsImport.errors.forbidden', fallback: 'You do not have permission to do this.' },
  validation_failed: { key: 'channel_ms365.contactsImport.errors.validation_failed', fallback: 'Some selected contacts could not be imported. Review the selection and try again.' },
  unknown: { key: 'channel_ms365.contactsImport.errors.unknown', fallback: 'Something went wrong. Try again.' },
}

const FIELD_ERROR_LABELS: Record<string, Label> = {
  company_not_found: { key: 'channel_ms365.contactsImport.fieldErrors.company_not_found', fallback: 'This company no longer exists. Choose another one.' },
  invalid_domain: { key: 'channel_ms365.contactsImport.fieldErrors.invalid_domain', fallback: 'The domain of the new company is not valid.' },
  invalid: { key: 'channel_ms365.contactsImport.fieldErrors.invalid', fallback: 'Check this value and try again.' },
}

function translateLabel(t: Translate, labels: Record<string, Label>, code: string): string {
  const label = labels[code]
  return label ? t(label.key, label.fallback) : code
}

export function outcomeLabel(t: Translate, outcome: string): string {
  return translateLabel(t, OUTCOME_LABELS, outcome)
}

export function codeLabel(t: Translate, code: string): string {
  return translateLabel(t, CODE_LABELS, code)
}

export function companyOutcomeLabel(t: Translate, outcome: string): string {
  return translateLabel(t, COMPANY_OUTCOME_LABELS, outcome)
}

export function importStatusLabel(t: Translate, status: ImportStatus): string {
  return translateLabel(t, STATUS_LABELS, status)
}

export function hasErrorLabel(code: string | null | undefined): boolean {
  return typeof code === 'string' && code in ERROR_LABELS
}

export function errorLabel(t: Translate, code: string | null | undefined): string {
  const label = (code && ERROR_LABELS[code]) || ERROR_LABELS.unknown
  return t(label.key, label.fallback)
}

export function fieldErrorLabel(t: Translate, code: string): string {
  const label = FIELD_ERROR_LABELS[code] ?? FIELD_ERROR_LABELS.invalid
  return t(label.key, label.fallback)
}

export function outcomeVariant(outcome: string, code: string | null | undefined): StatusBadgeVariant {
  if (code === 'possible_duplicate') return 'warning'
  if (outcome === 'created') return 'success'
  if (outcome.startsWith('skipped')) return 'neutral'
  if (outcome.startsWith('failed')) return 'error'
  return 'neutral'
}

export function importStatusVariant(status: ImportStatus): StatusBadgeVariant {
  if (status === 'completed') return 'success'
  if (status === 'failed') return 'error'
  if (status === 'cancelled') return 'neutral'
  return 'info'
}
