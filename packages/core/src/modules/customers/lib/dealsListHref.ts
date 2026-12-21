import type { AdvancedFilterTree, FilterGroup } from '@open-mercato/shared/lib/query/advanced-filter-tree'
import { createEmptyTree } from '@open-mercato/shared/lib/query/advanced-filter-tree'
import {
  deserializeAdvancedFilter,
  deserializeTree,
  flatToTree,
} from '@open-mercato/shared/lib/query/advanced-filter'
import { DEAL_TYPE_FILTER_FIELD, DEAL_TYPE_SCALAR_FILTER_OPERATORS, keepScalarDealTypeFilterValuesLiteral } from './dealTypeConstants'

function unwrapScalarDealTypeFilterValues(group: FilterGroup): void {
  for (const child of group.children) {
    if (child.type === 'group') unwrapScalarDealTypeFilterValues(child)
    else if (
      child.field === DEAL_TYPE_FILTER_FIELD
      && DEAL_TYPE_SCALAR_FILTER_OPERATORS.has(child.operator)
      && Array.isArray(child.value)
      && child.value.length === 1
    ) child.value = child.value[0]
  }
}

function readFilterTreeRecord(record: Record<string, string>): AdvancedFilterTree | null {
  const tree = deserializeTree(record)
  if (tree) return tree
  const flat = deserializeAdvancedFilter(record)
  return flat ? flatToTree(flat) : null
}

export function readDealListFilterTreeFromParams(params: URLSearchParams | null | undefined): AdvancedFilterTree {
  if (!params) return createEmptyTree()
  const record: Record<string, string> = {}
  params.forEach((value, key) => {
    if (key.startsWith('filter[')) record[key] = value
  })
  keepScalarDealTypeFilterValuesLiteral(record)
  const tree = readFilterTreeRecord(record)
  if (!tree) return createEmptyTree()
  unwrapScalarDealTypeFilterValues(tree.root)
  return tree
}

export function collectDealTypeFilterTokens(tree: AdvancedFilterTree): string[] {
  const tokens: string[] = []
  const visit = (group: FilterGroup) => {
    for (const child of group.children) {
      if (child.type === 'group') visit(child)
      else if (child.field === DEAL_TYPE_FILTER_FIELD) {
        for (const value of Array.isArray(child.value) ? child.value : [child.value]) {
          if (typeof value === 'string' && value.length > 0) tokens.push(value)
        }
      }
    }
  }
  visit(tree.root)
  return tokens
}
