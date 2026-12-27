import {
  deserializeAdvancedFilter,
  deserializeTree,
  serializeAdvancedFilter,
  serializeTree,
} from '@open-mercato/shared/lib/query/advanced-filter'
import type { FilterGroup } from '@open-mercato/shared/lib/query/advanced-filter-tree'

const projectMoneyFields = new Set([
  'hourly_rate',
  'hourlyRate',
  'hourly_rate_exact',
  'hourlyRateExact',
  'currency_code',
  'currencyCode',
  'budget_kind',
  'budgetKind',
  'budget_value',
  'budgetValue',
])

export function isProjectMoneyField(field: string): boolean {
  const leaf = field.trim().split('.').at(-1) ?? ''
  return projectMoneyFields.has(leaf.replace(/^l10n:[^:]+:/i, '').replace(/^cf[:_]/i, ''))
}

export function hasProjectMoneySort(query: Record<string, unknown>): boolean {
  const field = query.sortField ?? query.sort
  return typeof field === 'string' && isProjectMoneyField(field)
}

function omitMoneyRules(group: FilterGroup): FilterGroup {
  return {
    ...group,
    children: group.children
      .filter((child) => child.type === 'group' || !isProjectMoneyField(child.field))
      .map((child) => (child.type === 'group' ? omitMoneyRules(child) : child)),
  }
}

export function omitProjectMoneyFilters(query: Record<string, unknown>): void {
  const hasMoneyFilter = Object.entries(query).some(
    ([key, value]) =>
      key.startsWith('filter[') && key.endsWith('[field]') && typeof value === 'string' && isProjectMoneyField(value),
  )
  if (!hasMoneyFilter) return

  const tree = deserializeTree(query)
  const flat = tree ? null : deserializeAdvancedFilter(query)
  for (const key of Object.keys(query)) {
    if (key.startsWith('filter[')) delete query[key]
  }
  if (tree) {
    Object.assign(query, serializeTree({ root: omitMoneyRules(tree.root) }))
  } else if (flat) {
    const conditions = flat.conditions.filter(({ field }) => !isProjectMoneyField(field))
    Object.assign(query, serializeAdvancedFilter({ ...flat, conditions }))
  }
}
