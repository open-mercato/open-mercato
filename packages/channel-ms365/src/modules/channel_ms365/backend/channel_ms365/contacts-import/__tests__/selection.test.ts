import {
  buildImportedPeopleLinks,
  buildSubmittedItems,
  createDraft,
  defaultDecision,
  possibleDuplicateItems,
  selectionBlockReason,
  submittedItemFor,
  summarizeSelection,
  toRequestItems,
} from '../selection'
import type { ContactCandidate, ImportResultEntry } from '../types'

function contact(overrides: Partial<ContactCandidate> = {}): ContactCandidate {
  return {
    contactId: 'contact-1',
    displayName: 'Ada Lovelace',
    givenName: 'Ada',
    surname: 'Lovelace',
    emails: ['ada@acme.test'],
    phone: null,
    companyName: 'Acme',
    jobTitle: null,
    state: 'new',
    needsName: false,
    existingPeople: [],
    importedPersonEntityId: null,
    pendingLink: false,
    company: { type: 'new', domain: 'acme.test', suggestedName: 'Acme' },
    ...overrides,
  }
}

describe('contacts import selection helpers', () => {
  it('links to the first existing company by default', () => {
    const decision = defaultDecision(
      contact({
        company: {
          type: 'existing',
          domain: 'acme.test',
          companies: [
            { entityId: 'company-1', displayName: 'Acme Inc.' },
            { entityId: 'company-2', displayName: 'Acme Ltd.' },
          ],
        },
      }),
      true,
    )
    expect(decision).toEqual({ action: 'link', companyEntityId: 'company-1', displayName: 'Acme Inc.' })
  })

  it('creates the suggested company only when the user may create companies', () => {
    expect(defaultDecision(contact(), true)).toEqual({ action: 'create', name: 'Acme' })
    expect(defaultDecision(contact(), false)).toEqual({ action: 'none' })
    expect(defaultDecision(contact({ company: { type: 'none', reason: 'free_mail' } }), true)).toEqual({ action: 'none' })
  })

  it('blocks selection of rows that cannot be imported', () => {
    const draft = createDraft(contact(), true)
    expect(selectionBlockReason(contact(), draft, true)).toBeNull()
    expect(selectionBlockReason(contact(), draft, false)).toBe('no_permission')
    expect(selectionBlockReason(contact({ state: 'existing' }), draft, true)).toBe('existing')
    expect(selectionBlockReason(contact({ state: 'imported' }), draft, true)).toBe('imported')
  })

  it('requires a name for contacts without one and a name for a new company', () => {
    const unnamed = contact({ displayName: null, givenName: null, surname: null, needsName: true })
    const draft = createDraft(unnamed, true)
    expect(draft.label).toBe('ada@acme.test')
    expect(selectionBlockReason(unnamed, draft, true)).toBe('needs_name')
    expect(selectionBlockReason(unnamed, { ...draft, firstName: 'Ada', lastName: ' ' }, true)).toBe('needs_name')
    expect(selectionBlockReason(unnamed, { ...draft, firstName: 'Ada', lastName: 'Lovelace' }, true)).toBeNull()
    expect(
      selectionBlockReason(contact(), { ...draft, decision: { action: 'create', name: '   ' } }, true),
    ).toBe('company_name')
    expect(
      selectionBlockReason(contact(), { ...draft, decision: { action: 'create', name: 'x'.repeat(201) } }, true),
    ).toBe('company_name')
  })

  it('builds request items with a name override only for rows that need one', () => {
    const named = { ...createDraft(contact(), true), selected: true }
    const unnamed = {
      ...createDraft(contact({ contactId: 'contact-2', needsName: true, givenName: null, surname: null }), true),
      firstName: ' Grace ',
      lastName: 'Hopper ',
      decision: { action: 'none' as const },
      selected: true,
    }
    const submitted = buildSubmittedItems([named, unnamed])
    expect(toRequestItems(submitted)).toEqual([
      { contactId: 'contact-1', company: { action: 'create', name: 'Acme' } },
      { contactId: 'contact-2', company: { action: 'none' }, nameOverride: { firstName: 'Grace', lastName: 'Hopper' } },
    ])
    expect(summarizeSelection([named, unnamed])).toEqual({ people: 2, companiesToCreate: 1, companiesToLink: 0 })
  })

  it('re-submits possible duplicates with confirmNoDuplicate', () => {
    const submitted = buildSubmittedItems([
      { ...createDraft(contact(), true), selected: true },
      { ...createDraft(contact({ contactId: 'contact-2' }), true), selected: true },
    ])
    const results: ImportResultEntry[] = [
      { index: 0, contactId: 'contact-1', outcome: 'created', personEntityId: 'person-1' },
      { index: 1, contactId: 'contact-2', outcome: 'skipped', code: 'possible_duplicate' },
    ]
    const retry = possibleDuplicateItems({ results }, submitted)
    expect(retry).toHaveLength(1)
    expect(toRequestItems(retry)).toEqual([
      { contactId: 'contact-2', company: { action: 'create', name: 'Acme' }, confirmNoDuplicate: true },
    ])
  })

  it('does not re-submit possible duplicates whose contact differs from the submitted item at that index', () => {
    const submitted = buildSubmittedItems([
      { ...createDraft(contact(), true), selected: true },
      { ...createDraft(contact({ contactId: 'contact-2' }), true), selected: true },
    ])
    const results: ImportResultEntry[] = [
      { index: 0, contactId: 'contact-other', outcome: 'failed', code: 'possible_duplicate' },
      { index: 1, outcome: 'failed', code: 'possible_duplicate' },
      { index: 2, contactId: 'contact-3', outcome: 'failed', code: 'possible_duplicate' },
    ]
    expect(possibleDuplicateItems({ results }, submitted)).toEqual([])
    expect(submittedItemFor(results[0], submitted)).toBeNull()
    expect(submittedItemFor({ index: 1, contactId: 'contact-2' }, submitted)?.contactId).toBe('contact-2')
    expect(submittedItemFor({ index: 1, contactId: 'contact-2' }, null)).toBeNull()
  })

  it('chunks imported people links by 100 ids', () => {
    const results: ImportResultEntry[] = Array.from({ length: 150 }, (_, index) => ({
      index,
      outcome: 'created',
      personEntityId: `person-${index}`,
    }))
    results.push({ index: 150, outcome: 'skipped', personEntityId: 'person-skipped' })
    const links = buildImportedPeopleLinks({ results }, '/backend/customers/people')
    expect(links).toHaveLength(2)
    const firstIds = new URL(links[0], 'http://localhost').searchParams.get('ids')?.split(',') ?? []
    const secondIds = new URL(links[1], 'http://localhost').searchParams.get('ids')?.split(',') ?? []
    expect(links[0].startsWith('/backend/customers/people?ids=')).toBe(true)
    expect(firstIds).toHaveLength(100)
    expect(secondIds).toHaveLength(50)
    expect(secondIds).not.toContain('person-skipped')
  })
})
