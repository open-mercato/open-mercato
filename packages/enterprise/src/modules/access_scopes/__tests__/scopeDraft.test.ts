import {
  canEditAsSingleScopeDraft,
  createRestrictionRow,
  createScopeRow,
  emptyScopeDraft,
  findIncompleteRestriction,
  isScopeDraftEmpty,
  isScopeDraftUnchanged,
  restrictionsToRows,
  rowsToRestrictions,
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
      { level: 'view_edit', featurePatterns: null, organizationIds: [NORTH], includeDescendants: true, replacesGeneral: false, restrictions: {} },
      { level: 'view_only', featurePatterns: ['transport.tours.view', 'sales.orders.view'], organizationIds: [SOUTH], includeDescendants: true, replacesGeneral: false, restrictions: {} },
    ])
  })

  test('feature limits narrow the view only features', () => {
    const draft = { ...emptyScopeDraft(), featurePatterns: ['transport.*'], rows: [createScopeRow(SOUTH, 'view_only')] }
    expect(scopeDraftToPayloads(draft, ['transport.tours.view', 'sales.orders.view'])).toEqual([
      { level: 'view_only', featurePatterns: ['transport.tours.view'], organizationIds: [SOUTH], includeDescendants: true, replacesGeneral: false, restrictions: {} },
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

  test('restrictions round-trip from grants through the draft into the payloads', () => {
    const restrictions = { 'catalog.supplier': ['s-2', 's-1'], 'custom.region': ['__all__'] }
    const editGrant = grant({ id: '00000000-0000-4000-8000-0000000000e1', organizationIds: [NORTH], restrictions })
    const viewGrant = grant({ id: '00000000-0000-4000-8000-0000000000e2', featurePatterns: ['transport.tours.view'], organizationIds: [SOUTH], restrictions })
    const draft = grantsToScopeDraft([viewGrant, editGrant])
    expect(draft.restrictions.map((row) => [row.code, row.mode, row.values])).toEqual([
      ['catalog.supplier', 'values', ['s-2', 's-1']],
      ['custom.region', 'all', []],
    ])
    const payloads = scopeDraftToPayloads(draft, ['transport.tours.view'])
    expect(payloads.map((payload) => payload.restrictions)).toEqual([restrictions, restrictions])
    const writes = planScopeGrantWrites([viewGrant, editGrant], payloads)
    expect(writes.every((write) => write.kind === 'update')).toBe(true)
  })

  test('a draft with only restrictions is not empty and writes an inheriting grant', () => {
    const draft = { ...emptyScopeDraft(), restrictions: [createRestrictionRow('catalog.supplier', 'values', ['s-1'])] }
    expect(isScopeDraftEmpty(draft)).toBe(false)
    expect(scopeDraftToPayloads(draft, [])).toEqual([
      { level: 'view_edit', featurePatterns: null, organizationIds: null, includeDescendants: true, replacesGeneral: false, restrictions: { 'catalog.supplier': ['s-1'] } },
    ])
  })

  test('restriction rows normalize values and report incomplete rows', () => {
    const complete = createRestrictionRow('catalog.supplier', 'values', ['s-1', 's-1', '__all__'])
    const all = createRestrictionRow('custom.region', 'all', ['ignored'])
    const empty = createRestrictionRow('custom.segment', 'values', [])
    expect(rowsToRestrictions([complete, all, empty])).toEqual({ 'catalog.supplier': ['s-1'], 'custom.region': ['__all__'] })
    expect(findIncompleteRestriction([complete, all])).toBeNull()
    expect(findIncompleteRestriction([complete, empty])).toBe(empty)
    expect(restrictionsToRows(null)).toEqual([])
    expect(isScopeDraftEmpty({ ...emptyScopeDraft(), restrictions: [empty] })).toBe(true)
  })

  test('M5: preserves narrowed view-only featurePatterns and feature-only grants across reload', () => {
    const viewFeatures = ['transport.tours.view', 'sales.orders.view']
    const narrowedViewOnly = grant({
      id: '00000000-0000-4000-8000-0000000000v1',
      organizationIds: [SOUTH],
      featurePatterns: ['transport.tours.view'],
    })
    const draft1 = grantsToScopeDraft([narrowedViewOnly], viewFeatures)
    expect(draft1.featurePatterns).toEqual(['transport.tours.view'])
    expect(scopeDraftToPayloads(draft1, viewFeatures)).toEqual([
      {
        level: 'view_only',
        featurePatterns: ['transport.tours.view'],
        organizationIds: [SOUTH],
        includeDescendants: true,
        replacesGeneral: false,
        restrictions: {},
      },
    ])

    const featureOnlyView = grant({
      id: '00000000-0000-4000-8000-0000000000v2',
      organizationIds: null,
      featurePatterns: ['customers.people.view'],
    })
    const draft2 = grantsToScopeDraft([featureOnlyView], viewFeatures)
    expect(isScopeDraftEmpty(draft2)).toBe(false)
    expect(draft2.featurePatterns).toEqual(['customers.people.view'])
    expect(scopeDraftToPayloads(draft2, viewFeatures)).toEqual([
      {
        level: 'view_edit',
        featurePatterns: ['customers.people.view'],
        organizationIds: null,
        includeDescendants: true,
        replacesGeneral: false,
        restrictions: {},
      },
    ])
  })

  test('M6: detects non-lossless multi-grant subjects and unchanged single-draft saves', () => {
    const viewFeatures = ['transport.tours.view', 'sales.orders.view']
    const g1 = grant({ id: '00000000-0000-4000-8000-0000000000a1', organizationIds: [NORTH], featurePatterns: ['sales.*'] })
    const g2 = grant({ id: '00000000-0000-4000-8000-0000000000a2', organizationIds: [SOUTH], featurePatterns: ['transport.*'] })
    expect(canEditAsSingleScopeDraft([g1, g2], viewFeatures)).toBe(false)

    const clean = [
      grant({ id: '00000000-0000-4000-8000-0000000000e1', organizationIds: [NORTH] }),
      grant({ id: '00000000-0000-4000-8000-0000000000e2', organizationIds: [SOUTH], featurePatterns: viewFeatures }),
    ]
    expect(canEditAsSingleScopeDraft(clean, viewFeatures)).toBe(true)
    const draft = grantsToScopeDraft(clean, viewFeatures)
    expect(isScopeDraftUnchanged(clean, draft, viewFeatures)).toBe(true)
  })
})
