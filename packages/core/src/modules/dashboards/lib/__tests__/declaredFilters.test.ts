/**
 * @jest-environment node
 */
import type { AnalyticsModuleConfig } from '@open-mercato/shared/modules/analytics'
import { createAnalyticsRegistry } from '../../services/analyticsRegistry'
import { analyticsConfig as salesAnalyticsConfig } from '../../../sales/analytics'
import { analyticsConfig as customersAnalyticsConfig } from '../../../customers/analytics'
import {
  DeclaredFilterError,
  buildDeclaredConditionSql,
  listDateFields,
  listFilterFields,
  resolveDeclaredFilters,
  viewDimensionOf,
} from '../declaredFilters'

const registry = createAnalyticsRegistry([salesAnalyticsConfig, customersAnalyticsConfig])

const OWNER_A = '11111111-1111-4111-8111-111111111111'
const OWNER_B = '22222222-2222-4222-8222-222222222222'

function registryWith(entity: AnalyticsModuleConfig['entities'][number], extra: AnalyticsModuleConfig['entities'] = []) {
  return createAnalyticsRegistry([{ entities: [entity, ...extra] }])
}

const baseEntity: AnalyticsModuleConfig['entities'][number] = {
  entityId: 'test:records',
  requiredFeatures: [],
  entityConfig: { tableName: 'test_records', dateField: 'created_at', defaultScopeFields: ['tenant_id'] },
  fieldMappings: {
    id: { dbColumn: 'id', type: 'uuid' },
    status: { dbColumn: 'status', type: 'text' },
    secret: { dbColumn: 'secret', type: 'text', encrypted: true },
    payload: { dbColumn: 'payload', type: 'jsonb' },
    amount: { dbColumn: 'amount', type: 'numeric' },
    parentId: { dbColumn: 'parent_id', type: 'uuid' },
    createdAt: { dbColumn: 'created_at', type: 'timestamp' },
    closedAt: { dbColumn: 'closed_at', type: 'timestamp' },
  },
}

describe('listFilterFields', () => {
  it('returns the declared filter fields of deals in declaration order', () => {
    expect(listFilterFields(registry, 'customers:deals').map((filterField) => filterField.id)).toEqual([
      'owner',
      'status',
      'pipelineStage',
      'closureOutcome',
    ])
  })

  it('returns nothing for an entity without declarations or an unknown entity', () => {
    expect(listFilterFields(registryWith(baseEntity), 'test:records')).toEqual([])
    expect(listFilterFields(registry, 'missing:entity')).toEqual([])
  })

  it('drops declarations that break the rules and keeps the valid ones', () => {
    const custom = registryWith({
      ...baseEntity,
      filterFields: [
        { id: 'status', field: 'status', kind: 'option', labelKey: 'k', labelFallback: 'Status' },
        { id: 'status', field: 'amount', kind: 'option', labelKey: 'k', labelFallback: 'Duplicate id' },
        { id: 'secret', field: 'secret', kind: 'option', labelKey: 'k', labelFallback: 'Encrypted' },
        { id: 'payload', field: 'payload', kind: 'option', labelKey: 'k', labelFallback: 'Json' },
        { id: 'created', field: 'createdAt', kind: 'option', labelKey: 'k', labelFallback: 'Timestamp' },
        { id: 'unmapped', field: 'nope', kind: 'option', labelKey: 'k', labelFallback: 'Unmapped' },
        { id: 'badDimension', field: 'amount', kind: 'option', dimension: 'has:colon', labelKey: 'k', labelFallback: 'Bad' },
        { id: 'viaMissing', field: 'parentId', kind: 'user', via: { entityId: 'gone:entity', filterId: 'owner' }, labelKey: 'k', labelFallback: 'Via' },
      ],
    })
    expect(listFilterFields(custom, 'test:records').map((filterField) => filterField.id)).toEqual(['status'])
  })

  it('keeps a via field whose target is a direct filter field and drops one that chains', () => {
    const target: AnalyticsModuleConfig['entities'][number] = {
      ...baseEntity,
      entityId: 'test:parents',
      filterFields: [
        { id: 'status', field: 'status', kind: 'option', labelKey: 'k', labelFallback: 'Status' },
        { id: 'chained', field: 'parentId', kind: 'user', via: { entityId: 'test:parents', filterId: 'status' }, labelKey: 'k', labelFallback: 'Chained' },
      ],
    }
    const custom = registryWith(
      {
        ...baseEntity,
        filterFields: [
          { id: 'parentStatus', field: 'parentId', kind: 'option', via: { entityId: 'test:parents', filterId: 'status' }, labelKey: 'k', labelFallback: 'Parent status' },
          { id: 'parentChained', field: 'parentId', kind: 'option', via: { entityId: 'test:parents', filterId: 'chained' }, labelKey: 'k', labelFallback: 'Chained' },
        ],
      },
      [target],
    )
    expect(listFilterFields(custom, 'test:records').map((filterField) => filterField.id)).toEqual(['parentStatus'])
  })
})

