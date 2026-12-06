export const CONTACTS_IMPORT_PAGE_PATH = '/backend/channel_ms365/contacts-import'
export const CONTACTS_STATUS_PATH = '/api/channel_ms365/contacts/status'
export const CONTACTS_LIST_PATH = '/api/channel_ms365/contacts'
export const CONTACT_IMPORTS_PATH = '/api/channel_ms365/contacts/imports'
export const COMMUNICATION_CHANNELS_PROFILE_PATH = '/backend/profile/communication-channels'
export const MS365_INTEGRATION_PATH = '/backend/integrations/channel_ms365'
export const CONTACTS_PAGE_SIZE = 50
export const MAX_ITEMS_PER_IMPORT = 500
export const IMPORTED_PEOPLE_LINK_CHUNK = 100
export const MAX_PERSON_NAME_LENGTH = 120
export const MAX_COMPANY_NAME_LENGTH = 200
export const MAX_COMPANY_DOMAIN_LENGTH = 200
export const RESULT_PANEL_MAX_AGE_MS = 24 * 60 * 60 * 1000
export const RATE_LIMIT_DEFAULT_RETRY_MS = 10_000

export type ContactState = 'new' | 'existing' | 'imported'

export type CompanyNoneReason = 'free_mail' | 'no_email' | 'invalid_domain' | 'own_domain'

export type ContactCompanySuggestion =
  | { type: 'existing'; domain: string; companies: Array<{ entityId: string; displayName: string }> }
  | { type: 'new'; domain: string; suggestedName: string }
  | { type: 'none'; reason: CompanyNoneReason }

export type ContactCandidate = {
  contactId: string
  displayName: string | null
  givenName: string | null
  surname: string | null
  emails: string[]
  phone: string | null
  companyName: string | null
  jobTitle: string | null
  state: ContactState
  needsName: boolean
  existingPeople: Array<{ entityId: string; displayName: string; email: string }>
  importedPersonEntityId: string | null
  pendingLink: boolean
  company: ContactCompanySuggestion
}

export type ContactsPageResponse = {
  items: ContactCandidate[]
  pageSize: number
  hasMore: boolean
  nextCursor: string | null
}

export type ImportStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled'

export type LatestImportRef = {
  id: string
  progressJobId: string | null
  effectiveStatus: ImportStatus
  updatedAt: string
}

export type StatusGate = { code: GateCode; organizationId?: string }

export type ContactsImportStatus = {
  channel: { id: string; email: string | null; status: string } | null
  contactsImportEnabled: boolean
  scopeGranted: boolean
  crmAvailable: boolean
  canViewCrm: boolean
  canImport: boolean
  canCreateCompanies: boolean
  canViewProgress: boolean
  canConfigure: boolean
  latestImport: LatestImportRef | null
  gate: StatusGate | null
  policy?: { businessDomainOnly?: boolean; maxItemsPerImport?: number } | null
}

export type ContactsImportSummary = {
  contactsImportEnabled: boolean
  canConfigure: boolean
}

export type ImportResultEntry = {
  index: number
  outcome: string
  personEntityId?: string | null
  companyEntityId?: string | null
  companyOutcome?: string | null
  code?: string | null
  notes?: string[] | null
}

export type ImportRecord = {
  id: string
  status: ImportStatus
  effectiveStatus: ImportStatus
  itemCount: number
  createdCount: number
  skippedCount: number
  failedCount: number
  errorCode: string | null
  effectiveErrorCode: string | null
  progressJobId: string | null
  createdAt: string | null
  updatedAt: string | null
  completedAt: string | null
  recheckAfterMs: number | null
  results: ImportResultEntry[]
}

export type CompanyDecision =
  | { action: 'link'; companyEntityId: string; displayName: string }
  | { action: 'create'; name: string; domain: string }
  | { action: 'none' }

export type ContactRowDraft = {
  contactId: string
  label: string
  needsName: boolean
  pendingLink: boolean
  importAnyway: boolean
  decision: CompanyDecision
  firstName: string
  lastName: string
  selected: boolean
}

export type ImportRequestItem = {
  contactId: string
  company:
    | { action: 'link'; companyEntityId: string }
    | { action: 'create'; name: string; domain: string }
    | { action: 'none' }
  nameOverride?: { firstName: string; lastName: string }
  confirmNoDuplicate?: boolean
}

export type SubmittedImportItem = ImportRequestItem & { label: string; decisionLabel: string | null }

export type SubmittedImport = { importId: string; items: SubmittedImportItem[] }

export type ApiErrorBody = {
  error?: string
  code?: string
  organizationId?: string
  retryAfterMs?: number
  fieldErrors?: Record<string, string>
}

export const GATE_CODES = [
  'crm_unavailable',
  'contacts_import_disabled',
  'channel_not_connected',
  'channel_without_organization',
  'channel_in_other_organization',
  'reauth_required',
  'contacts_scope_missing',
] as const

export type GateCode = (typeof GATE_CODES)[number]

export function isGateCode(value: unknown): value is GateCode {
  return typeof value === 'string' && (GATE_CODES as readonly string[]).includes(value)
}

export const TERMINAL_IMPORT_STATUSES: readonly ImportStatus[] = ['completed', 'failed', 'cancelled']

export function isTerminalImportStatus(status: ImportStatus | null | undefined): boolean {
  return status != null && TERMINAL_IMPORT_STATUSES.includes(status)
}
