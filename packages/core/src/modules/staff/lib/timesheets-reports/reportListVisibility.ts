import {
  deserializeAdvancedFilter,
  deserializeTree,
  serializeAdvancedFilter,
  serializeTree,
} from '@open-mercato/shared/lib/query/advanced-filter'
import type { FilterGroup } from '@open-mercato/shared/lib/query/advanced-filter-tree'

const reportMoneyFields = new Set(['total_amount', 'totalAmount', 'currency_code', 'currencyCode'])

export function isReportMoneyField(field: string): boolean {
  const leaf = field.trim().split('.').at(-1) ?? ''
  return reportMoneyFields.has(leaf.replace(/^l10n:[^:]+:/i, '').replace(/^cf[:_]/i, ''))
}

export function hasReportMoneySort(query: Record<string, unknown>): boolean {
  const field = query.sortField ?? query.sort
  return typeof field === 'string' && isReportMoneyField(field)
}

function omitMoneyRules(group: FilterGroup): FilterGroup {
  return {
    ...group,
    children: group.children
      .filter((child) => child.type === 'group' || !isReportMoneyField(child.field))
      .map((child) => child.type === 'group' ? omitMoneyRules(child) : child),
  }
}

export function omitReportMoneyFilters(query: Record<string, unknown>): void {
  for (const key of Object.keys(query)) {
    if ((key.startsWith('cf_') || key.startsWith('cf:')) && isReportMoneyField(key)) delete query[key]
  }

  const hasMoneyFilter = Object.entries(query).some(([key, value]) =>
    key.startsWith('filter[') && key.endsWith('[field]') && typeof value === 'string' && isReportMoneyField(value),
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
    const conditions = flat.conditions.filter(({ field }) => !isReportMoneyField(field))
    Object.assign(query, serializeAdvancedFilter({ ...flat, conditions }))
  }
}