describe('listDateFields', () => {
  it('lists the declared dates of deals and flags the default', () => {
    expect(listDateFields(registry, 'customers:deals').map(({ field, isDefault }) => ({ field, isDefault }))).toEqual([
      { field: 'createdAt', isDefault: true },
      { field: 'closedAt', isDefault: false },
      { field: 'expectedCloseAt', isDefault: false },
    ])
  })

  it('resolves the default from the configured column name', () => {
    expect(listDateFields(registry, 'sales:orders')).toEqual([
      expect.objectContaining({ field: 'placedAt', isDefault: true, labelKey: 'sales.analytics.dates.orderDate' }),
    ])
  })

  it('adds a generic entry for the default date when nothing is declared', () => {
    expect(listDateFields(registryWith(baseEntity), 'test:records')).toEqual([
      { field: 'createdAt', labelKey: 'dashboards.analytics.dates.default', labelFallback: 'Date', isDefault: true },
    ])
  })

  it('drops dates that are not mapped timestamps and puts the undeclared default first', () => {
    const custom = registryWith({
      ...baseEntity,
      dateFields: [
        { field: 'closedAt', labelKey: 'k', labelFallback: 'Closed' },
        { field: 'status', labelKey: 'k', labelFallback: 'Not a date' },
        { field: 'closedAt', labelKey: 'k', labelFallback: 'Repeated' },
      ],
    })
    expect(listDateFields(custom, 'test:records').map(({ field, isDefault }) => ({ field, isDefault }))).toEqual([
      { field: 'createdAt', isDefault: true },
      { field: 'closedAt', isDefault: false },
    ])
  })
})

describe('viewDimensionOf', () => {
  it('uses the shared dimension when declared and an entity scoped id otherwise', () => {
    const [owner, status] = listFilterFields(registry, 'customers:deals')
    expect(viewDimensionOf('customers:deals', owner)).toBe('owner')
    expect(viewDimensionOf('customers:deals', status)).toBe('customers:deals.status')
  })
})

