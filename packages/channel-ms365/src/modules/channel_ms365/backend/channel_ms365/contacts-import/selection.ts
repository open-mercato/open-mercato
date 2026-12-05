import {
  IMPORTED_PEOPLE_LINK_CHUNK,
  MAX_COMPANY_DOMAIN_LENGTH,
  MAX_COMPANY_NAME_LENGTH,
  MAX_PERSON_NAME_LENGTH,
  RESULT_PANEL_MAX_AGE_MS,
  type CompanyDecision,
  type ContactCandidate,
  type ContactRowDraft,
  type ImportRecord,
  type ImportRequestItem,
  type SubmittedImportItem,
} from './types'

export type SelectionBlockReason = 'existing' | 'imported' | 'needs_name' | 'company_name' | 'no_permission'

export type CompanyToCreate = { domain: string; name: string }

export type SelectionSummary = {
  people: number
  companiesToCreate: CompanyToCreate[]
  companiesToLink: number
  importAnyway: number
}

export type RowFieldErrors = { company?: string; name?: string; item?: string }

export function contactLabel(contact: ContactCandidate): string {
  const displayName = contact.displayName?.trim()
  if (displayName) return displayName
  const composed = [contact.givenName, contact.surname]
    .map((part) => part?.trim() ?? '')
    .filter((part) => part.length > 0)
    .join(' ')
  if (composed) return composed
  return contact.emails[0] ?? contact.contactId
}

export function isImportCandidate(contact: Pick<ContactCandidate, 'state' | 'pendingLink'>): boolean {
  return contact.state === 'new' || (contact.state === 'existing' && contact.pendingLink)
}

export function defaultDecision(contact: ContactCandidate, canCreateCompanies: boolean): CompanyDecision {
  const company = contact.company
  if (company.type === 'existing' && company.companies.length > 0) {
    const first = company.companies[0]
    return { action: 'link', companyEntityId: first.entityId, displayName: first.displayName }
  }
  if (company.type === 'new' && canCreateCompanies) {
    return { action: 'create', name: company.suggestedName, domain: company.domain }
  }
  return { action: 'none' }
}

export function createDraft(contact: ContactCandidate, canCreateCompanies: boolean): ContactRowDraft {
  return {
    contactId: contact.contactId,
    label: contactLabel(contact),
    needsName: contact.needsName,
    pendingLink: contact.pendingLink,
    importAnyway: false,
    decision: defaultDecision(contact, canCreateCompanies),
    firstName: contact.givenName?.trim() ?? '',
    lastName: contact.surname?.trim() ?? '',
    selected: false,
  }
}

function isPersonNamePartValid(value: string): boolean {
  const trimmed = value.trim()
  return trimmed.length > 0 && trimmed.length <= MAX_PERSON_NAME_LENGTH
}

export function isNameComplete(draft: Pick<ContactRowDraft, 'firstName' | 'lastName'>): boolean {
  return isPersonNamePartValid(draft.firstName) && isPersonNamePartValid(draft.lastName)
}

export function isDecisionValid(decision: CompanyDecision): boolean {
  if (decision.action !== 'create') return true
  const name = decision.name.trim()
  const domain = decision.domain.trim()
  return name.length > 0
    && name.length <= MAX_COMPANY_NAME_LENGTH
    && domain.length > 0
    && domain.length <= MAX_COMPANY_DOMAIN_LENGTH
}

export function selectionBlockReason(
  contact: Pick<ContactCandidate, 'state' | 'needsName' | 'pendingLink'>,
  draft: Pick<ContactRowDraft, 'firstName' | 'lastName' | 'decision'>,
  canImport: boolean,
): SelectionBlockReason | null {
  if (!canImport) return 'no_permission'
  if (contact.state === 'imported') return 'imported'
  if (contact.state === 'existing' && !contact.pendingLink) return 'existing'
  if (contact.needsName && !isNameComplete(draft)) return 'needs_name'
  if (!isDecisionValid(draft.decision)) return 'company_name'
  return null
}

export function syncDraftWithContact(draft: ContactRowDraft, contact: ContactCandidate): ContactRowDraft {
  const pendingChanged = draft.pendingLink !== contact.pendingLink
  const importAnyway = contact.pendingLink ? draft.importAnyway : false
  const blocked = selectionBlockReason(contact, draft, true) !== null
  const selected = draft.selected && !blocked
  if (!pendingChanged && importAnyway === draft.importAnyway && selected === draft.selected) return draft
  return { ...draft, pendingLink: contact.pendingLink, importAnyway, selected }
}

