import { isModuleSourcedEntry, mapReverseResponse, reverseAvailability } from '../reverseEntryAction'

const manual = { organizationId: 'org-a', type: 'NORMAL', referenceType: null }

function availability(overrides: Partial<Parameters<typeof reverseAvailability>[0]> = {}) {
  return reverseAvailability({
    entry: manual,
    hasReversal: false,
    canPost: true,
    canView: true,
    selectedOrganizationId: 'org-a',
    ...overrides,
  })
}

describe('reverseAvailability', () => {
  it('is hidden without ledger.entries.post or ledger.entries.view', () => {
    expect(availability({ canPost: false })).toEqual({ visible: false })
    expect(availability({ canView: false })).toEqual({ visible: false })
  })

  it('is enabled for a normal entry of the selected organization', () => {
    expect(availability()).toEqual({ visible: true, disabledReason: null })
  })

  it('is disabled for a reversal entry', () => {
    expect(availability({ entry: { ...manual, type: 'REVERSAL', referenceType: 'journal_entry' } }))
      .toEqual({ visible: true, disabledReason: 'is_reversal' })
  })

  it('is disabled for an entry that already has a reversal', () => {
    expect(availability({ hasReversal: true })).toEqual({ visible: true, disabledReason: 'already_reversed' })
  })

  it('is disabled under "All organizations" and while the chrome loads', () => {
    expect(availability({ selectedOrganizationId: null })).toEqual({ visible: true, disabledReason: 'organization_required' })
    expect(availability({ selectedOrganizationId: undefined })).toEqual({ visible: true, disabledReason: 'organization_required' })
  })

  it('is disabled for an entry of another organization than the selected one', () => {
    expect(availability({ selectedOrganizationId: 'org-b' })).toEqual({ visible: true, disabledReason: 'other_organization' })
  })
})

describe('isModuleSourcedEntry', () => {
  it('is true for an entry posted by another module', () => {
    expect(isModuleSourcedEntry({ ...manual, referenceType: 'sales_invoice' })).toBe(true)
  })

  it('is false for a manual entry and for a reversal', () => {
    expect(isModuleSourcedEntry(manual)).toBe(false)
    expect(isModuleSourcedEntry({ ...manual, referenceType: '' })).toBe(false)
    expect(isModuleSourcedEntry({ ...manual, type: 'REVERSAL', referenceType: 'journal_entry' })).toBe(false)
  })
})

describe('mapReverseResponse', () => {
  it('201 navigates to the new reversal', () => {
    expect(mapReverseResponse(201, { journalEntryId: 'rev-1' })).toEqual({ kind: 'navigate', entryId: 'rev-1', existing: false })
  })

  it('201 without an id is a generic error', () => {
    expect(mapReverseResponse(201, {})).toEqual({ kind: 'error', message: 'generic' })
  })

  it('409 with reversalEntryId navigates to the existing reversal', () => {
    expect(mapReverseResponse(409, { error: 'journal_entry_already_reversed', reversalEntryId: 'rev-0' }))
      .toEqual({ kind: 'navigate', entryId: 'rev-0', existing: true })
  })

  it('409 without reversalEntryId means the entry is itself a reversal', () => {
    expect(mapReverseResponse(409, { error: 'cannot_reverse_reversal' })).toEqual({ kind: 'error', message: 'cannot_reverse_reversal' })
    expect(mapReverseResponse(409, { error: 'journal_entry_already_reversed', reversalEntryId: null }))
      .toEqual({ kind: 'error', message: 'cannot_reverse_reversal' })
  })

  it('422 maps the locked period, the missing period and the missing organization', () => {
    expect(mapReverseResponse(422, { error: 'fiscal_period_locked' })).toEqual({ kind: 'error', message: 'fiscal_period_locked' })
    expect(mapReverseResponse(422, { error: 'no_fiscal_period' })).toEqual({ kind: 'error', message: 'no_fiscal_period' })
    expect(mapReverseResponse(422, { error: 'organization_required' })).toEqual({ kind: 'error', message: 'organization_required' })
    expect(mapReverseResponse(422, { error: 'reversal_rejected' })).toEqual({ kind: 'error', message: 'generic' })
  })

  it('400 reversal_date_before_original has its own readable message', () => {
    expect(mapReverseResponse(400, { error: 'reversal_date_before_original' }))
      .toEqual({ kind: 'error', message: 'reversal_date_before_original' })
    expect(mapReverseResponse(400, { error: 'invalid_input' })).toEqual({ kind: 'error', message: 'generic' })
  })

  it('404, 403 and anything else', () => {
    expect(mapReverseResponse(404, { error: 'journal_entry_not_found' })).toEqual({ kind: 'error', message: 'journal_entry_not_found' })
    expect(mapReverseResponse(403, null)).toEqual({ kind: 'error', message: 'forbidden' })
    expect(mapReverseResponse(500, null)).toEqual({ kind: 'error', message: 'generic' })
  })
})
