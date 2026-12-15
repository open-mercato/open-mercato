import {
  buildCustomerMergeNote,
  CUSTOMER_MERGE_NOTE_MAX_LENGTH,
  CUSTOMER_MERGE_NOTE_TITLE_MAX_LENGTH,
  type CustomerMergeNote,
  type CustomerMergeNoteInput,
} from '../../lib/entityMergeNote'

const sourceId = '22222222-2222-4222-8222-222222222222'
const translate: CustomerMergeNoteInput['translate'] = (key, fallback, params) =>
  (fallback ?? key).replace(/\{(\w+)\}/g, (_match, name: string) => String(params?.[name] ?? ''))

function note(overrides: Partial<CustomerMergeNoteInput> = {}): CustomerMergeNote {
  return buildCustomerMergeNote({
    translate, sourceName: 'Jan Kowalski', sourceId,
    survivorBefore: { fields: {}, customFields: {} }, sourceBefore: { fields: {}, customFields: {} },
    finalFields: {}, requestedCustomFields: {}, participantResults: {},
    ...overrides,
  })
}

test('renders a translated title with the source name and id and no body when nothing was discarded', () => {
  expect(note()).toEqual({ title: `Merged from Jan Kowalski (${sourceId})`, body: null })
})

test('returns a null body when only equal or empty values differ and nothing was deleted', () => {
  const result = note({
    survivorBefore: { fields: { jobTitle: 'CTO', department: '' }, customFields: { tier: null } },
    sourceBefore: { fields: { jobTitle: 'CTO', department: null }, customFields: { tier: '' } },
    finalFields: { jobTitle: 'CTO', department: null },
    participantResults: { catalog: { moved: 1, deduplicated: 0, affectedRecords: [{ entityId: 'catalog:price', recordId: 'p1', action: 'updated' }] } },
  })
  expect(result.title).toBe(`Merged from Jan Kowalski (${sourceId})`)
  expect(result.body).toBeNull()
})

test('lists differing values with their side and skips equal or empty ones in the body only', () => {
  const { title, body } = note({
    survivorBefore: { fields: { primaryEmail: 'a@x.io', jobTitle: 'CTO', department: null, isActive: true, ownerUserId: 'u1' }, fieldLabels: { ownerUserId: 'Alice' }, customFields: { vip: 'silver', tier: '' } },
    sourceBefore: { fields: { primaryEmail: 'b@x.io', jobTitle: 'CTO', department: '', isActive: false, ownerUserId: 'u2' }, fieldLabels: { ownerUserId: 'Bob' }, customFields: { vip: 'gold', tier: null, tags: ['a', 'b'] } },
    finalFields: { primaryEmail: 'c@x.io', jobTitle: 'CTO', department: null, isActive: true, ownerUserId: 'u1' },
    requestedCustomFields: { cf_vip: 'silver' },
  })
  expect(title).toBe(`Merged from Jan Kowalski (${sourceId})`)
  expect(body!.split('\n')).toEqual([
    'Values not kept:',
    '- primaryEmail: a@x.io (previous survivor value)',
    '- primaryEmail: b@x.io (source)',
    '- isActive: false (source)',
    '- ownerUserId: Bob (source)',
    '- tags: a, b (source)',
    '- vip: gold (source)',
  ])
})

test('lists records hard-deleted by participants by count and identifier', () => {
  const { body } = note({ participantResults: { catalog: { moved: 1, deduplicated: 2, affectedRecords: [
    { entityId: 'catalog:catalog_product_price', recordId: 'p1', action: 'deleted' },
    { entityId: 'catalog:catalog_product_price', recordId: 'p2', action: 'deleted' },
    { entityId: 'catalog:catalog_product_price', recordId: 'p3', action: 'updated' },
  ] } } })
  expect(body).toBe('Deleted during merge:\n- catalog:catalog_product_price: 2 (p1, p2)')
  expect(body).not.toContain('p3')
})

test('separates discarded values and deleted records into sections', () => {
  const { body } = note({
    sourceBefore: { fields: { jobTitle: 'CEO' }, customFields: {} },
    finalFields: { jobTitle: 'CTO' },
    participantResults: { catalog: { moved: 0, deduplicated: 1, affectedRecords: [{ entityId: 'catalog:price', recordId: 'p1', action: 'deleted' }] } },
  })
  expect(body).toBe('Values not kept:\n- jobTitle: CEO (source)\n\nDeleted during merge:\n- catalog:price: 1 (p1)')
})

test('truncates the body with a visible marker within the body limit', () => {
  const { body } = note({ sourceBefore: { fields: { description: 'x'.repeat(20000) }, customFields: {} }, finalFields: { description: 'kept' } })
  expect(CUSTOMER_MERGE_NOTE_MAX_LENGTH).toBe(8000)
  expect(body).toHaveLength(CUSTOMER_MERGE_NOTE_MAX_LENGTH)
  expect(body!.endsWith('…')).toBe(true)
})

test('truncates the title with a visible marker within the title limit', () => {
  const { title } = note({ sourceName: 'N'.repeat(2000) })
  expect(CUSTOMER_MERGE_NOTE_TITLE_MAX_LENGTH).toBe(500)
  expect(title).toHaveLength(CUSTOMER_MERGE_NOTE_TITLE_MAX_LENGTH)
  expect(title.endsWith('…')).toBe(true)
})

test('keeps markdown characters verbatim in discarded values and the source name (plain text note)', () => {
  const { title, body } = note({
    sourceName: 'A*B_C',
    sourceBefore: { fields: { jobTitle: 'a*b_c*d_e **x** _y_ [l](u)' }, customFields: {} },
    finalFields: { jobTitle: 'CTO' },
  })
  expect(title).toContain('Merged from A*B_C (')
  expect(title).not.toContain('\\')
  expect(body).toContain('- jobTitle: a*b_c*d_e **x** _y_ [l](u) (source)')
  expect(body).not.toContain('\\')
})
