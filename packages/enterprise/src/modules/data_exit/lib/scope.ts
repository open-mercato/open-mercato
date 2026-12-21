import type { DataExitScope } from '@open-mercato/shared/modules/data-exit'

export type TableRelation = {
  fkColumns: string[]
  targetTable: string
  targetColumns: string[]
}

export type TableDescriptor = {
  entityId: string | null
  moduleId: string
  tableName: string
  columns: string[]
  primaryKey: string[]
  relations: TableRelation[]
}

export type DirectScopeRule = {
  kind: 'direct'
  tenantColumn: string
  organizationColumn: string | null
}

export type ParentScopeRule = {
  kind: 'parent'
  fkColumns: string[]
  parentTable: string
  parentColumns: string[]
  parent: ResolvedScopeRule
}

export type ResolvedScopeRule = DirectScopeRule | ParentScopeRule

export type ScopeResolution =
  | { table: TableDescriptor; rule: ResolvedScopeRule }
  | { table: TableDescriptor; rule: null; reason: 'no_tenant_rule' }

export type ScopeFilter = {
  joins: string[]
  conditions: string[]
  params: unknown[]
}

export type ScopeSkipReason = 'no_tenant_rule' | 'no_organization_rule'

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/
const MAX_PARENT_DEPTH = 4

export function quoteIdentifier(name: string): string {
  if (!IDENTIFIER.test(name)) throw new Error(`[internal] Unsafe SQL identifier "${name}"`)
  return `"${name}"`
}

function directRule(table: TableDescriptor): DirectScopeRule | null {
  if (!table.columns.includes('tenant_id')) return null
  return {
    kind: 'direct',
    tenantColumn: 'tenant_id',
    organizationColumn: table.columns.includes('organization_id') ? 'organization_id' : null,
  }
}

export function resolveScopeRules(
  inputTables: readonly TableDescriptor[],
  explicitParentRules: Readonly<Record<string, TableRelation>> = {},
): ScopeResolution[] {
  const tables = inputTables.map((table) => {
    const explicit = explicitParentRules[table.tableName]
    return explicit ? { ...table, relations: [explicit, ...table.relations] } : table
  })
  const byTable = new Map(tables.map((table) => [table.tableName, table]))
  const cache = new Map<string, ResolvedScopeRule | null>()

  const resolve = (table: TableDescriptor, depth: number, visiting: Set<string>): ResolvedScopeRule | null => {
    if (cache.has(table.tableName)) return cache.get(table.tableName) ?? null
    const direct = directRule(table)
    if (direct) {
      cache.set(table.tableName, direct)
      return direct
    }
    if (depth >= MAX_PARENT_DEPTH || visiting.has(table.tableName)) return null
    visiting.add(table.tableName)
    const candidates = [...table.relations].sort((left, right) => left.targetTable.localeCompare(right.targetTable))
    let best: ParentScopeRule | null = null
    for (const relation of candidates) {
      const parentTable = byTable.get(relation.targetTable)
      if (!parentTable) continue
      const parentRule = resolve(parentTable, depth + 1, visiting)
      if (!parentRule) continue
      const rule: ParentScopeRule = {
        kind: 'parent',
        fkColumns: relation.fkColumns,
        parentTable: relation.targetTable,
        parentColumns: relation.targetColumns,
        parent: parentRule,
      }
      if (!best || (organizationColumnOf(rule) && !organizationColumnOf(best))) best = rule
    }
    visiting.delete(table.tableName)
    if (depth === 0) cache.set(table.tableName, best)
    return best
  }

  return tables.map((table) => {
    const rule = resolve(table, 0, new Set())
    return rule ? { table, rule } : { table, rule: null, reason: 'no_tenant_rule' as const }
  })
}

function organizationColumnOf(rule: ResolvedScopeRule): string | null {
  return rule.kind === 'direct' ? rule.organizationColumn : organizationColumnOf(rule.parent)
}

export function hasOrganizationRule(rule: ResolvedScopeRule): boolean {
  return organizationColumnOf(rule) !== null
}

export function isRuleUsableInScope(rule: ResolvedScopeRule, scope: DataExitScope): boolean {
  return scope.organizationId === null || hasOrganizationRule(rule)
}

export function buildScopeFilter(
  tableAlias: string,
  rule: ResolvedScopeRule,
  scope: DataExitScope,
  options: { includeTenantSharedRows?: boolean } = {},
): ScopeFilter {
  const joins: string[] = []
  const conditions: string[] = []
  const params: unknown[] = []
  let alias = tableAlias
  let current: ResolvedScopeRule = rule
  let index = 0
  while (current.kind === 'parent') {
    const parentAlias = `p${index++}`
    const parentRule: ParentScopeRule = current
    const childAlias = alias
    const on = parentRule.fkColumns
      .map((column, position) => `${quoteIdentifier(parentAlias)}.${quoteIdentifier(parentRule.parentColumns[position])} = ${quoteIdentifier(childAlias)}.${quoteIdentifier(column)}`)
      .join(' and ')
    joins.push(`join ${quoteIdentifier(parentRule.parentTable)} ${quoteIdentifier(parentAlias)} on ${on}`)
    alias = parentAlias
    current = current.parent
  }
  conditions.push(`${quoteIdentifier(alias)}.${quoteIdentifier(current.tenantColumn)} = ?`)
  params.push(scope.tenantId)
  if (scope.organizationId !== null) {
    if (!current.organizationColumn) {
      throw new Error('[internal] Organization scope requested for a table without an organization rule')
    }
    const organizationColumn = `${quoteIdentifier(alias)}.${quoteIdentifier(current.organizationColumn)}`
    if (options.includeTenantSharedRows) {
      conditions.push(`(${organizationColumn} = ? or ${organizationColumn} is null)`)
    } else {
      conditions.push(`${organizationColumn} = ?`)
    }
    params.push(scope.organizationId)
  }
  return { joins, conditions, params }
}

export function buildTenantSharedFilter(tableAlias: string, rule: ResolvedScopeRule, scope: DataExitScope): ScopeFilter | null {
  if (scope.organizationId === null || !hasOrganizationRule(rule)) return null
  const tenantOnly = buildScopeFilter(tableAlias, rule, { tenantId: scope.tenantId, organizationId: null })
  let current: ResolvedScopeRule = rule
  let depth = 0
  while (current.kind === 'parent') {
    current = current.parent
    depth++
  }
  const alias = depth === 0 ? tableAlias : `p${depth - 1}`
  if (!current.organizationColumn) return null
  return {
    joins: tenantOnly.joins,
    conditions: [...tenantOnly.conditions, `${quoteIdentifier(alias)}.${quoteIdentifier(current.organizationColumn)} is null`],
    params: tenantOnly.params,
  }
}
