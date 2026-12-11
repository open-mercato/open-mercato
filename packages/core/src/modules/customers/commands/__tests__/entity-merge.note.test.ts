import { buildCustomerMergeNote, CUSTOMER_MERGE_NOTE_MAX_LENGTH, type CustomerMergeNoteInput } from '../../lib/entityMergeNote'

const sourceId = '22222222-2222-4222-8222-222222222222'
const translate: CustomerMergeNoteInput['translate'] = (key, fallback, params) =>
  (fallback ?? key).replace(/\{(\w+)\}/g, (_match, name: string) => String(params?.[name] ?? ''))

function note(overrides: Partial<CustomerMergeNoteInput> = {}): string {
  return buildCustomerMergeNote({
    translate, sourceName: 'Jan Kowalski', sourceId,
    survivorBefore: { fields: {}, customFields: {} }, sourceBefore: { fields: {}, customFields: {} },
    finalFields: {}, requestedCustomFields: {}, participantResults: {},
    ...overrides,
  })
}

test('renders a translated header with the source name and id', () => {
  expect(note()).toBe(`Merged from Jan Kowalski (${sourceId})`)
})

test('lists differing values with their side and skips equal or empty ones', () => {
  const body = note({
    survivorBefore: { fields: { primaryEmail: 'a@x.io', jobTitle: 'CTO', department: null, isActive: true, ownerUserId: 'u1' }, fieldLabels: { ownerUserId: 'Alice' }, customFields: { vip: 'silver', tier: '' } },
    sourceBefore: { fields: { primaryEmail: 'b@x.io', jobTitle: 'CTO', department: '', isActive: false, ownerUserId: 'u2' }, fieldLabels: { ownerUserId: 'Bob' }, customFields: { vip: 'gold', tier: null, tags: ['a', 'b'] } },
    finalFields: { primaryEmail: 'c@x.io', jobTitle: 'CTO', department: null, isActive: true, ownerUserId: 'u1' },
    requestedCustomFields: { cf_vip: 'silver' },
  })
  expect(body.split('\n')).toEqual([
    `Merged from Jan Kowalski (${sourceId})`,
    '',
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
  const body = note({ participantResults: { catalog: { moved: 1, deduplicated: 2, affectedRecords: [
    { entityId: 'catalog:catalog_product_price', recordId: 'p1', action: 'deleted' },
    { entityId: 'catalog:catalog_product_price', recordId: 'p2', action: 'deleted' },
    { entityId: 'catalog:catalog_product_price', recordId: 'p3', action: 'updated' },
  ] } } })
  expect(body).toContain('Deleted during merge:\n- catalog:catalog_product_price: 2 (p1, p2)')
  expect(body).not.toContain('p3')
})

test('truncates long notes with a visible marker within the comment limit', () => {
  const body = note({ sourceBefore: { fields: { description: 'x'.repeat(20000) }, customFields: {} }, finalFields: { description: 'kept' } })
  expect(body).toHaveLength(CUSTOMER_MERGE_NOTE_MAX_LENGTH)
  expect(body.endsWith('…')).toBe(true)
})

test('escapes markdown characters in discarded values and the source name', () => {
  const body = note({
    sourceName: 'A*B_C',
    sourceBefore: { fields: { jobTitle: 'a*b_c **x** [l](u)' }, customFields: {} },
    finalFields: { jobTitle: 'CTO' },
  })
  expect(body).toContain('Merged from A\\*B\\_C (')
  expect(body).toContain('- jobTitle: a\\*b\\_c \\*\\*x\\*\\* \\[l\\]\\(u\\) (source)')
})