describe('resolveDeclaredFilters', () => {
  it('returns nothing when no filter is given', () => {
    expect(resolveDeclaredFilters(registry, 'customers:deals', {})).toEqual({ conditions: [], skippedViewFilters: [] })
  })

  it('maps a shared dimension to the column of the entity', () => {
    const resolved = resolveDeclaredFilters(registry, 'customers:deals', {
      viewFilters: [{ dimension: 'owner', operator: 'in', values: [OWNER_A, OWNER_B, OWNER_A] }],
    })
    expect(resolved).toEqual({
      conditions: [{ dbColumn: 'owner_user_id', operator: 'in', values: [OWNER_A, OWNER_B], includeEmpty: false }],
      skippedViewFilters: [],
    })
  })

  it('skips and reports a shared dimension the entity does not declare', () => {
    const resolved = resolveDeclaredFilters(registry, 'sales:orders', {
      viewFilters: [{ dimension: 'owner', operator: 'in', values: [OWNER_A] }],
    })
    expect(resolved).toEqual({ conditions: [], skippedViewFilters: ['owner'] })
  })

  it('applies an entity scoped dimension to its entity and ignores it elsewhere without reporting', () => {
    const viewFilters = [{ dimension: 'customers:deals.status', operator: 'not_in' as const, values: ['lost'], includeEmpty: true }]
    expect(resolveDeclaredFilters(registry, 'customers:deals', { viewFilters })).toEqual({
      conditions: [{ dbColumn: 'status', operator: 'not_in', values: ['lost'], includeEmpty: true }],
      skippedViewFilters: [],
    })
    expect(resolveDeclaredFilters(registry, 'sales:orders', { viewFilters })).toEqual({
      conditions: [],
      skippedViewFilters: [],
    })
  })

  it('reports an entity scoped dimension that names no filter field of its own entity', () => {
    const resolved = resolveDeclaredFilters(registry, 'customers:deals', {
      viewFilters: [{ dimension: 'customers:deals.nope', operator: 'in', values: ['x'] }],
    })
    expect(resolved.skippedViewFilters).toEqual(['customers:deals.nope'])
  })

  it('resolves block filters by filter id and puts them before view filters', () => {
    const resolved = resolveDeclaredFilters(registry, 'sales:orders', {
      fieldFilters: [{ filterId: 'paymentStatus', operator: 'in', values: ['paid'] }],
      viewFilters: [{ dimension: 'salesChannel', operator: 'in', values: [OWNER_A] }],
    })
    expect(resolved.conditions.map((condition) => condition.dbColumn)).toEqual(['payment_status', 'channel_id'])
  })

  it('rejects an unknown block filter', () => {
    expect(() =>
      resolveDeclaredFilters(registry, 'sales:orders', {
        fieldFilters: [{ filterId: 'owner', operator: 'in', values: [OWNER_A] }],
      }),
    ).toThrow(DeclaredFilterError)
  })

  it('rejects values that are not record ids for an id column', () => {
    expect(() =>
      resolveDeclaredFilters(registry, 'customers:deals', {
        viewFilters: [{ dimension: 'owner', operator: 'in', values: ["x' OR 1=1"] }],
      }),
    ).toThrow(DeclaredFilterError)
  })

  it('rejects more than five filters of a kind', () => {
    const viewFilters = Array.from({ length: 6 }, () => ({ dimension: 'owner', operator: 'in' as const, values: [OWNER_A] }))
    expect(() => resolveDeclaredFilters(registry, 'customers:deals', { viewFilters })).toThrow(DeclaredFilterError)
  })
})

describe('buildDeclaredConditionSql', () => {
  const base = { dbColumn: 'owner_user_id', values: [OWNER_A, OWNER_B] }

  it('keeps rows inside the set', () => {
    expect(buildDeclaredConditionSql({ ...base, operator: 'in', includeEmpty: false })).toEqual({
      clause: 'owner_user_id IN (?, ?)',
      params: [OWNER_A, OWNER_B],
    })
  })

  it('adds rows without a value when the empty value is selected', () => {
    expect(buildDeclaredConditionSql({ ...base, operator: 'in', includeEmpty: true })).toEqual({
      clause: '(owner_user_id IN (?, ?) OR owner_user_id IS NULL)',
      params: [OWNER_A, OWNER_B],
    })
  })

  it('keeps rows without a value when excluding values', () => {
    expect(buildDeclaredConditionSql({ ...base, operator: 'not_in', includeEmpty: false })).toEqual({
      clause: '(owner_user_id NOT IN (?, ?) OR owner_user_id IS NULL)',
      params: [OWNER_A, OWNER_B],
    })
  })

  it('drops rows without a value when the empty value is excluded too', () => {
    expect(buildDeclaredConditionSql({ ...base, operator: 'not_in', includeEmpty: true })).toEqual({
      clause: 'owner_user_id NOT IN (?, ?)',
      params: [OWNER_A, OWNER_B],
    })
  })

  it('handles an empty value list', () => {
    const empty = { dbColumn: 'status', values: [] }
    expect(buildDeclaredConditionSql({ ...empty, operator: 'in', includeEmpty: false }).clause).toBe('FALSE')
    expect(buildDeclaredConditionSql({ ...empty, operator: 'in', includeEmpty: true }).clause).toBe('status IS NULL')
    expect(buildDeclaredConditionSql({ ...empty, operator: 'not_in', includeEmpty: false }).clause).toBe('TRUE')
    expect(buildDeclaredConditionSql({ ...empty, operator: 'not_in', includeEmpty: true }).clause).toBe('status IS NOT NULL')
  })
})
