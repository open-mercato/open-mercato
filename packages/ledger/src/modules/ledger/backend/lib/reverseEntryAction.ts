export const REVERSE_FEATURES = ['ledger.entries.post', 'ledger.entries.view'] as const

export type ReverseDisabledReason =
  | 'is_reversal'
  | 'already_reversed'
  | 'organization_required'
  | 'other_organization'

export type ReverseAvailability =
  | { visible: false }
  | { visible: true; disabledReason: ReverseDisabledReason | null }

export type ReversibleEntry = {
  organizationId: string
  type: string
  referenceType: string | null
}

export function reverseAvailability(input: {
  entry: ReversibleEntry
  hasReversal: boolean
  canPost: boolean
  canView: boolean
  selectedOrganizationId: string | null | undefined
}): ReverseAvailability {
  if (!input.canPost || !input.canView) return { visible: false }
  if (input.entry.type === 'REVERSAL') return { visible: true, disabledReason: 'is_reversal' }
  if (input.hasReversal) return { visible: true, disabledReason: 'already_reversed' }
  if (!input.selectedOrganizationId) return { visible: true, disabledReason: 'organization_required' }
  if (input.selectedOrganizationId !== input.entry.organizationId) {
    return { visible: true, disabledReason: 'other_organization' }
  }
  return { visible: true, disabledReason: null }
}

export function isModuleSourcedEntry(entry: ReversibleEntry): boolean {
  return entry.type !== 'REVERSAL' && typeof entry.referenceType === 'string' && entry.referenceType.length > 0
}

export type ReverseFailureMessage =
  | 'cannot_reverse_reversal'
  | 'fiscal_period_locked'
  | 'no_fiscal_period'
  | 'reversal_date_before_original'
  | 'journal_entry_not_found'
  | 'organization_required'
  | 'forbidden'
  | 'generic'

export type ReverseOutcome =
  | { kind: 'navigate'; entryId: string; existing: boolean }
  | { kind: 'error'; message: ReverseFailureMessage }

function readString(body: Record<string, unknown> | null, key: string): string | null {
  const value = body?.[key]
  return typeof value === 'string' && value.length > 0 ? value : null
}

export function mapReverseResponse(status: number, body: Record<string, unknown> | null): ReverseOutcome {
  const error = readString(body, 'error')
  if (status === 201) {
    const entryId = readString(body, 'journalEntryId')
    return entryId ? { kind: 'navigate', entryId, existing: false } : { kind: 'error', message: 'generic' }
  }
  if (status === 409) {
    const existingId = readString(body, 'reversalEntryId')
    if (existingId) return { kind: 'navigate', entryId: existingId, existing: true }
    return { kind: 'error', message: 'cannot_reverse_reversal' }
  }
  if (status === 422) {
    if (error === 'fiscal_period_locked' || error === 'no_fiscal_period' || error === 'organization_required') {
      return { kind: 'error', message: error }
    }
    return { kind: 'error', message: 'generic' }
  }
  if (status === 400 && error === 'reversal_date_before_original') {
    return { kind: 'error', message: 'reversal_date_before_original' }
  }
  if (status === 404) return { kind: 'error', message: 'journal_entry_not_found' }
  if (status === 403) return { kind: 'error', message: 'forbidden' }
  return { kind: 'error', message: 'generic' }
}