export function toRequestCompany(decision: CompanyDecision): ImportRequestItem['company'] {
  if (decision.action === 'link') return { action: 'link', companyEntityId: decision.companyEntityId }
  if (decision.action === 'create') {
    return { action: 'create', name: decision.name.trim(), domain: decision.domain.trim() }
  }
  return { action: 'none' }
}

export function decisionLabel(decision: CompanyDecision): string | null {
  if (decision.action === 'link') return decision.displayName
  if (decision.action === 'create') return decision.name.trim()
  return null
}

export function selectedDrafts(drafts: Record<string, ContactRowDraft>): ContactRowDraft[] {
  return Object.values(drafts).filter((draft) => draft.selected)
}

export function buildSubmittedItems(drafts: ContactRowDraft[]): SubmittedImportItem[] {
  return drafts.map((draft) => {
    const item: SubmittedImportItem = {
      contactId: draft.contactId,
      company: toRequestCompany(draft.decision),
      label: draft.label,
      decisionLabel: decisionLabel(draft.decision),
    }
    if (draft.needsName) {
      item.nameOverride = { firstName: draft.firstName.trim(), lastName: draft.lastName.trim() }
    }
    if (draft.pendingLink && draft.importAnyway) item.confirmNoDuplicate = true
    return item
  })
}

export function toRequestItems(items: SubmittedImportItem[]): ImportRequestItem[] {
  return items.map((item) => {
    const requestItem: ImportRequestItem = { contactId: item.contactId, company: item.company }
    if (item.nameOverride) requestItem.nameOverride = item.nameOverride
    if (item.confirmNoDuplicate) requestItem.confirmNoDuplicate = true
    return requestItem
  })
}

export function summarizeSelection(drafts: ContactRowDraft[]): SelectionSummary {
  const companies = new Map<string, CompanyToCreate>()
  let companiesToLink = 0
  let importAnyway = 0
  for (const draft of drafts) {
    if (draft.decision.action === 'link') companiesToLink += 1
    if (draft.decision.action === 'create') {
      const domain = draft.decision.domain.trim().toLowerCase()
      if (!companies.has(domain)) companies.set(domain, { domain, name: draft.decision.name.trim() })
    }
    if (draft.pendingLink && draft.importAnyway) importAnyway += 1
  }
  return {
    people: drafts.length,
    companiesToCreate: Array.from(companies.values()),
    companiesToLink,
    importAnyway,
  }
}

export function chunk<T>(values: T[], size: number): T[][] {
  const chunks: T[][] = []
  for (let start = 0; start < values.length; start += size) {
    chunks.push(values.slice(start, start + size))
  }
  return chunks
}

export function importedPersonIds(record: Pick<ImportRecord, 'results'>): string[] {
  const ids = new Set<string>()
  for (const entry of record.results) {
    if (entry.outcome === 'created' && typeof entry.personEntityId === 'string' && entry.personEntityId) {
      ids.add(entry.personEntityId)
    }
  }
  return Array.from(ids)
}

export function buildImportedPeopleLinks(record: Pick<ImportRecord, 'results'>, peopleListPath: string): string[] {
  return chunk(importedPersonIds(record), IMPORTED_PEOPLE_LINK_CHUNK).map((ids) => {
    const params = new URLSearchParams({ ids: ids.join(',') })
    return `${peopleListPath}?${params.toString()}`
  })
}

export function submittedItemAt(index: number, submitted: SubmittedImportItem[] | null): SubmittedImportItem | null {
  if (!submitted || !Number.isInteger(index) || index < 0) return null
  return submitted[index] ?? null
}

export function isRecentImport(updatedAt: string | null | undefined, now: number = Date.now()): boolean {
  if (!updatedAt) return false
  const timestamp = Date.parse(updatedAt)
  if (!Number.isFinite(timestamp)) return false
  return now - timestamp < RESULT_PANEL_MAX_AGE_MS
}

const FIELD_ERROR_KEY_PATTERN = /^items\.(\d+)(?:\.([A-Za-z]+))?/

export function rowFieldErrors(
  fieldErrors: Record<string, string> | undefined,
  items: Array<Pick<ImportRequestItem, 'contactId'>>,
): Record<string, RowFieldErrors> {
  const byContact: Record<string, RowFieldErrors> = {}
  for (const [key, code] of Object.entries(fieldErrors ?? {})) {
    const match = FIELD_ERROR_KEY_PATTERN.exec(key)
    if (!match) continue
    const item = items[Number(match[1])]
    if (!item) continue
    const field = match[2] === 'company' ? 'company' : match[2] === 'nameOverride' ? 'name' : 'item'
    const current = byContact[item.contactId] ?? {}
    if (!current[field]) byContact[item.contactId] = { ...current, [field]: code }
  }
  return byContact
}
