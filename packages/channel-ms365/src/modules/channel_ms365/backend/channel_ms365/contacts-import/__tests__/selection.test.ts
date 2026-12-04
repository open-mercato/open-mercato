import {
  buildImportedPeopleLinks,
  buildSubmittedItems,
  createDraft,
  defaultDecision,
  isRecentImport,
  rowFieldErrors,
  selectionBlockReason,
  submittedItemAt,
  summarizeSelection,
  syncDraftWithContact,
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
    expect(defaultDecision(contact(), true)).toEqual({ action: 'create', name: 'Acme', domain: 'acme.test' })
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

  it('lets a pendingLink row be selected even when a person with its email exists', () => {
    const pending = contact({ state: 'existing', pendingLink: true })
    const draft = createDraft(pending, true)
    expect(selectionBlockReason(pending, draft, true)).toBeNull()
    expect(selectionBlockReason(contact({ state: 'imported', pendingLink: true }), draft, true)).toBe('imported')
  })

  it('requires a name for contacts without one and a name for a new company', () => {
    const unnamed = contact({ displayName: null, givenName: null, surname: null, needsName: true })
    const draft = createDraft(unnamed, true)
    expect(draft.label).toBe('ada@acme.test')
    expect(selectionBlockReason(unnamed, draft, true)).toBe('needs_name')
    expect(selectionBlockReason(unnamed, { ...draft, firstName: 'Ada', lastName: ' ' }, true)).toBe('needs_name')
    expect(selectionBlockReason(unnamed, { ...draft, firstName: 'Ada', lastName: 'Lovelace' }, true)).toBeNull()
    expect(
      selectionBlockReason(contact(), { ...draft, decision: { action: 'create', name: '   ', domain: 'acme.test' } }, true),
    ).toBe('company_name')
    expect(
      selectionBlockReason(contact(), { ...draft, decision: { action: 'create', name: 'x'.repeat(201), domain: 'acme.test' } }, true),
    ).toBe('company_name')
    expect(
      selectionBlockReason(contact(), { ...draft, decision: { action: 'create', name: 'Acme', domain: ' ' } }, true),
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
      { contactId: 'contact-1', company: { action: 'create', name: 'Acme', domain: 'acme.test' } },
      { contactId: 'contact-2', company: { action: 'none' }, nameOverride: { firstName: 'Grace', lastName: 'Hopper' } },
    ])
    expect(summarizeSelection([named, unnamed])).toEqual({
      people: 2,
      companiesToCreate: [{ domain: 'acme.test', name: 'Acme' }],
      companiesToLink: 0,
      importAnyway: 0,
    })
  })

  it('counts one company to create per domain and keeps the first selected name', () => {
    const first = { ...createDraft(contact(), true), selected: true }
    const second = {
      ...createDraft(contact({ contactId: 'contact-2' }), true),
      decision: { action: 'create' as const, name: 'Acme Renamed', domain: 'acme.test' },
      selected: true,
    }
    const other = {
      ...createDraft(contact({ contactId: 'contact-3', company: { type: 'new', domain: 'globex.test', suggestedName: 'Globex' } }), true),
      selected: true,
    }
    expect(summarizeSelection([first, second, other]).companiesToCreate).toEqual([
      { domain: 'acme.test', name: 'Acme' },
      { domain: 'globex.test', name: 'Globex' },
    ])
  })

  it('sends confirmNoDuplicate only for pendingLink rows with Import anyway on', () => {
    const pending = contact({ contactId: 'contact-pending', state: 'existing', pendingLink: true, company: { type: 'none', reason: 'free_mail' } })
    const toggled = { ...createDraft(pending, true), importAnyway: true, selected: true }
    const untoggled = { ...createDraft({ ...pending, contactId: 'contact-pending-2' }, true), selected: true }
    const stale = { ...createDraft(contact({ contactId: 'contact-3', company: { type: 'none', reason: 'free_mail' } }), true), importAnyway: true, selected: true }
    expect(toRequestItems(buildSubmittedItems([toggled, untoggled, stale]))).toEqual([
      { contactId: 'contact-pending', company: { action: 'none' }, confirmNoDuplicate: true },
      { contactId: 'contact-pending-2', company: { action: 'none' } },
      { contactId: 'contact-3', company: { action: 'none' } },
    ])
    expect(summarizeSelection([toggled, untoggled]).importAnyway).toBe(1)
  })

  it('syncs a kept draft with the refetched contact', () => {
    const pending = contact({ state: 'existing', pendingLink: true })
    const draft = { ...createDraft(pending, true), importAnyway: true, selected: true }
    expect(syncDraftWithContact(draft, pending)).toBe(draft)
    const resolved = syncDraftWithContact(draft, contact({ state: 'existing', pendingLink: false }))
    expect(resolved).toMatchObject({ pendingLink: false, importAnyway: false, selected: false })
    expect(syncDraftWithContact(draft, contact({ state: 'imported', pendingLink: false })).selected).toBe(false)
  })

  it('names result entries by their position in the submitted items', () => {
    const submitted = buildSubmittedItems([
      { ...createDraft(contact(), true), selected: true },
      { ...createDraft(contact({ contactId: 'contact-2', displayName: 'Grace Hopper' }), true), selected: true },
    ])
    expect(submittedItemAt(1, submitted)?.label).toBe('Grace Hopper')
    expect(submittedItemAt(2, submitted)).toBeNull()
    expect(submittedItemAt(-1, submitted)).toBeNull()
    expect(submittedItemAt(0, null)).toBeNull()
  })

  it('maps POST field errors to the submitted contacts', () => {
    const items = [{ contactId: 'contact-1' }, { contactId: 'contact-2' }]
    expect(rowFieldErrors({
      'items.0.company': 'company_not_found',
      'items.1.company.domain': 'invalid_domain',
      'items.1.company.name': 'too_big',
      'items.1.nameOverride.firstName': 'too_small',
      'items.7.company': 'company_not_found',
      items: 'too_big',
    }, items)).toEqual({
      'contact-1': { company: 'company_not_found' },
      'contact-2': { company: 'invalid_domain', name: 'too_small' },
    })
    expect(rowFieldErrors(undefined, items)).toEqual({})
  })

  it('treats imports updated within the last 24 hours as recent', () => {
    const now = Date.parse('2026-12-04T12:00:00.000Z')
    expect(isRecentImport('2026-12-04T00:00:00.000Z', now)).toBe(true)
    expect(isRecentImport('2026-12-03T11:59:59.000Z', now)).toBe(false)
    expect(isRecentImport(null, now)).toBe(false)
    expect(isRecentImport('not-a-date', now)).toBe(false)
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
