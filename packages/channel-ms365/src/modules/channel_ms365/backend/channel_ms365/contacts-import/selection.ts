import {
  IMPORTED_PEOPLE_LINK_CHUNK,
  MAX_COMPANY_NAME_LENGTH,
  MAX_PERSON_NAME_LENGTH,
  type CompanyDecision,
  type ContactCandidate,
  type ContactRowDraft,
  type ImportRecord,
  type ImportResultEntry,
  type ImportRequestItem,
  type SubmittedImportItem,
} from './types'

export type SelectionBlockReason = 'existing' | 'imported' | 'needs_name' | 'company_name' | 'no_permission'

export type SelectionSummary = {
  people: number
  companiesToCreate: number
  companiesToLink: number
}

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

export function defaultDecision(contact: ContactCandidate, canCreateCompanies: boolean): CompanyDecision {
  const company = contact.company
  if (company.type === 'existing' && company.companies.length > 0) {
    const first = company.companies[0]
    return { action: 'link', companyEntityId: first.entityId, displayName: first.displayName }
  }
  if (company.type === 'new' && canCreateCompanies) {
    return { action: 'create', name: company.suggestedName }
  }
  return { action: 'none' }
}

export function createDraft(contact: ContactCandidate, canCreateCompanies: boolean): ContactRowDraft {
  return {
    contactId: contact.contactId,
    label: contactLabel(contact),
    needsName: contact.needsName,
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
  return name.length > 0 && name.length <= MAX_COMPANY_NAME_LENGTH
}

export function selectionBlockReason(
  contact: Pick<ContactCandidate, 'state' | 'needsName'>,
  draft: Pick<ContactRowDraft, 'firstName' | 'lastName' | 'decision'>,
  canImport: boolean,
): SelectionBlockReason | null {
  if (!canImport) return 'no_permission'
  if (contact.state === 'existing') return 'existing'
  if (contact.state === 'imported') return 'imported'
  if (contact.needsName && !isNameComplete(draft)) return 'needs_name'
  if (!isDecisionValid(draft.decision)) return 'company_name'
  return null
}

export function toRequestCompany(decision: CompanyDecision): ImportRequestItem['company'] {
  if (decision.action === 'link') return { action: 'link', companyEntityId: decision.companyEntityId }
  if (decision.action === 'create') return { action: 'create', name: decision.name.trim() }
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
  return drafts.reduce<SelectionSummary>(
    (summary, draft) => ({
      people: summary.people + 1,
      companiesToCreate: summary.companiesToCreate + (draft.decision.action === 'create' ? 1 : 0),
      companiesToLink: summary.companiesToLink + (draft.decision.action === 'link' ? 1 : 0),
    }),
    { people: 0, companiesToCreate: 0, companiesToLink: 0 },
  )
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

export function submittedItemFor(
  entry: Pick<ImportResultEntry, 'index' | 'contactId'>,
  submitted: SubmittedImportItem[] | null,
): SubmittedImportItem | null {
  const source = submitted?.[entry.index]
  if (!source || !entry.contactId || source.contactId !== entry.contactId) return null
  return source
}

export function possibleDuplicateItems(
  record: Pick<ImportRecord, 'results'>,
  submitted: SubmittedImportItem[],
): SubmittedImportItem[] {
  const items: SubmittedImportItem[] = []
  for (const entry of record.results) {
    if (entry.code !== 'possible_duplicate') continue
    const source = submittedItemFor(entry, submitted)
    if (!source) continue
    items.push({ ...source, confirmNoDuplicate: true })
  }
  return items
}
