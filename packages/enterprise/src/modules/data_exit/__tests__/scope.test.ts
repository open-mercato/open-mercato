import {
  buildScopeFilter,
  buildTenantSharedFilter,
  hasOrganizationRule,
  isRuleUsableInScope,
  quoteIdentifier,
  resolveScopeRules,
  type TableDescriptor,
} from '../lib/scope'

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

function table(tableName: string, columns: string[], relations: TableDescriptor['relations'] = []): TableDescriptor {
  return { entityId: `sales:${tableName}`, moduleId: 'sales', tableName, columns: ['id', ...columns], primaryKey: ['id'], relations }
}

const orders = table('sales_orders', ['tenant_id', 'organization_id', 'number'])
const lines = table('sales_order_lines', ['order_id', 'sku'], [
  { fkColumns: ['order_id'], targetTable: 'sales_orders', targetColumns: ['id'] },
])
const lineNotes = table('sales_line_notes', ['line_id'], [
  { fkColumns: ['line_id'], targetTable: 'sales_order_lines', targetColumns: ['id'] },
])
const tenantOnly = table('sales_settings', ['tenant_id', 'value'])
const globalTable = table('sales_global', ['code'])

describe('resolveScopeRules', () => {
  const resolved = new Map(
    resolveScopeRules([orders, lines, lineNotes, tenantOnly, globalTable]).map((entry) => [entry.table.tableName, entry]),
  )

  it('uses scope columns directly when present', () => {
    expect(resolved.get('sales_orders')?.rule).toEqual({
      kind: 'direct',
      tenantColumn: 'tenant_id',
      organizationColumn: 'organization_id',
    })
  })

  it('reaches child tables through their parent foreign key, recursively', () => {
    const rule = resolved.get('sales_line_notes')?.rule
    expect(rule?.kind).toBe('parent')
    expect(rule && hasOrganizationRule(rule)).toBe(true)
  })

  it('marks tables without any tenant path as unscoped', () => {
    expect(resolved.get('sales_global')).toMatchObject({ rule: null, reason: 'no_tenant_rule' })
  })

  it('keeps tenant-only tables out of organization scope', () => {
    const rule = resolved.get('sales_settings')?.rule
    expect(rule).toBeTruthy()
    expect(isRuleUsableInScope(rule!, { tenantId: TENANT, organizationId: ORG })).toBe(false)
    expect(isRuleUsableInScope(rule!, { tenantId: TENANT, organizationId: null })).toBe(true)
  })
})

describe('buildScopeFilter', () => {
  const resolved = new Map(resolveScopeRules([orders, lines, lineNotes]).map((entry) => [entry.table.tableName, entry.rule]))

  it('filters a direct table by tenant only in tenant scope', () => {
    const filter = buildScopeFilter('t', resolved.get('sales_orders')!, { tenantId: TENANT, organizationId: null })
    expect(filter).toEqual({ joins: [], conditions: ['"t"."tenant_id" = ?'], params: [TENANT] })
  })

  it('excludes tenant-shared rows in organization scope by default', () => {
    const filter = buildScopeFilter('t', resolved.get('sales_orders')!, { tenantId: TENANT, organizationId: ORG })
    expect(filter.conditions).toEqual(['"t"."tenant_id" = ?', '"t"."organization_id" = ?'])
    expect(filter.params).toEqual([TENANT, ORG])
  })

  it('includes tenant-shared rows when the module opts in', () => {
    const filter = buildScopeFilter('t', resolved.get('sales_orders')!, { tenantId: TENANT, organizationId: ORG }, {
      includeTenantSharedRows: true,
    })
    expect(filter.conditions[1]).toBe('("t"."organization_id" = ? or "t"."organization_id" is null)')
  })

  it('joins through the parent chain for child tables', () => {
    const filter = buildScopeFilter('t', resolved.get('sales_line_notes')!, { tenantId: TENANT, organizationId: ORG })
    expect(filter.joins).toEqual([
      'join "sales_order_lines" "p0" on "p0"."id" = "t"."line_id"',
      'join "sales_orders" "p1" on "p1"."id" = "p0"."order_id"',
    ])
    expect(filter.conditions).toEqual(['"p1"."tenant_id" = ?', '"p1"."organization_id" = ?'])
  })

  it('builds a tenant-shared counting filter for organization scope', () => {
    const filter = buildTenantSharedFilter('t', resolved.get('sales_order_lines')!, { tenantId: TENANT, organizationId: ORG })
    expect(filter?.conditions).toEqual(['"p0"."tenant_id" = ?', '"p0"."organization_id" is null'])
    expect(buildTenantSharedFilter('t', resolved.get('sales_orders')!, { tenantId: TENANT, organizationId: null })).toBeNull()
  })
})

describe('explicit parent rules', () => {
  it('reach child tables that have no ORM relation to their parent', () => {
    const messages = { ...table('messages', ['tenant_id', 'organization_id']), moduleId: 'messages' }
    const recipients = { ...table('message_recipients', ['message_id']), moduleId: 'messages' }
    const withoutRule = resolveScopeRules([messages, recipients])
    expect(withoutRule.find((entry) => entry.table.tableName === 'message_recipients')?.rule).toBeNull()
    const withRule = resolveScopeRules([messages, recipients], {
      message_recipients: { fkColumns: ['message_id'], targetTable: 'messages', targetColumns: ['id'] },
    })
    expect(withRule.find((entry) => entry.table.tableName === 'message_recipients')?.rule?.kind).toBe('parent')
  })
})

describe('quoteIdentifier', () => {
  it('rejects unsafe identifiers', () => {
    expect(() => quoteIdentifier('x"; drop table y; --')).toThrow(/Unsafe SQL identifier/)
  })
})
