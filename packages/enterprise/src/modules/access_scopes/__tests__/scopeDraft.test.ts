import {
  createScopeRow,
  emptyScopeDraft,
  expandViewFeatures,
  grantsToScopeDraft,
  planScopeGrantWrites,
  scopeDraftToPayloads,
  type ScopeGrantRecord,
} from '../lib/scopeDraft'

const NORTH = '00000000-0000-4000-8000-0000000000a1'
const SOUTH = '00000000-0000-4000-8000-0000000000b2'

function grant(overrides: Partial<ScopeGrantRecord>): ScopeGrantRecord {
  return {
    id: '00000000-0000-4000-8000-000000000001',
    subjectKind: 'role_assignment',
    subjectId: '00000000-0000-4000-8000-000000000002',
    featurePatterns: null,
    organizationIds: [NORTH],
    includeDescendants: true,
    replacesGeneral: false,
    restrictions: {},
    source: 'manual',
    note: null,
    updatedAt: '2026-12-11T10:00:00.000Z',
    ...overrides,
  }
}

describe('scope draft model', () => {
  test('expands role wildcards into the exact registered view features', () => {
    const registered = ['transport.tours.view', 'transport.tours.edit', 'transport.trucks.view', 'sales.orders.view']
    expect(expandViewFeatures(['transport.*'], registered, false)).toEqual(['transport.tours.view', 'transport.trucks.view'])
    expect(expandViewFeatures(['sales.orders.view', 'custom.thing.view'], registered, false)).toEqual(['custom.thing.view', 'sales.orders.view'])
    expect(expandViewFeatures([], registered, true)).toEqual(['sales.orders.view', 'transport.tours.view', 'transport.trucks.view'])
  })

  test('an untouched draft writes nothing and deletes existing manual grants', () => {
    expect(scopeDraftToPayloads(emptyScopeDraft(), ['a.view'])).toEqual([])
    const existing = [grant({})]
    expect(planScopeGrantWrites(existing, [])).toEqual([{ kind: 'delete', grant: existing[0] }])
  })

  test('view only rows become a grant with the exact view features', () => {
    const draft = { ...emptyScopeDraft(), rows: [createScopeRow(NORTH, 'view_edit'), createScopeRow(SOUTH, 'view_only')] }
    const payloads = scopeDraftToPayloads(draft, ['transport.tours.view', 'sales.orders.view'])
    expect(payloads).toEqual([
      { level: 'view_edit', featurePatterns: null, organizationIds: [NORTH], includeDescendants: true, replacesGeneral: false },
      { level: 'view_only', featurePatterns: ['transport.tours.view', 'sales.orders.view'], organizationIds: [SOUTH], includeDescendants: true, replacesGeneral: false },
    ])
  })

  test('feature limits narrow the view only features', () => {
    const draft = { ...emptyScopeDraft(), featurePatterns: ['transport.*'], rows: [createScopeRow(SOUTH, 'view_only')] }
    expect(scopeDraftToPayloads(draft, ['transport.tours.view', 'sales.orders.view'])).toEqual([
      { level: 'view_only', featurePatterns: ['transport.tours.view'], organizationIds: [SOUTH], includeDescendants: true, replacesGeneral: false },
    ])
  })

  test('round-trips existing grants into rows and updates them in place', () => {
    const editGrant = grant({ id: '00000000-0000-4000-8000-0000000000e1', organizationIds: [NORTH] })
    const viewGrant = grant({ id: '00000000-0000-4000-8000-0000000000e2', featurePatterns: ['transport.tours.view'], organizationIds: [SOUTH] })
    const draft = grantsToScopeDraft([viewGrant, editGrant])
    expect(draft.rows.map((row) => [row.organizationId, row.level])).toEqual([[SOUTH, 'view_only'], [NORTH, 'view_edit']])
    const writes = planScopeGrantWrites([viewGrant, editGrant], scopeDraftToPayloads(draft, ['transport.tours.view']))
    expect(writes.map((write) => [write.kind, write.kind === 'create' ? null : write.grant.id])).toEqual([
      ['update', editGrant.id],
      ['update', viewGrant.id],
    ])
  })
})
